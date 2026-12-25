import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PaseoAgentHandle, PaseoAgentRunResult, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import {
  type AdeRun,
  type ApprovalGate,
  firstExecutionTarget,
  isUnstartedQueuedRun,
  type LoopPingResult,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  isExecutionTarget,
  type RunConfig,
  type SpecDocument,
  type WorkspaceTargetInput,
} from "../shared/contracts";
import { DEBATE_THREAD_ID, type ForumPost, GENERAL_THREAD_ID } from "../shared/forum";
import type { FormalState } from "../shared/formal";
import type { adeSettingsSchema } from "../shared/settings";
import { capSpecMarkdown, MAX_PROMPT_SPEC_CHARS } from "./flows/text";
import { mergeUniqueStrings, scanDocumentation } from "./docs-reader";
import { type AnttConfig, anttConfigFromSettings, defaultAnttCacheRoot } from "./formal";
import {
  buildAgentMcpServers,
  mapToGraphifyPath,
  recallMemory,
  resolveHindsightBank,
  resolveHindsightBankUrl,
  resolveMemoryConfig,
  type AgentMemoryRole,
  type AdeMcpServers,
  type ResolvedMemoryConfig,
} from "./memory";
import {
  buildTaskGateContexts,
  formatGateSummary,
  gatesOk,
  removeGateCacheForRun,
  runTaskQualityGates,
  type TaskGateContext,
} from "./gates/quality-gates";
import { ensureProjectMemory } from "./memory-registry";
import type { ProjectMemoryStatusStore } from "./memory-status-store";
import {
  discoverAvailableProviders,
  pickModeForRole,
  resolveRoleLaunches,
  type AgentRoleKind,
  type ResolvedRoleLaunch,
} from "./provider-selector";
import {
  ExhaustedModels,
  exhaustedUntilMs,
  pickFallbackModel,
  QuotaExhaustedError,
} from "./provider-fallback";
import type { ProjectPrefsStore } from "./project-prefs";
import { writeInboxResult } from "./jobs/inbox";
import {
  buildDigest,
  defaultExec,
  type ExecFn,
  findFileConflicts,
  formatConflicts,
  localDateKey,
} from "./continuous-extras";
import { type JobTemplateStore } from "./jobs/job-templates";
import { RunScheduler } from "./scheduler";
import { type AdeRunStore, TERMINAL_RUN_STATUSES } from "./store";
import { detectWorkspaceSignals, type WorkspaceProfileStore } from "./workspace-profiles";
import { runTurnWithPermissionWait, sleepWithAbort, withRetry } from "./engine/agent-turn";
import { finalGateSummary, FlowJob, type JobHost, jobPatchDir, planGateSummary } from "./flows/job";
import { InboxPoller } from "./engine/inbox-poller";
import { type ImportJobsInput, JobIntake, type JobSubmission } from "./engine/job-intake";
import { mergeRunConfig, readSettingsValues, type StartRunInput, validateRunInputs } from "./engine/run-config";
import { RunDelivery } from "./engine/run-delivery";
import { RunDependencies } from "./engine/run-dependencies";
import { makeId } from "./engine/run-ids";
import { markPlanGate } from "./engine/run-timings";
import { RunWorkspaces } from "./engine/run-workspaces";

const execFileAsync = promisify(execFile);
const PROVIDER_RESOLVE_ATTEMPTS = 4;
const PROVIDER_RESOLVE_DELAY_MS = 15_000;
/** A quota wait never exceeds 10 minutes; longer resets fail the turn instead. */
const MAX_QUOTA_WAIT_MS = 10 * 60_000;
type RoleLaunches = Record<"proposer" | "critic" | "executor" | "reviewer", ResolvedRoleLaunch>;

/** Where a run's lifecycle (re)starts. */
export type ResumePoint = "start" | "plan_gate" | "execute" | "final_gate";

type GateDecisionInput = {
  decision: "approve" | "revise" | "cancel";
  note?: string;
  selectedTaskIds?: string[];
};

/** Thrown inside a lifecycle when the plugin is stopping: the run is left as-is to be resumed later. */
class EngineShutdownError extends Error {
  constructor() {
    super("ADE engine stopped; the run will resume when the plugin starts again.");
  }
}

/** Phase to resume an unfinished run from, based on its persisted state. */
export function resumePointFor(run: AdeRun): ResumePoint {
  // Runs from before the flow model have no flows and start over with cutting the job up.
  if (run.decidedGate?.kind === "plan" && run.flows) return "plan_gate";
  if (run.decidedGate?.kind === "final" && run.executions.length > 0) return "final_gate";
  switch (run.status) {
    case "awaiting_plan_approval":
      return run.flows ? "plan_gate" : "start";
    case "executing":
      return run.flows ? "execute" : "start";
    case "awaiting_final_approval":
      return run.executions.length > 0 ? "final_gate" : "start";
    default:
      return "start";
  }
}

/**
 * "Green" for unattended final approval: every flow passed its contract tests, the final tests
 * passed, every formal property is proved, and every recorded quality gate is green.
 */
export function isRunGreen(run: AdeRun): boolean {
  if (!run.flows?.flows.length || run.flows.flows.some(({ phase }) => phase !== "passed")) return false;
  if (run.formal && run.formal.properties.some((p) => p.status !== "proved")) return false;
  if (!gatesOk(run.gates ?? [])) return false;
  return run.flows.final?.status === "passed";
}

type JobOverrides = Partial<Pick<JobHost, "command" | "programExists">>;

interface PendingApproval {
  resolve: (input: {
    decision: "approve" | "revise" | "cancel";
    note?: string;
    selectedTaskIds?: string[];
  }) => void;
  cleanup: () => void;
}

async function collectGitDiff(cwd: string): Promise<{ diffStat: string; diffFiles: string[] }> {
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["status", "--short", "-uall"], {
      cwd,
      timeout: 8000,
    });
    const { stdout: statOut } = await execFileAsync("git", ["diff", "--stat"], {
      cwd,
      timeout: 8000,
    });
    const files = statusOut
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const diffStat = [statOut.trim(), files.length > 0 ? `Changed/untracked:\n${files.join("\n")}` : ""]
      .filter(Boolean)
      .join("\n\n");
    return { diffStat, diffFiles: files };
  } catch {
    return { diffStat: "", diffFiles: [] };
  }
}

const TERMINAL_STATUSES = new Set<AdeRun["status"]>(["completed", "failed", "canceled"]);

function summarizeForForum(text: string, max = 280): string {
  const flat = text.replace(/<ade_[a-z_]+>[\s\S]*?<\/ade_[a-z_]+>/gi, "").replace(/\s+/g, " ").trim();
  if (!flat) return text.slice(0, max).trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export class AdeDebateEngine {
  private readonly paseo: PaseoApi;
  private readonly store: AdeRunStore;
  private readonly settings: PluginSettings<typeof adeSettingsSchema>;
  private readonly notifications: PluginNotifications;
  private readonly workspaceProfiles: WorkspaceProfileStore | null;
  private readonly projectPrefs: ProjectPrefsStore | null;
  private readonly memoryStatusStore: ProjectMemoryStatusStore | null;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly resolveTimeoutMs: (minutes: number) => number;
  private readonly scheduler: RunScheduler;
  /** Runs currently paused at an approval gate (no scheduler slot). */
  private readonly gateRunIds = new Set<string>();
  /** Gate decisions that arrived before the (resumed) lifecycle reached its gate. */
  private readonly earlyDecisions = new Map<
    string,
    GateDecisionInput & { gateKind: "plan" | "final"; gateRequestedAt: string }
  >();
  private readonly intervals: ReturnType<typeof setInterval>[] = [];
  private settingsUnsub: (() => void) | null = null;
  private started = false;
  private ready = false;
  private disposing = false;
  private maxResumeAttempts = 3;
  private pauseQueueAfterFailures = 3;
  /** providerModel → cooldown-until for models that reported quota exhaustion (in memory only). */
  private readonly exhaustedModels = new ExhaustedModels();
  /** runId → roleOverrides key → launch picked at swap time (providerModel + modeId). */
  private readonly overrideLaunches = new Map<string, Map<string, ResolvedRoleLaunch>>();
  private quotaFallbackEnabled = true;
  private maxModelFallbacks = 3;
  private quotaCooldownMinutes = 30;
  private readonly exec: ExecFn;
  private readonly flowCacheRoot: string;
  private readonly jobOverrides: JobOverrides;
  private readonly workspaces: RunWorkspaces;
  private readonly delivery: RunDelivery;
  private readonly dependencies: RunDependencies;
  private readonly intake: JobIntake;
  private readonly inbox: InboxPoller;
  private lastWorktreeSweepMs = 0;

  constructor(deps: {
    paseo: PaseoApi;
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    notifications: PluginNotifications;
    workspaceProfiles?: WorkspaceProfileStore | null;
    projectPrefs?: ProjectPrefsStore | null;
    /** Runtime Hindsight/Graphify probe status store (ade-project-memory-status.json). */
    memoryStatus?: ProjectMemoryStatusStore | null;
    resolveTimeoutMs?: (minutes: number) => number;
    /** Initial scheduler limit before settings are read (start()). */
    maxActiveRuns?: number;
    jobTemplates?: JobTemplateStore | null;
    /** Command runner for delivery (tests inject a fake). */
    exec?: ExecFn;
    /** Where code that is put aside is kept. */
    flowCacheRoot?: string;
    /** Check commands and program lookups (tests inject fakes). */
    job?: JobOverrides;
  }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
    this.settings = deps.settings;
    this.notifications = deps.notifications;
    this.workspaceProfiles = deps.workspaceProfiles ?? null;
    this.projectPrefs = deps.projectPrefs ?? null;
    this.memoryStatusStore = deps.memoryStatus ?? null;
    this.resolveTimeoutMs = deps.resolveTimeoutMs ?? ((minutes) => minutes * 60_000);
    this.exec = deps.exec ?? defaultExec;
    this.flowCacheRoot = deps.flowCacheRoot ?? path.join(path.dirname(defaultAnttCacheRoot()), "ade-flow-cache");
    this.jobOverrides = deps.job ?? {};
    this.workspaces = new RunWorkspaces({ paseo: this.paseo, store: this.store });
    this.delivery = new RunDelivery({
      store: this.store,
      settings: this.settings,
      notifications: this.notifications,
      exec: this.exec,
      onSettled: (runId) => this.dependencies.wakeDependencyWaiters(runId),
    });
    this.dependencies = new RunDependencies({
      store: this.store,
      exec: this.exec,
      delivery: this.delivery,
      publishQueue: () => this.publishQueue(),
      ensureBaseThreads: (runId) => this.ensureBaseThreads(runId),
    });
    this.intake = new JobIntake({
      paseo: this.paseo,
      store: this.store,
      settings: this.settings,
      projectPrefs: this.projectPrefs,
      jobTemplates: deps.jobTemplates ?? null,
      startRun: (input) => this.startRun(input),
    });
    this.inbox = new InboxPoller({
      paseo: this.paseo,
      store: this.store,
      settings: this.settings,
      notifications: this.notifications,
      projectPrefs: this.projectPrefs,
      intake: this.intake,
    });
    const meta = this.store.getQueueMeta();
    this.scheduler = new RunScheduler({
      limit: deps.maxActiveRuns ?? 6,
      paused: meta.paused,
      onChange: () => this.publishQueue(),
    });
  }

  /**
   * Continuous Mode bootstrap: read queue settings, resume runs interrupted by a restart, and start
   * the background sweeps (inbox folders, worktree retention). Idempotent.
   */
  async start(): Promise<void> {
    if (this.started || this.disposing) return;
    this.started = true;
    await this.applySettings();
    // The plugin may have stopped while settings were read: a disposed engine must not resume
    // runs (the next plugin instance does), or two lifecycles would drive the same run.
    if (this.disposing) return;
    // The engine can be constructed before the store finished loading; re-read the paused flag.
    this.scheduler.setPaused(this.store.getQueueMeta().paused);
    this.settingsUnsub = this.settings.subscribe(() => {
      void this.applySettings();
    });
    this.recoverUnfinishedRuns();
    // Runs completed before deliverySettledAt existed (or whose settle was cut by a restart)
    // still owe the delivery step: settle each exactly once, which stamps the signal dependents
    // of ordered linked jobs wait for.
    for (const run of this.store.listRuns()) {
      if (run.status === "completed" && !run.deliverySettledAt) {
        void this.delivery.settleDelivery(run.id).catch((err) =>
          console.error(`[ADE] Delivery settle failed for ${run.id}:`, err),
        );
      }
    }
    this.ready = true;
    this.publishQueue();

    // Maintenance tick: worktree retention (hourly), daily digest.
    this.intervals.push(
      setInterval(() => {
        void this.maintenanceTick().catch((err) => console.error("[ADE] Maintenance error:", err));
      }, 60_000),
    );
    void this.inbox.pollInboxLoop();
  }

  dispose(): void {
    // Stopping the plugin must not cancel work: runs stay in their phase and resume on next start.
    this.disposing = true;
    for (const timer of this.intervals) clearInterval(timer);
    this.intervals.length = 0;
    this.inbox.dispose();
    this.settingsUnsub?.();
    this.settingsUnsub = null;
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
    for (const pending of this.pendingApprovals.values()) {
      pending.cleanup();
      pending.resolve({ decision: "cancel", note: "Plugin stopped." });
    }
    this.pendingApprovals.clear();
  }

  private async applySettings(): Promise<void> {
    const state = await this.settings.read();
    if (state.status !== "ready") return;
    const v = state.values;
    this.maxResumeAttempts = v.maxResumeAttempts ?? 3;
    this.pauseQueueAfterFailures = v.pauseQueueAfterFailures ?? 3;
    this.scheduler.setLimit(v.maxActiveRuns ?? 6);
    this.quotaFallbackEnabled = v.quotaFallbackEnabled ?? true;
    this.maxModelFallbacks = v.maxModelFallbacks ?? 3;
    this.quotaCooldownMinutes = v.quotaCooldownMinutes ?? 30;
  }

  // ---------------------------------------------------------------------------
  // Continuous Mode: queue state, recovery, intake
  // ---------------------------------------------------------------------------

  getQueueState(): QueueState {
    const snap = this.scheduler.snapshot();
    const meta = this.store.getQueueMeta();
    return {
      paused: snap.paused,
      ...(meta.pausedReason ? { pausedReason: meta.pausedReason } : {}),
      ...(meta.pausedAt ? { pausedAt: meta.pausedAt } : {}),
      consecutiveFailures: meta.consecutiveFailures,
      maxActiveRuns: snap.limit,
      activeRunIds: snap.activeRunIds,
      waitingRunIds: snap.waitingRunIds,
      gateRunIds: Array.from(this.gateRunIds),
      waitingOnDependencyRunIds: this.dependencies.dependencyWaits(),
      engineReady: this.ready,
    };
  }

  private publishQueue(): void {
    this.store.publish({ type: "queue_updated", queue: this.getQueueState() });
  }

  /**
   * `ade.loop.ping` payload for the UI header and local scripts: live queue and
   * circuit-breaker state. `engineStarted` reports bootstrap completion
   * (`ready`), i.e. settings read and interrupted runs recovered.
   */
  loopPing(): LoopPingResult {
    const q = this.getQueueState();
    return {
      engineStarted: this.ready,
      paused: q.paused,
      failureStreak: q.consecutiveFailures,
      pauseQueueAfterFailures: this.pauseQueueAfterFailures,
      activeCount: q.activeRunIds.length,
      limit: q.maxActiveRuns,
      waitingCount: q.waitingRunIds.length,
    };
  }

  setQueuePaused(paused: boolean, reason?: string): QueueState {
    this.store.setQueueMeta(
      paused
        ? { paused: true, pausedReason: reason?.trim() || "Paused by user.", pausedAt: new Date().toISOString() }
        : { paused: false, consecutiveFailures: 0 },
    );
    this.scheduler.setPaused(paused);
    this.publishQueue();
    return this.getQueueState();
  }

  setRunPriority(runId: string, priority: number): AdeRun {
    const updated = this.store.mutate(runId, (run) => {
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        throw new Error(`Run ${runId} is ${run.status}; priority only applies to unfinished runs.`);
      }
      // Use pure priority write first, then clear queueOrder separately
      run.intake = {
        ...(run.intake ?? { source: "ui" as const, queuedAt: run.createdAt }),
        priority,
      };
    });
    if (!updated) throw new Error(`Run not found: ${runId}`);
    // Clear queueOrder when priority changes explicitly
    this.store.mutate(runId, (run) => {
      if (run.intake?.queueOrder) {
        run.intake = { ...run.intake, queueOrder: undefined };
      }
    });
    this.scheduler.reprioritize(runId, priority);
    return updated;
  }

  /** Internal helper: pure priority write without queueOrder cleanup or scheduler reprioritize. */
  private applyRunPriority(runId: string, priority: number): void {
    this.store.mutate(runId, (run) => {
      run.intake = {
        ...(run.intake ?? { source: "ui" as const, queuedAt: run.createdAt }),
        priority,
      };
    });
  }

  /** Reorder a fresh queued run relative to another fresh queued run (drag-and-drop). */
  reorderQueue(runId: string, targetRunId: string, position: "before" | "after"): { run: AdeRun; queue: QueueState; waitingRunIds: string[] } {
    const run = this.store.get(runId);
    const target = this.store.get(targetRunId);
    if (!run || !target) {
      throw new Error(`Run not found: ${!run ? runId : targetRunId}`);
    }
    if (runId === targetRunId) {
      throw new Error("Cannot reorder a run relative to itself.");
    }

    const snap = this.scheduler.snapshot();

    // Both must be unstarted queued runs (fresh, not active in scheduler)
    if (!isUnstartedQueuedRun(run, snap.activeRunIds.includes(runId))) {
      throw new Error(`Run ${runId} is not an unstarted queued run (active, resumed, or not queued).`);
    }
    if (!isUnstartedQueuedRun(target, snap.activeRunIds.includes(targetRunId))) {
      throw new Error(`Target run ${targetRunId} is not an unstarted queued run (active, resumed, or not queued).`);
    }

    // Align priority to target tier when crossing tiers
    const nextPriority = target.intake?.priority ?? RUN_PRIORITY_DEFAULT;

    // Apply priority change if different (using pure helper, no cleanup)
    if (run.intake?.priority !== nextPriority) {
      this.applyRunPriority(runId, nextPriority);
    }

    // Re-fetch run after priority update
    const updatedRun = this.store.get(runId) ?? run;

    // Reposition the scheduler waiter first: it is the single source of truth for
    // the resulting order (manualOrder ranks follow the waiter array, not store order).
    const { waitingRunIds, freshOrder } = this.scheduler.repositionWaiter(
      runId,
      targetRunId,
      position,
      nextPriority,
    );

    // Persist compact queueOrder across affected fresh queued runs in a single atomic
    // batch. Basis = the scheduler's post-reorder fresh-waiter order so a restart
    // reproduces exactly what the user saw; fresh queued runs that have not acquired
    // a waiter yet keep their store order at the tail.
    const freshQueued = this.store.listUnfinished().filter(
      (r) => isUnstartedQueuedRun(r, snap.activeRunIds.includes(r.id))
    );
    const freshQueuedIds = new Set(freshQueued.map((r) => r.id));
    const orderedIds = [
      ...freshOrder.filter((id) => freshQueuedIds.has(id)),
      ...freshQueued.map((r) => r.id).filter((id) => !freshOrder.includes(id)),
    ];

    // Assign compact queueOrder = 1..k in the resulting order
    const queueOrderMap = new Map<string, number>();
    orderedIds.forEach((id, idx) => {
      queueOrderMap.set(id, idx + 1);
    });

    const updated = this.store.mutateMany(orderedIds, (runToUpdate) => {
      const qo = queueOrderMap.get(runToUpdate.id);
      if (qo) {
        runToUpdate.intake = {
          ...(runToUpdate.intake ?? { source: "ui" as const, queuedAt: runToUpdate.createdAt }),
          priority: runToUpdate.intake?.priority ?? RUN_PRIORITY_DEFAULT,
          queueOrder: qo,
        };
      }
    });

    this.publishQueue();
    return {
      run: updated.find((r) => r.id === runId) ?? updatedRun,
      queue: this.getQueueState(),
      waitingRunIds,
    };
  }

  /** Resume every unfinished run that no lifecycle in this process is driving. */
  recoverUnfinishedRuns(): string[] {
    const resumed: string[] = [];
    // Free slots go to whoever asks first, so resume in scheduler order: runs that had already
    // started, then higher priority, then manual order (if set), then oldest queued.
    const order = (r: AdeRun) => ({
      started: r.startedAt ? 0 : 1,
      priority: -(r.intake?.priority ?? RUN_PRIORITY_DEFAULT),
      hasQueueOrder: r.intake?.queueOrder ? 0 : 1,
      queueOrder: -(r.intake?.queueOrder ?? 0),
      queuedAt: Date.parse(r.intake?.queuedAt ?? r.createdAt) || 0,
    });
    const unfinished = this.store.listUnfinished().sort((a, b) => {
      const x = order(a);
      const y = order(b);
      return x.started - y.started || x.priority - y.priority || x.hasQueueOrder - y.hasQueueOrder || x.queueOrder - y.queueOrder || x.queuedAt - y.queuedAt;
    });
    for (const run of unfinished) {
      if (this.activeAbortControllers.has(run.id)) continue;
      if (this.resumeRun(run.id)) resumed.push(run.id);
    }
    return resumed;
  }

  /** Start a lifecycle for an unfinished run from the phase its persisted state allows. */
  resumeRun(runId: string): boolean {
    if (this.disposing) return false;
    const run = this.store.get(runId);
    if (!run || TERMINAL_RUN_STATUSES.has(run.status) || this.activeAbortControllers.has(runId)) {
      return false;
    }
    const point = resumePointFor(run);
    // Waiting for an answer can take days; restarts during that time are no sign of a problem.
    const onlyAsks = run.flows?.flows.every(({ phase }) => phase === "asking" || phase === "passed") && !run.flows.final;
    const wasWorking =
      run.status === "reading_docs" || run.status === "debating" || (run.status === "executing" && !onlyAsks);
    const attempts = (run.resumeCount ?? 0) + (wasWorking && run.interruptedAt ? 1 : 0);
    if (wasWorking && run.interruptedAt && attempts > this.maxResumeAttempts) {
      this.store.mutate(runId, (r) => {
        r.status = "failed";
        r.error = `Interrupted by restarts ${attempts} times (limit ${this.maxResumeAttempts}); not resumed again.`;
        r.pendingGate = null;
        delete r.interruptedAt;
      });
      this.recordOutcome("failed");
      return false;
    }

    const now = new Date().toISOString();
    this.store.mutate(runId, (r) => {
      for (const m of r.debateMessages) {
        if (m.status === "running") {
          m.status = "failed";
          m.summary = "Interrupted by restart.";
        }
      }
      for (const post of r.forum.posts) {
        if (post.status === "running") {
          post.status = "failed";
          post.verdict = "ERROR";
          post.summary = "Interrupted by restart.";
          post.finishedAt = now;
        }
      }
      if (point === "start" && r.status !== "queued") {
        r.currentRound = 0;
        delete r.flows;
        r.executions = [];
        r.consensusReached = false;
        r.tasksPlan = [];
        r.agreedPlanSummary = "";
        r.formal = null;
        r.pendingGate = null;
        delete r.decidedGate;
      }
      if (point === "execute") {
        delete r.decidedGate;
      }
      if (point === "start" && r.activeRevision?.kind === "plan") {
        // The restarted debate gets the interrupted plan-revision request as a human forum reply
        // (injected once into the next proposer turn).
        r.forum.posts.push({
          id: makeId("post"),
          threadId: DEBATE_THREAD_ID,
          authorRole: "human",
          agentId: null,
          kind: "reply",
          status: "completed",
          summary: summarizeForForum(r.activeRevision.note),
          body: `Plan revision requested before the restart: ${r.activeRevision.note}`,
          createdAt: now,
          finishedAt: now,
        });
        delete r.activeRevision;
      }
      if (wasWorking && r.interruptedAt) r.resumeCount = attempts;
      if (r.interruptedAt) {
        r.logs.push({
          id: makeId("log"),
          timestamp: now,
          level: "info",
          message: `Resuming after restart at phase "${point}"${wasWorking ? ` (attempt ${attempts}/${this.maxResumeAttempts})` : ""}.`,
        });
      }
    });

    const controller = new AbortController();
    this.activeAbortControllers.set(runId, controller);
    void this.executeRunLifecycle(runId, controller.signal, point);
    return true;
  }

  /** Circuit breaker: count consecutive failures and pause the queue at the configured threshold. */
  private recordOutcome(status: AdeRun["status"]): void {
    if (this.disposing) return;
    const meta = this.store.getQueueMeta();
    if (status === "completed") {
      if (meta.consecutiveFailures !== 0) this.store.setQueueMeta({ consecutiveFailures: 0 });
      this.publishQueue();
      return;
    }
    if (status !== "failed") return;
    const failures = meta.consecutiveFailures + 1;
    const threshold = this.pauseQueueAfterFailures;
    if (threshold > 0 && failures >= threshold && !meta.paused) {
      const reason = `${failures} runs failed in a row; queue paused automatically. Check provider status, then resume the queue.`;
      this.store.setQueueMeta({
        consecutiveFailures: failures,
        paused: true,
        pausedReason: reason,
        pausedAt: new Date().toISOString(),
      });
      this.scheduler.setPaused(true);
      void this.notifications
        .send({ title: "ADE: hàng đợi đã tạm dừng", body: reason, key: "ade-queue-paused" })
        .catch(() => {});
    } else {
      this.store.setQueueMeta({ consecutiveFailures: failures });
    }
    this.publishQueue();
  }

  /** Called when a lifecycle ends (any outcome): report back to inbox files and notify failures. */
  private async onRunFinished(runId: string): Promise<void> {
    let run = this.store.get(runId);
    if (!run || !TERMINAL_RUN_STATUSES.has(run.status)) return;
    if (run.status === "completed") {
      await this.delivery.settleDelivery(runId).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.appendLog(runId, "warn", `Delivery settle failed: ${msg}`);
        console.error(`[ADE] Delivery settle failed for ${runId}:`, err);
      });
      run = this.store.get(runId) ?? run;
    }
    // Terminal state reached: parked dependents re-check their wait (satisfied, or cascade-cancel).
    this.dependencies.wakeDependencyWaiters(runId);
    if (!run.intake) return;
    if (run.status === "failed") {
      void this.notifications
        .send({
          title: "ADE: công việc thất bại",
          body: `${run.title}: ${(run.error ?? "xem nhật ký lượt chạy").slice(0, 160)}`,
          key: `ade-failed-${runId}`,
        })
        .catch(() => {});
    }
    if (run.intake.inboxFile) {
      await writeInboxResult(run.intake.inboxFile, {
        runId: run.id,
        title: run.title,
        status: run.status,
        ...(run.error ? { error: run.error } : {}),
        finishedAt: run.updatedAt,
        tasks: run.executions.map((e) => ({
          id: e.taskId,
          title: e.title,
          status: e.status,
          ...(e.branchName ? { branch: e.branchName } : {}),
          ...(e.executionCwd ? { cwd: e.executionCwd } : {}),
          ...(e.lastReviewVerdict ? { review: e.lastReviewVerdict } : {}),
        })),
        ...(run.delivery ? { delivery: run.delivery } : {}),
        workspaces: run.targets.filter(isExecutionTarget).map((t) => ({ name: t.name, cwd: t.cwd })),
      }).catch((err) => console.error("[ADE] Could not write inbox result:", err));
    }
  }

  /** Commit a completed run's result locally (commit mode), at most once. See {@link RunDelivery}. */
  settleDelivery(runId: string): Promise<void> {
    return this.delivery.settleDelivery(runId);
  }

  /** Pick up every ready job file now. See {@link InboxPoller}. */
  pollInboxOnce(): Promise<{ queued: string[]; failed: string[] }> {
    return this.inbox.pollInboxOnce();
  }

  /** Queue one job. See {@link JobIntake}. */
  submitJob(input: JobSubmission): Promise<{ run: AdeRun; deduplicated: boolean }> {
    return this.intake.submitJob(input);
  }

  /** Queue several jobs, all or nothing. */
  submitJobs(
    inputs: readonly (JobSubmission & { label?: string })[],
    opts: { sequential?: boolean } = {},
  ): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    return this.intake.submitJobs(inputs, opts);
  }

  /** ade.jobs.import: queue every job of a JSON / CSV / Markdown job list. */
  importJobs(input: ImportJobsInput): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    return this.intake.importJobs(input);
  }

  /** Archive the worktrees ADE created for a run. */
  cleanupWorktrees(
    runId: string,
    force = false,
    options: { includeCreatedWorkspaces?: boolean } = {},
  ): Promise<{ archivedWorkspaceIds: string[]; errors: string[] }> {
    return this.workspaces.cleanupWorktrees(runId, force, options);
  }

  /** Retention: archive ADE-created worktrees of runs finished more than N days ago. */
  async sweepWorktrees(nowMs = Date.now()): Promise<string[]> {
    const values = await readSettingsValues(this.settings);
    const days = values?.autoArchiveWorktreesDays ?? 0;
    if (days <= 0) return [];
    const cutoff = nowMs - days * 24 * 60 * 60_000;
    const swept: string[] = [];
    for (const summary of this.store.listSummaries()) {
      if (!TERMINAL_RUN_STATUSES.has(summary.status) || Date.parse(summary.updatedAt) > cutoff) continue;
      const run = this.store.get(summary.id);
      if (!run || run.worktreesArchivedAt) continue;
      const res = await this.cleanupWorktrees(run.id, false, { includeCreatedWorkspaces: true }).catch((err) => ({
        archivedWorkspaceIds: [] as string[],
        errors: [err instanceof Error ? err.message : String(err)],
      }));
      if (res.errors.length === 0) {
        this.store.mutate(run.id, (r) => {
          r.worktreesArchivedAt = new Date(nowMs).toISOString();
        });
        await this.removePatches(run.id);
        swept.push(run.id);
      }
    }
    return swept;
  }

  /** Periodic background work; each part decides whether it is due. */
  async maintenanceTick(nowMs = Date.now()): Promise<void> {
    if (this.disposing) return;
    if (nowMs - this.lastWorktreeSweepMs >= 60 * 60_000) {
      this.lastWorktreeSweepMs = nowMs;
      await this.sweepWorktrees(nowMs).catch((err) => console.error("[ADE] Worktree sweep error:", err));
    }
    await this.maybeSendDigest(nowMs).catch((err) => console.error("[ADE] Digest error:", err));
  }

  /** Send the daily digest once per local day, at or after `dailyDigestHour`. */
  async maybeSendDigest(nowMs = Date.now()): Promise<boolean> {
    const values = await readSettingsValues(this.settings);
    const hour = values?.dailyDigestHour ?? 18;
    if (hour < 0) return false;
    const now = new Date(nowMs);
    const today = localDateKey(now);
    if (now.getHours() < hour || this.store.getQueueMeta().lastDigestDate === today) return false;
    this.store.setQueueMeta({ lastDigestDate: today });
    const runs = this.store.listSummaries().map((sum) => this.store.get(sum.id)).filter((r): r is AdeRun => Boolean(r));
    const digest = buildDigest(runs, nowMs);
    if (!digest) return false;
    const q = this.getQueueState();
    await this.notifications.send({
      title: digest.title,
      body: `${digest.body}${q.paused ? " Hàng đợi đang TẠM DỪNG." : ""}`.slice(0, 400),
      key: `ade-digest-${today}`,
    });
    return true;
  }

  async startRun(input: StartRunInput): Promise<AdeRun> {
    if (this.disposing) throw new Error("ADE is stopping; try again in a moment.");
    const now = new Date().toISOString();
    const runId = makeId("ade");
    const trimmedGoal = input.goal.trim();
    if (!trimmedGoal) {
      throw new Error("Run goal must not be empty.");
    }
    const derivedTitle =
      input.title?.trim() ||
      trimmedGoal.split("\n")[0]?.slice(0, 64) ||
      "Autonomous Debate Run";

    const perRunKnowledge = mergeUniqueStrings(input.knowledgePaths);
    const perRunUrls = mergeUniqueStrings(input.referenceUrls);
    const bootstrapLogs: AdeRun["logs"] = [];

    let resolvedTargets: WorkspaceTargetInput[] = input.targets;
    let resolvedPrimaryWorkspaceId = input.primaryWorkspaceId;
    let deferredProjects: AdeRun["deferredProjects"] | undefined;
    let createdWorkspaceIds: string[] | undefined;

    if (input.targets.length === 0 && input.projectTargets && input.projectTargets.length > 0) {
      const firstFullProject = firstExecutionTarget(input.projectTargets);
      if (!firstFullProject) {
        throw new Error(
          "At least one selected project must be marked 'full' (not 'docs_only') to run debate and execution.",
        );
      }

      const candidatePrimaryProjectId = input.primaryProjectId?.trim();
      const primaryProject =
        (candidatePrimaryProjectId
          ? input.projectTargets.find(
              (pt) => pt.projectId === candidatePrimaryProjectId && isExecutionTarget(pt),
            )
          : undefined) ?? firstFullProject;

      // Persist document paths/URLs per primary project for future runs. Only the
      // caller-designated layer is stored — never template/job one-off strings.
      if (this.projectPrefs) {
        const persistKnowledge = input.persistDocStrings
          ? input.persistDocStrings.knowledgePaths
          : perRunKnowledge;
        const persistUrls = input.persistDocStrings
          ? input.persistDocStrings.referenceUrls
          : perRunUrls;
        this.projectPrefs.save({
          projectId: primaryProject.projectId,
          projectName: primaryProject.projectName,
          rootPath: primaryProject.rootPath,
          ...(persistKnowledge !== undefined ? { knowledgePaths: persistKnowledge } : {}),
          ...(persistUrls !== undefined ? { referenceUrls: persistUrls } : {}),
        });
      }

      if (input.deferWorkspaces) {
        // Placeholders until the run gets a slot (materializeDeferredTargets): a queued job does not
        // hold a worktree, and its branch starts from the base as it is when work begins.
        resolvedTargets = input.projectTargets.map((pt) => ({
          workspaceId: `proj:${pt.projectId}`,
          cwd: pt.rootPath,
          name: pt.projectName,
          projectName: pt.projectName,
          isGit: pt.isGit,
          targetRole: isExecutionTarget(pt) ? "full" : "docs_only",
        }));
        resolvedPrimaryWorkspaceId = `proj:${primaryProject.projectId}`;
        deferredProjects = { projectTargets: input.projectTargets, primaryProjectId: primaryProject.projectId };
      } else {
        const materialized = await this.workspaces.materializeProjectTargets(
          runId,
          derivedTitle,
          input.projectTargets,
          primaryProject.projectId,
        );
        bootstrapLogs.push(...materialized.logs);
        createdWorkspaceIds = materialized.targets
          .filter((t) => isExecutionTarget(t) && !t.workspaceId.startsWith("proj:"))
          .map((t) => t.workspaceId);
        resolvedTargets = materialized.targets;
        resolvedPrimaryWorkspaceId = materialized.primaryWorkspaceId;
      }
    }

    const validated = validateRunInputs({
      goal: trimmedGoal,
      targets: resolvedTargets,
      primaryWorkspaceId: resolvedPrimaryWorkspaceId,
    });

    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;

    // Compute effective knowledge (global settings union per-run) consistently at startRun/scan/updateRun
    const _effectiveKnowledge = mergeUniqueStrings(s?.knowledgePaths ?? [], perRunKnowledge);
    void _effectiveKnowledge;

    const baseConfig: RunConfig = {
      maxDebateRounds: s?.defaultMaxDebateRounds ?? 3,
      requirePlanApproval: s?.requirePlanApproval ?? true,
      requireFinalApproval: s?.requireFinalApproval ?? true,
      approvalTimeoutMinutes: s?.approvalTimeoutMinutes ?? 5,
      onPlanTimeout: s?.onPlanTimeout ?? "auto_approve",
      onFinalTimeout: s?.onFinalTimeout ?? "auto_approve",
      autoCreateWorktree: s?.autoCreateWorktree ?? true,
      proposerProvider: s?.proposerProvider ?? "auto",
      criticProvider: s?.criticProvider ?? "auto",
      executorProvider: s?.executorProvider ?? "auto",
      reviewerProvider: s?.reviewerProvider ?? "auto",
      docMaxFiles: s?.docMaxFiles ?? 25,
      docMaxCharsPerFile: s?.docMaxCharsPerFile ?? 12000,
      docTotalMaxChars: s?.docTotalMaxChars ?? 60000,
      ...(s?.defaultMaxConcurrentTasks !== undefined
        ? { maxConcurrentTasks: s.defaultMaxConcurrentTasks }
        : {}),
      scalingMode: s?.defaultScalingMode ?? "auto",
      maxAutoConcurrency: s?.defaultMaxAutoConcurrency ?? 6,
      specMode: s?.specMode ?? "embedded",
      agentPermissionMode: s?.agentPermissionMode ?? "autonomous",
      verification: {
        mode: s?.verificationMode ?? "off",
        maxProofAttempts: s?.maxProofAttempts ?? 3,
      },
    };
    const config = mergeRunConfig(baseConfig, input.configOverrides);

    const effectiveSpecMode = config.specMode ?? "embedded";
    const trimmedSeedMarkdown = input.specSeed?.markdown.trim();
    const initialSpec: SpecDocument | null =
      effectiveSpecMode !== "off" && trimmedSeedMarkdown
        ? {
            id: makeId("spec"),
            title: input.specSeed?.title?.trim() || `${derivedTitle} Spec`,
            markdown: capSpecMarkdown(trimmedSeedMarkdown),
            status: "draft",
            version: 1,
            updatedAt: now,
            source: "user",
          }
        : null;

    const sourceRunId = input.sourceRunId?.trim() || undefined;

    const initialRun: AdeRun = {
      id: runId,
      title: derivedTitle,
      goal: validated.goal,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      targets: resolvedTargets,
      ...(validated.primaryWorkspaceId ? { primaryWorkspaceId: validated.primaryWorkspaceId } : {}),
      ...(sourceRunId ? { sourceRunId } : {}),
      knowledgePaths: perRunKnowledge,
      referenceUrls: perRunUrls,
      config,
      debateWorkspaceId: validated.debateWorkspaceId,
      spec: initialSpec,
      docs: [],
      docsContextSummary: "",
      currentRound: 0,
      consensusReached: false,
      debateMessages: [],
      agreedPlanSummary: "",
      tasksPlan: [],
      executions: [],
      pendingGate: null,
      gateHistory: [],
      forum: { threads: [], posts: [] },
      formal: null,
      ...(input.intake ? { intake: input.intake } : {}),
      ...(deferredProjects ? { deferredProjects } : {}),
      ...(createdWorkspaceIds && createdWorkspaceIds.length > 0 ? { createdWorkspaceIds } : {}),
      logs: [
        ...bootstrapLogs,
        {
          id: makeId("log"),
          timestamp: now,
          level: "info",
          message: input.intake
            ? `Queued job "${derivedTitle}" from ${input.intake.source}${input.intake.submittedBy ? ` (${input.intake.submittedBy})` : ""} with priority ${input.intake.priority} and gate policy ${input.intake.gatePolicy ?? "run config"}${input.intake.templateName ? `, template "${input.intake.templateName}"` : ""}.`
            : `Created run "${derivedTitle}" targeting ${resolvedTargets.length} workspace(s).`,
        },
      ],
    };

    const saved = this.store.upsert(initialRun);
    const controller = new AbortController();
    this.activeAbortControllers.set(runId, controller);

    void this.executeRunLifecycle(runId, controller.signal);
    return saved;
  }

  async updateRun(input: {
    runId: string;
    title?: string;
    goal?: string;
    /** Queue priority (0–9); only honored on unstarted queued runs. */
    priority?: number;
    targets?: WorkspaceTargetInput[];
    knowledgePaths?: string[];
    referenceUrls?: string[];
    primaryWorkspaceId?: string | null;
    spec?: SpecDocument | null;
    configOverrides?: Partial<RunConfig>;
  }): Promise<AdeRun> {
    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;

    // Set inside the mutate callback when a queued ticket's priority changed, so the
    // scheduler waiter can be re-ordered after the store write succeeds.
    let queuedPriority: number | undefined;

    const updated = this.store.mutate(input.runId, (run) => {
      if (!TERMINAL_RUN_STATUSES.has(run.status)) {
        // Kanban TODO ticket: title/goal/priority edits are allowed only while the
        // run is still a fresh queued ticket — never once it started, resumed,
        // holds a gate decision, or accumulated any debate/execution state.
        if (!isUnstartedQueuedRun(run, this.scheduler.isActive(run.id))) {
          throw new Error(
            `Cannot update run ${run.id} while status is "${run.status}". Only completed, failed, or canceled runs can be edited.`,
          );
        }
        const blocked = (
          [
            "targets",
            "knowledgePaths",
            "referenceUrls",
            "primaryWorkspaceId",
            "spec",
            "configOverrides",
          ] as const
        ).filter((key) => input[key] !== undefined);
        if (blocked.length > 0) {
          throw new Error(
            `Run ${run.id} is still queued: only title, goal and priority can be edited before it starts.`,
          );
        }
        const nextGoal = input.goal !== undefined ? input.goal : run.goal;
        const validated = validateRunInputs({
          goal: nextGoal,
          targets: run.targets,
          primaryWorkspaceId: run.primaryWorkspaceId,
        });
        run.goal = validated.goal;
        if (input.title !== undefined) {
          run.title =
            input.title.trim() ||
            validated.goal.split("\n")[0]?.slice(0, 64) ||
            run.title;
        }
        if (input.priority !== undefined) {
          run.intake = {
            ...(run.intake ?? { source: "ui" as const, queuedAt: run.createdAt }),
            priority: input.priority,
            queueOrder: undefined,
          };
          queuedPriority = input.priority;
        }
        run.logs.push({
          id: makeId("log"),
          timestamp: new Date().toISOString(),
          level: "info",
          message: `Updated queued ticket${input.priority !== undefined ? ` (priority ${input.priority})` : ""}.`,
        });
        return;
      }

      if (input.priority !== undefined) {
        throw new Error("Priority can only be changed on an unstarted queued run.");
      }

      const nextGoal = input.goal !== undefined ? input.goal : run.goal;
      const nextTargets = input.targets !== undefined ? input.targets : run.targets;
      const nextPrimaryWorkspaceId =
        input.primaryWorkspaceId === null
          ? undefined
          : input.primaryWorkspaceId !== undefined
            ? input.primaryWorkspaceId
            : run.primaryWorkspaceId;

      const validated = validateRunInputs({
        goal: nextGoal,
        targets: nextTargets,
        primaryWorkspaceId: nextPrimaryWorkspaceId,
      });

      const now = new Date().toISOString();
      run.goal = validated.goal;
      if (input.title !== undefined) {
        run.title =
          input.title.trim() ||
          validated.goal.split("\n")[0]?.slice(0, 64) ||
          run.title;
      }
      run.targets = nextTargets;
      if (validated.primaryWorkspaceId) {
        run.primaryWorkspaceId = validated.primaryWorkspaceId;
      } else {
        delete run.primaryWorkspaceId;
      }
      run.debateWorkspaceId = validated.debateWorkspaceId;

      if (input.knowledgePaths !== undefined) {
        run.knowledgePaths = mergeUniqueStrings(input.knowledgePaths);
      }
      const effectiveKnowledge = mergeUniqueStrings(s?.knowledgePaths ?? [], run.knowledgePaths);

      if (input.referenceUrls !== undefined) {
        run.referenceUrls = mergeUniqueStrings(input.referenceUrls);
      }
      if (input.spec !== undefined) {
        run.spec = input.spec;
      }
      if (input.configOverrides !== undefined) {
        run.config = mergeRunConfig(run.config, input.configOverrides);
      }

      run.inputsUpdatedAt = now;
      run.logs.push({
        id: makeId("log"),
        timestamp: now,
        level: "info",
        message: `Updated run inputs/configuration (${nextTargets.length} target(s), ${effectiveKnowledge.length} effective knowledge path(s)).`,
      });
    });

    if (!updated) {
      throw new Error(`Run not found: ${input.runId}`);
    }
    if (queuedPriority !== undefined) {
      this.scheduler.reprioritize(input.runId, queuedPriority);
    }
    return updated;
  }

  resolveApproval(input: {
    runId: string;
    decision: "approve" | "revise" | "cancel";
    note?: string;
    selectedTaskIds?: string[];
    expectedGateKind?: "plan" | "final";
  }): AdeRun {
    const run = this.store.get(input.runId);
    if (!run) {
      throw new Error(`Run not found: ${input.runId}`);
    }

    // Stale-card guard: reject if gate kind doesn't match
    if (input.expectedGateKind && run.pendingGate?.kind !== input.expectedGateKind) {
      throw new Error(`Run ${input.runId} gate kind changed from ${input.expectedGateKind} to ${run.pendingGate?.kind}; please refresh.`);
    }

    const pending = this.pendingApprovals.get(input.runId);
    if (!pending) {
      // After a restart the gate is persisted but its lifecycle may still be on its way back to
      // it (or not resumed yet): keep the decision and hand it to the gate when it re-opens.
      const atGate =
        run.pendingGate !== null &&
        (run.status === "awaiting_plan_approval" || run.status === "awaiting_final_approval");
      if (!atGate) {
        throw new Error(`Run ${input.runId} is not waiting for approval.`);
      }
      this.earlyDecisions.set(input.runId, {
        gateKind: run.pendingGate!.kind,
        gateRequestedAt: run.pendingGate!.requestedAt,
        decision: input.decision,
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.selectedTaskIds !== undefined ? { selectedTaskIds: input.selectedTaskIds } : {}),
      });
      if (!this.activeAbortControllers.has(input.runId)) this.resumeRun(input.runId);
      return this.store.get(input.runId) ?? run;
    }

    pending.cleanup();
    pending.resolve({
      decision: input.decision,
      note: input.note,
      selectedTaskIds: input.selectedTaskIds,
    });
    this.pendingApprovals.delete(input.runId);

    const updated = this.store.get(input.runId);
    return updated ?? run;
  }

  /** Add a human reply to a forum thread of an active run. Injected into the next agent turn of that thread. */
  postHumanReply(input: { runId: string; threadId: string; parentId?: string; body: string }): ForumPost {
    const run = this.store.get(input.runId);
    if (!run) throw new Error(`Run ${input.runId} not found.`);
    if (TERMINAL_STATUSES.has(run.status)) {
      throw new Error(`Run ${input.runId} is ${run.status}; forum replies are only accepted on active runs.`);
    }
    if (!run.forum.threads.some((t) => t.id === input.threadId)) {
      throw new Error(`Forum thread ${input.threadId} does not exist on run ${input.runId}.`);
    }
    if (input.parentId && !run.forum.posts.some((p) => p.id === input.parentId && p.threadId === input.threadId)) {
      throw new Error(`Parent post ${input.parentId} not found in thread ${input.threadId}.`);
    }
    const body = input.body.trim();
    if (!body) throw new Error("Reply body must not be empty.");
    const post = this.store.addForumPost(input.runId, {
      threadId: input.threadId,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      authorRole: "human",
      agentId: null,
      kind: "reply",
      summary: summarizeForForum(body),
      body,
    });
    if (!post) throw new Error(`Failed to store forum reply on run ${input.runId}.`);
    this.store.appendLog(input.runId, "info", `Human replied on forum thread ${input.threadId}.`);
    return post;
  }

  private ensureBaseThreads(runId: string): void {
    this.store.ensureForumThread(runId, { id: DEBATE_THREAD_ID, kind: "debate", title: "Debate & specification" });
    this.store.ensureForumThread(runId, { id: GENERAL_THREAD_ID, kind: "general", title: "Run coordination" });
  }

  /** Launch config for a role, honoring a persisted quota-fallback override. */
  private effectiveLaunch(
    runId: string,
    launches: RoleLaunches,
    role: keyof RoleLaunches,
    overrideKey: string = role,
  ): ResolvedRoleLaunch {
    const override = this.store.get(runId)?.roleOverrides?.[overrideKey];
    if (!override || override === launches[role].providerModel) return launches[role];
    // roleOverrides always names the model the role's current agent runs on, so the
    // override is returned even while it sits on cooldown: the turn wrapper marks it
    // and swaps again. modeId belongs to the override's provider; reuse the mode
    // picked at swap time so later agents keep the run's permission-mode behaviour.
    const picked = this.overrideLaunches.get(runId)?.get(overrideKey);
    return { providerModel: override, ...(picked?.modeId ? { modeId: picked.modeId } : {}) };
  }

  /** Best non-exhausted, non-current model for `role`, ranked by scoreModelForRole. */
  private async pickFallbackModelFor(
    role: AgentRoleKind,
    current: string,
    counterpartProvider?: string,
    alsoExhausted?: ReadonlySet<string>,
  ) {
    const options = await discoverAvailableProviders(this.paseo).catch(() => []);
    if (options.length === 0) return undefined;
    return pickFallbackModel(options, role, {
      isExhausted: (id) => this.exhaustedModels.isExhausted(id) || (alsoExhausted?.has(id) ?? false),
      current,
      counterpartProvider,
    });
  }

  /** Best-effort cleanup of an agent replaced by a quota fallback. */
  private retireAgent(agent: PaseoAgentHandle): void {
    const archive = (agent as { archive?: () => Promise<unknown> }).archive;
    if (typeof archive !== "function") return;
    void archive.call(agent).catch(() => undefined);
  }

  /**
   * Runs one agent turn, switching to another model when the provider reports quota
   * exhaustion. Each swap recreates the agent in the same workspace with the same
   * labels/MCP extras and the mode picked for the new provider, prepends a handoff
   * block to the prompt, persists the agent id and `run.roleOverrides[role]`, and
   * emits one forum status post plus one warn log. Swaps per turn are bounded by
   * `maxModelFallbacks`; when no swap is left the turn waits for a quota reset of at
   * most 10 minutes or fails with "All models for <role> are out of quota".
   */
  private async runRoleTurnWithFallback(
    runId: string,
    slot: { agent: PaseoAgentHandle; providerModel: string },
    opts: {
      role: AgentRoleKind;
      /** Key under run.roleOverrides (defaults to role; "prover" for the formal prover). */
      overrideKey?: string;
      counterpartProvider?: () => string | undefined;
      workspace: PaseoWorkspaceHandle;
      recreate: (providerModel: string, modeId: string | undefined) => Promise<PaseoAgentHandle>;
      forumThreadId?: string;
      /** Goal/spec/task context + previous agent's last summary, evaluated at swap time. */
      handoffContext?: () => string;
      /** Adds the "partial edits may exist; run git status/git diff" note (executor-like roles). */
      executorNote?: boolean;
      signal: AbortSignal;
      prompt: string;
      onPermissionPause: () => void;
      onRetry?: (attempt: number, maxAttempts: number, error: string) => void;
      onAgentChange?: (agent: PaseoAgentHandle, providerModel: string) => void;
    },
  ): Promise<{ text: string; result: PaseoAgentRunResult }> {
    const basePrompt = opts.prompt;
    let prompt = basePrompt;
    const s = await readSettingsValues(this.settings);
    const enabled = s?.quotaFallbackEnabled ?? this.quotaFallbackEnabled;
    const maxSwaps = s?.maxModelFallbacks ?? this.maxModelFallbacks;
    const cooldownMinutes = s?.quotaCooldownMinutes ?? this.quotaCooldownMinutes;
    const run = this.store.get(runId);
    const permissionMode = run?.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
    const roleLabel = opts.role;

    let swaps = 0;
    let waits = 0;
    /** Candidates whose swap failed (e.g. agent creation); skipped for this turn. */
    const unavailablePicks = new Set<string>();
    for (;;) {
      try {
        return await runTurnWithPermissionWait(
          slot.agent,
          prompt,
          opts.signal,
          opts.onPermissionPause,
          opts.onRetry,
          !enabled,
        );
      } catch (error) {
        if (!(error instanceof QuotaExhaustedError) || opts.signal.aborted || !enabled) throw error;

        this.exhaustedModels.mark(
          slot.providerModel,
          exhaustedUntilMs(error.quota, Date.now(), cooldownMinutes),
        );

        const pick = await this.pickFallbackModelFor(
          opts.role,
          slot.providerModel,
          opts.counterpartProvider?.(),
          unavailablePicks,
        );

        if (pick && swaps < maxSwaps) {
          swaps += 1;
          const previousModel = slot.providerModel;
          const previousAgent = slot.agent;
          try {
            const snapshot = await this.paseo.providers.snapshot().catch(() => null);
            const modes = snapshot?.entries.find((e) => e.provider === pick.option.provider)?.modes;
            const modeId = pickModeForRole(opts.role, modes, permissionMode);
            const nextAgent = await opts.recreate(pick.option.id, modeId);
            slot.agent = nextAgent;
            slot.providerModel = pick.option.id;
            const overrideKey = opts.overrideKey ?? opts.role;
            this.store.mutate(runId, (r) => {
              r.roleOverrides = { ...(r.roleOverrides ?? {}), [overrideKey]: pick.option.id };
            });
            let byKey = this.overrideLaunches.get(runId);
            if (!byKey) {
              byKey = new Map();
              this.overrideLaunches.set(runId, byKey);
            }
            byKey.set(overrideKey, { providerModel: pick.option.id, ...(modeId ? { modeId } : {}) });
            opts.onAgentChange?.(nextAgent, pick.option.id);
            if (previousAgent !== nextAgent) this.retireAgent(previousAgent);

            const handoff = [
              "## Model Fallback Handoff",
              `The previous agent (${previousModel}) exhausted its provider quota; you are continuing the same task on ${pick.option.id}.`,
              opts.handoffContext?.(),
              opts.executorNote
                ? "Partial edits may exist from the previous agent; run `git status` and `git diff` first to see the current state."
                : "",
            ]
              .filter((part): part is string => Boolean(part && part.trim().length > 0))
              .join("\n\n");
            prompt = `${handoff}\n\n${basePrompt}`;

            const note = `${roleLabel} quota exhausted on ${previousModel}; switched to ${pick.option.id}${pick.breaksDistinct ? " (reuses the counterpart provider)" : ""}.`;
            this.store.addForumPost(runId, {
              threadId: opts.forumThreadId ?? GENERAL_THREAD_ID,
              authorRole: "system",
              agentId: null,
              kind: "status",
              provider: pick.option.id,
              summary: note,
            });
            this.store.appendLog(runId, "warn", note);
            continue;
          } catch (swapError) {
            if (opts.signal.aborted) throw swapError;
            // The swap itself failed (e.g. agent creation): skip this candidate and
            // let the next quota failure try another model within the same budget.
            unavailablePicks.add(pick.option.id);
            const msg = swapError instanceof Error ? swapError.message : String(swapError);
            this.store.appendLog(
              runId,
              "warn",
              `${roleLabel} fallback to ${pick.option.id} failed: ${msg}.`,
            );
            continue;
          }
        }

        // No swap left: wait for the earliest quota reset (at most 10 minutes) or fail clearly.
        const earliest = this.exhaustedModels.earliestReset();
        const now = Date.now();
        if (waits < maxSwaps && earliest !== undefined && earliest - now <= MAX_QUOTA_WAIT_MS) {
          waits += 1;
          const waitMs = Math.max(earliest - now, 0);
          this.store.appendLog(
            runId,
            "info",
            `All models for ${roleLabel} are out of quota; waiting ${Math.ceil(waitMs / 1000)}s for the earliest reset (${new Date(earliest).toISOString()}).`,
          );
          await sleepWithAbort(waitMs + 500, opts.signal);
          if (opts.signal.aborted) throw new Error("Run canceled.");
          continue;
        }

        if (error.quota?.resetMs === undefined) {
          // No stated reset and nothing to swap to: keep the pre-fallback behaviour of
          // retrying the turn as an ordinary failure rather than failing instantly.
          return runTurnWithPermissionWait(
            slot.agent,
            prompt,
            opts.signal,
            opts.onPermissionPause,
            opts.onRetry,
            true,
          );
        }

        if (pick) {
          throw new Error(
            `Model fallback budget exhausted for ${roleLabel} after ${swaps} swap(s) (maxModelFallbacks=${maxSwaps}); candidates such as ${pick.option.id} remain (earliest reset ${earliest !== undefined ? new Date(earliest).toISOString() : "unknown"}).`,
          );
        }
        throw new Error(
          `All models for ${roleLabel} are out of quota (earliest reset ${earliest !== undefined ? new Date(earliest).toISOString() : "unknown"}).`,
        );
      }
    }
  }

  cancelRun(runId: string, expectedStatus?: string): AdeRun | null {
    const run = this.store.get(runId);
    if (!run) return null;

    // Stale-card guard: reject if status has changed
    if (expectedStatus && run.status !== expectedStatus) {
      throw new Error(`Run ${runId} status changed from ${expectedStatus} to ${run.status} while dragging; please refresh.`);
    }

    const controller = this.activeAbortControllers.get(runId);
    controller?.abort();
    // The run loop's finally also cleans up; this covers runs canceled outside it (queued,
    // gate-waiting) and is idempotent (`force: true`).
    void removeGateCacheForRun(runId).catch((err) =>
      console.error("[ADE] gate cache cleanup failed:", err),
    );
    this.earlyDecisions.delete(runId);
    this.scheduler.forget(runId);
    const pending = this.pendingApprovals.get(runId);
    if (pending) {
      pending.cleanup();
      pending.resolve({ decision: "cancel", note: "Canceled by user." });
      this.pendingApprovals.delete(runId);
    }
    return this.store.mutate(runId, (r) => {
      if (r.status !== "completed" && r.status !== "failed") {
        r.status = "canceled";
        r.pendingGate = null;
        delete r.dependencyWait;
        // Clear queueOrder when canceled
        if (r.intake?.queueOrder) {
          r.intake = { ...r.intake, queueOrder: undefined };
        }
      }
    });
  }

  /**
   * Pause at an approval gate. The run gives its scheduler slot back while it waits and asks for
   * one again (ahead of fresh runs) after an approve/revise decision. `resumeGate` re-opens a gate
   * persisted before a restart, keeping its original deadline.
   */
  private async waitForGate(
    runId: string,
    kind: "plan" | "final",
    summary: string,
    signal: AbortSignal,
    resumeGate?: ApprovalGate | null,
  ): Promise<GateDecisionInput> {
    this.scheduler.release(runId);
    let result: GateDecisionInput;
    const persisted = this.store.get(runId)?.decidedGate;
    if (persisted && persisted.kind === kind) {
      // Decided before a restart (the run was waiting for a slot): act on it, do not re-ask.
      result = {
        decision: persisted.decision,
        ...(persisted.note !== undefined ? { note: persisted.note } : {}),
        ...(persisted.selectedTaskIds ? { selectedTaskIds: persisted.selectedTaskIds } : {}),
      };
      this.store.appendLog(runId, "info", `Applying the ${kind} gate decision "${persisted.decision}" recorded before the restart.`);
    } else {
      this.gateRunIds.add(runId);
      this.publishQueue();
      try {
        result = await this.awaitGateDecision(runId, kind, summary, signal, resumeGate ?? null);
      } finally {
        this.gateRunIds.delete(runId);
        this.publishQueue();
      }
    }
    if (this.disposing) throw new EngineShutdownError();
    // Approving the result only marks the run completed: no slot needed.
    if (result.decision !== "cancel" && !(kind === "final" && result.decision === "approve")) {
      const snap = this.scheduler.snapshot();
      if (snap.activeRunIds.length >= snap.limit) {
        this.store.appendLog(
          runId,
          "info",
          `Gate decision "${result.decision}" recorded; waiting for a free slot (${snap.activeRunIds.length}/${snap.limit} runs working).`,
        );
      }
      await this.reacquireSlot(runId, signal);
    }
    this.store.mutate(runId, (r) => {
      delete r.decidedGate;
    });
    return result;
  }

  /** A slot for a run that gave its own back while it waited for a person; goes ahead of fresh runs. */
  private reacquireSlot(runId: string, signal: AbortSignal): Promise<void> {
    const run = this.store.get(runId);
    return this.scheduler.acquire(
      runId,
      {
        kind: "resume",
        priority: run?.intake?.priority ?? RUN_PRIORITY_DEFAULT,
        queuedAt: run?.intake?.queuedAt ?? run?.createdAt ?? new Date().toISOString(),
      },
      signal,
    );
  }

  private awaitGateDecision(
    runId: string,
    kind: "plan" | "final",
    summary: string,
    signal: AbortSignal,
    resumeGate: ApprovalGate | null,
  ): Promise<GateDecisionInput> {
    const existingRun = this.store.get(runId);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    let gate: ApprovalGate;
    let timeoutMs: number;
    let timeoutMinutes: number;
    let timeoutAction: NonNullable<ApprovalGate["timeoutAction"]>;
    if (resumeGate && resumeGate.kind === kind) {
      gate = resumeGate;
      timeoutAction = resumeGate.timeoutAction ?? "keep_waiting";
      timeoutMinutes = existingRun?.config.approvalTimeoutMinutes ?? 0;
      const expires = resumeGate.expiresAt ? Date.parse(resumeGate.expiresAt) : NaN;
      // A deadline that passed while ADE was down fires right away (after a short grace period).
      timeoutMs =
        Number.isFinite(expires) && timeoutAction !== "keep_waiting" ? Math.max(1_000, expires - nowMs) : 0;
    } else {
      timeoutMinutes = existingRun?.config.approvalTimeoutMinutes ?? 5;
      timeoutAction =
        kind === "plan"
          ? (existingRun?.config.onPlanTimeout ?? "auto_approve")
          : existingRun && !isRunGreen(existingRun)
            ? "keep_waiting"
            : (existingRun?.config.onFinalTimeout ?? "auto_approve");
      timeoutMs =
        timeoutMinutes > 0 && timeoutAction !== "keep_waiting"
          ? this.resolveTimeoutMs(timeoutMinutes)
          : 0;
      const expiresAt = timeoutMs > 0 ? new Date(nowMs + timeoutMs).toISOString() : undefined;
      gate = {
        kind,
        requestedAt: now,
        ...(expiresAt ? { expiresAt, timeoutAction } : {}),
        summary,
      };
    }

    const isResume = gate === resumeGate;
    this.store.mutate(runId, (run) => {
      run.status = kind === "plan" ? "awaiting_plan_approval" : "awaiting_final_approval";
      run.pendingGate = gate;
      if (kind === "plan") markPlanGate(run, "requested", gate.requestedAt);
      run.logs.push({
        id: makeId("log"),
        timestamp: now,
        level: "info",
        message: isResume
          ? `Re-opened ${kind} approval gate after restart${timeoutMs > 0 ? ` (deadline ${gate.expiresAt})` : ""}.`
          : kind === "plan"
            ? `Paused at Semi-auto Gate 1: awaiting plan approval${timeoutMs > 0 ? ` (${timeoutMinutes}m timeout -> ${timeoutAction})` : ""}.`
            : `Paused at Semi-auto Gate 2: awaiting final approval${timeoutMs > 0 ? ` (${timeoutMinutes}m timeout -> ${timeoutAction})` : ""}.`,
      });
    });

    const run = this.store.get(runId);
    if (!isResume) {
      void this.notifications
        .send({
          title: kind === "plan" ? "ADE: kế hoạch chờ duyệt" : "ADE: kết quả chờ duyệt",
          body: `${run?.title ?? runId}: ${summary.slice(0, 120)}${timeoutMs > 0 ? ` (tự ${timeoutAction === "auto_approve" ? "duyệt" : "hủy"} sau ${timeoutMinutes} phút)` : ""}`,
          key: `ade-gate-${runId}-${kind}`,
        })
        .catch((err) => console.error("[ADE] Notification error:", err));
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal.removeEventListener("abort", onAbort);
      };

      const finish = (result: GateDecisionInput, recordedDecision: ApprovalGate["decision"]) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingApprovals.delete(runId);
        if (this.disposing) {
          // Keep the gate persisted: it is re-opened when the plugin starts again.
          resolve(result);
          return;
        }
        this.store.mutate(runId, (r) => {
          const resolvedAt = new Date().toISOString();
          if (kind === "plan") markPlanGate(r, "resolved", resolvedAt);
          if (r.pendingGate) {
            r.gateHistory.push({
              ...r.pendingGate,
              resolvedAt,
              decision: recordedDecision,
              note: result.note,
            });
            r.pendingGate = null;
          }
          if (result.decision === "approve" || result.decision === "revise") {
            r.decidedGate = {
              kind,
              decision: result.decision,
              ...(result.note !== undefined ? { note: result.note } : {}),
              ...(result.selectedTaskIds ? { selectedTaskIds: result.selectedTaskIds } : {}),
            };
          }
        });
        resolve(result);
      };

      const onAbort = () => {
        finish({ decision: "cancel", note: "Aborted." }, "canceled");
      };
      signal.addEventListener("abort", onAbort, { once: true });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const isAutoApprove = timeoutAction === "auto_approve";
          // A failed quality gate is never auto-approved: the final gate keeps waiting for a
          // person (who may still approve explicitly — that is the only way a failed gate
          // reaches a commit).
          if (kind === "final" && isAutoApprove && !gatesOk(this.store.get(runId)?.gates ?? [])) {
            const note =
              "Final-gate timeout reached, but a quality gate failed: not auto-approving. The gate stays open until a person decides.";
            this.store.appendLog(runId, "warn", note);
            void this.notifications
              .send({
                title: "ADE: cổng cuối chưa tự duyệt — quality gate thất bại",
                body: `${run?.title ?? runId}: ${note}`,
                key: `ade-gate-timeout-gates-${runId}`,
              })
              .catch(() => {});
            return;
          }
          const note = isAutoApprove
            ? `Auto-approved after ${timeoutMinutes}m without user response.`
            : `Canceled after ${timeoutMinutes}m without user response.`;
          this.store.appendLog(runId, "warn", note);
          void this.notifications
            .send({
              title: isAutoApprove
                ? `ADE tự duyệt (hết ${timeoutMinutes} phút chờ)`
                : `ADE hết thời gian chờ (${timeoutMinutes} phút)`,
              body: `${run?.title ?? runId}: ${note}`,
              key: `ade-gate-timeout-${runId}-${kind}`,
            })
            .catch(() => {});

          finish(
            { decision: isAutoApprove ? "approve" : "cancel", note },
            isAutoApprove ? "auto_approved" : "timed_out",
          );
        }, timeoutMs);
      }

      const pending: PendingApproval = {
        cleanup,
        resolve: (result) => {
          const mapped: ApprovalGate["decision"] =
            result.decision === "approve"
              ? "approved"
              : result.decision === "revise"
                ? "revise"
                : "canceled";
          finish(result, mapped);
        },
      };
      this.pendingApprovals.set(runId, pending);

      // A decision that arrived while the resumed lifecycle was still on its way to this gate.
      // Only for the same gate it was made on; a gate re-opened from scratch must be seen first.
      const early = this.earlyDecisions.get(runId);
      if (early) {
        this.earlyDecisions.delete(runId);
        if (early.gateKind === kind && early.gateRequestedAt === gate.requestedAt) {
          const { gateKind: _k, gateRequestedAt: _r, ...decision } = early;
          pending.resolve(decision);
        } else {
          this.store.appendLog(runId, "warn", "A gate decision sent during the restart was for a gate that no longer exists; please decide again.");
        }
      }
    });
  }

  private async executeRunLifecycle(
    runId: string,
    signal: AbortSignal,
    resumeFrom: ResumePoint = "start",
  ): Promise<void> {
    try {
      const queued = this.store.get(runId);
      if (!queued) return;

      // 0. Ordered linked jobs: a dependent holds no slot and does no work until every
      // predecessor completed and its delivery settled (or it is canceled by the cascade).
      if ((resumeFrom === "start" || resumeFrom === "execute") && !(await this.dependencies.waitForRunDependencies(runId, signal))) {
        return;
      }

      // 0. Scheduler slot. Gates hold no slot, so a run resumed at a gate starts without one.
      if (resumeFrom === "start" || resumeFrom === "execute") {
        const kind = queued.startedAt ? "resume" : "fresh";
        const snap = this.scheduler.snapshot();
        // Runs from the New Run form are started by the user directly: a paused queue holds
        // back queued jobs only. Both still respect the slot limit.
        const bypassPause = !queued.intake;
        if (snap.activeRunIds.length >= snap.limit || (snap.paused && kind === "fresh" && !bypassPause)) {
          this.store.appendLog(
            runId,
            "info",
            snap.paused && kind === "fresh" && !bypassPause
              ? `Queue is paused${this.store.getQueueMeta().pausedReason ? ` (${this.store.getQueueMeta().pausedReason})` : ""}; waiting for it to resume.`
              : `Waiting for a free slot: ${snap.activeRunIds.length}/${snap.limit} runs working (raise "Runs working at the same time" in settings to run more).`,
          );
        }
        await this.scheduler.acquire(
          runId,
          {
            kind,
            priority: queued.intake?.priority ?? RUN_PRIORITY_DEFAULT,
            queuedAt: queued.intake?.queuedAt ?? queued.createdAt,
            ...(bypassPause ? { bypassPause: true } : {}),
            ...(queued.intake?.queueOrder ? { manualOrder: queued.intake.queueOrder } : {}),
          },
          signal,
        );
      }
      if (signal.aborted) throw new Error("Run canceled.");
      this.store.mutate(runId, (r) => {
        if (!r.startedAt) r.startedAt = new Date().toISOString();
        delete r.interruptedAt;
        // Clear queueOrder when run gets a slot (no longer in fresh queue)
        if (r.intake?.queueOrder) {
          r.intake = { ...r.intake, queueOrder: undefined };
        }
      });
      await this.workspaces.materializeDeferredTargets(runId);
      // Ordered linked jobs: the workspaces above branched off the project root; pull each
      // settled predecessor's delivered commit in before any work starts (first start only —
      // resumes and gate returns must not re-merge into a dirty tree).
      if (resumeFrom === "start") {
        await this.dependencies.mergeDependencyCommits(runId, signal);
      }

      const initialRun = this.store.get(runId);
      if (!initialRun) return;

      const settingsState = await this.settings.read();
      const s = settingsState.status === "ready" ? settingsState.values : null;
      const effectiveSpecMode = initialRun.config.specMode ?? s?.specMode ?? "embedded";
      // Resolve memory integration (hindsight + graphify)
      const memoryCfg = resolveMemoryConfig(s, initialRun.config.memory);

      // MEM-1: resolve the Paseo project root (never a worktree name) so the
      // per-project Hindsight bank and the Graphify project_path match the
      // interactive session. Persisted as run.memoryContext for the agent hint.
      if (memoryCfg.enabled) {
        const memProject = await this.resolveMemoryProject(initialRun);
        if (memProject.projectRootPath) memoryCfg.projectRootPath = memProject.projectRootPath;
        const bank = resolveHindsightBank(memoryCfg);
        const root = memoryCfg.projectRootPath;
        const signals =
          root && memoryCfg.graphifyEnabled
            ? await detectWorkspaceSignals(root).catch(() => null)
            : null;
        const graphifyProjectPath = root
          ? (mapToGraphifyPath(root, memoryCfg.graphifyPathMappings) ?? undefined)
          : undefined;
        const memoryContext: NonNullable<AdeRun["memoryContext"]> = {
          bankUrl: bank.url,
          bankSource: bank.source,
          ...(bank.source === "project" && bank.url
            ? { projectSlug: bank.url.replace(/\/+$/, "").split("/").pop() }
            : {}),
          ...(root ? { projectRootPath: root } : {}),
          ...(graphifyProjectPath ? { graphifyProjectPath } : {}),
          graphPresent: Boolean(signals?.graphifyGraphPath),
        };
        const prev = initialRun.memoryContext;
        const changed =
          !prev ||
          prev.bankUrl !== memoryContext.bankUrl ||
          prev.bankSource !== memoryContext.bankSource ||
          prev.projectRootPath !== memoryContext.projectRootPath ||
          prev.graphPresent !== memoryContext.graphPresent;
        this.store.mutate(runId, (r) => {
          r.memoryContext = memoryContext;
        });
        if (changed) {
          this.store.appendLog(
            runId,
            "info",
            bank.url
              ? `Memory project root: ${root ?? "(unknown)"}; Hindsight bank ${bank.url} (${bank.source}).`
              : `Memory project root: ${root}; not in the project table (~/.config/mem/projects.json), so Hindsight is off for this run.`,
          );
        }
      }

      if (resumeFrom === "start") {
        await this.prepareRunContext(runId, initialRun, s, memoryCfg, effectiveSpecMode, signal);
      }

      // Resolve providers & models
      const permissionMode =
        initialRun.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
      // Providers can still be starting right after a daemon restart: retry with backoff.
      const launches = await withRetry(
        () => {
          // Quota-fallback overrides from earlier turns/runs seed the requested providers;
          // models on cooldown are skipped inside resolveRoleLaunches.
          const overrides = initialRun.roleOverrides ?? {};
          return resolveRoleLaunches(
            this.paseo,
            {
              proposer: overrides.proposer ?? initialRun.config.proposerProvider,
              critic: overrides.critic ?? initialRun.config.criticProvider,
              executor: overrides.executor ?? overrides.prover ?? initialRun.config.executorProvider,
              reviewer: overrides.reviewer ?? initialRun.config.reviewerProvider,
            },
            {
              permissionMode,
              onFallback: (role, requested) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Configured provider model "${requested}" for role ${role} is not available on this daemon; falling back to automatic selection.`,
                ),
              isExhausted: (id) => this.exhaustedModels.isExhausted(id),
            },
          );
        },
        {
          attempts: PROVIDER_RESOLVE_ATTEMPTS,
          delayMs: PROVIDER_RESOLVE_DELAY_MS,
          signal,
          onRetry: (attempt, message) =>
            this.store.appendLog(
              runId,
              "warn",
              `Providers not ready (${message}); retrying ${attempt}/${PROVIDER_RESOLVE_ATTEMPTS - 1}...`,
            ),
        },
      );
      this.store.appendLog(
        runId,
        "info",
        `Debate panel: Proposer=${launches.proposer.providerModel}, Critic=${launches.critic.providerModel}, Executor=${launches.executor.providerModel}, Reviewer=${launches.reviewer.providerModel}`,
      );

      this.ensureBaseThreads(runId);
      const job = new FlowJob(this.jobHost(runId, launches, memoryCfg), runId, jobPatchDir(this.flowCacheRoot, runId));

      // 2. The list of flows, until the person agrees with it.
      if (resumeFrom === "start" || resumeFrom === "plan_gate") {
        let note: string | undefined;
        for (let planned = resumeFrom === "plan_gate"; ; planned = false) {
          if (!planned) {
            await job.plan(note, signal);
            this.store.mutate(runId, (r) => {
              delete r.activeRevision;
            });
          }
          if (signal.aborted) throw new Error("Run canceled.");
          const planRun = this.store.get(runId);
          if (!planRun) return;
          if (!planRun.config.requirePlanApproval) break;

          const resumeGate = planned ? planRun.pendingGate : null;
          const gate = await this.waitForGate(runId, "plan", resumeGate?.summary ?? planGateSummary(planRun), signal, resumeGate);
          if (gate.decision === "cancel") {
            this.store.mutate(runId, (r) => {
              r.status = "canceled";
              // Clear queueOrder when canceled at gate
              if (r.intake?.queueOrder) {
                r.intake = { ...r.intake, queueOrder: undefined };
              }
            });
            return;
          }
          if (gate.decision === "revise") {
            const request = gate.note || "Please revise the list of flows based on user review.";
            note = request;
            this.store.mutate(runId, (r) => {
              r.activeRevision = { kind: "plan", note: request };
            });
            this.store.appendLog(runId, "info", `User requested plan revision: ${request}`);
            continue;
          }
          job.approve(gate.note?.startsWith("Auto-approved") ? undefined : gate.note, gate.selectedTaskIds);
          break;
        }
      }

      // 3. The flows, then the result, until the person agrees with it.
      let revisionNote: string | undefined =
        resumeFrom === "execute" && initialRun.activeRevision?.kind === "final" ? initialRun.activeRevision.note : undefined;
      let skipExecution = resumeFrom === "final_gate";
      let resumed = resumeFrom === "execute" || resumeFrom === "final_gate";

      for (;;) {
        let resumeGate: ApprovalGate | null = null;
        let formalSummary = "";
        if (skipExecution) {
          resumeGate = this.store.get(runId)?.pendingGate ?? null;
          skipExecution = false;
        } else {
          await job.execute({ resumed, revisionNote }, signal);
          resumed = false;
          this.store.mutate(runId, (r) => {
            delete r.activeRevision;
          });
          if (signal.aborted) throw new Error("Run canceled.");
          formalSummary = await job.recheck(signal);
          if (signal.aborted) throw new Error("Run canceled.");
        }

        const postExecRun = this.store.get(runId);
        if (!postExecRun) return;

        const failedCount = postExecRun.executions.filter((e) => e.status === "failed").length;
        const completedCount = postExecRun.executions.filter((e) => e.status === "completed").length;

        if (!postExecRun.config.requireFinalApproval) {
          // Nobody approves the result, so only a green one counts as completed (and gets committed).
          // Everything else is a failure: it counts for the circuit breaker and the work stays in
          // its worktree for the user to inspect.
          const green = isRunGreen(postExecRun);
          this.store.mutate(runId, (r) => {
            r.status = green ? "completed" : "failed";
            if (!green) {
              const open = r.flows?.final?.open ?? [];
              r.error = `Kết quả chưa đạt và job này không có bước duyệt cuối${open.length > 0 ? `: ${open.join("; ")}` : "."}`;
            }
          });
          break;
        }

        // Other ADE runs that changed the same files of this project (merge order matters).
        const conflicts = resumeGate
          ? []
          : findFileConflicts(
              postExecRun,
              this.store.listSummaries().map((sum) => this.store.get(sum.id)).filter((r): r is AdeRun => Boolean(r)),
            );
        const conflictSection = formatConflicts(conflicts);
        if (conflicts.length > 0) {
          this.store.appendLog(runId, "warn", `Possible file conflicts with ${conflicts.length} other ADE run(s): ${conflicts.map((c) => c.runId).join(", ")}.`);
          this.ensureBaseThreads(runId);
          this.store.addForumPost(runId, {
            threadId: GENERAL_THREAD_ID,
            authorRole: "system",
            agentId: null,
            kind: "status",
            summary: `Có thể xung đột với ${conflicts.length} lượt chạy ADE khác`,
            body: conflictSection,
          });
        }
        const gateSummary = [finalGateSummary(postExecRun), formatGateSummary(postExecRun.gates ?? [])]
          .filter(Boolean)
          .join("\n\n");
        const finalSummary =
          resumeGate?.summary ??
          `${completedCount}/${postExecRun.executions.length} luồng đạt${failedCount > 0 ? `, ${failedCount} thất bại` : ""}. Xem lại diff trước khi chốt.${formalSummary ? `\n\n${formalSummary}` : ""}${gateSummary ? `\n\n${gateSummary}` : ""}${conflictSection ? `\n\n${conflictSection}` : ""}`;
        const blockOnConflicts = conflicts.length > 0 && (s?.blockAutoApproveOnConflicts ?? true);

        if (!resumeGate && postExecRun.config.finalAutoApproveIfGreen && isRunGreen(postExecRun) && !blockOnConflicts) {
          const now = new Date().toISOString();
          this.store.mutate(runId, (r) => {
            r.gateHistory.push({
              kind: "final",
              requestedAt: now,
              summary: finalSummary,
              resolvedAt: now,
              decision: "auto_approved",
              note: "Auto-approved: every flow and the final tests passed (gate policy).",
            });
            r.status = "completed";
          });
          this.store.appendLog(runId, "info", "Final gate auto-approved: all tasks green. Run completed.");
          void this.notifications
            .send({
              title: "ADE: công việc hoàn thành",
              body: `${postExecRun.title}: ${completedCount} luồng đã đạt, test cuối đạt.`,
              key: `ade-done-${runId}`,
            })
            .catch(() => {});
          break;
        }

        const finalGate = await this.waitForGate(runId, "final", finalSummary, signal, resumeGate);

        if (finalGate.decision === "cancel") {
          this.store.mutate(runId, (r) => {
            r.status = "canceled";
          });
          return;
        }

        if (finalGate.decision === "revise") {
          if (!postExecRun.flows) {
            this.store.appendLog(runId, "warn", "Job này chạy từ trước mô hình luồng nhỏ nên không sửa tiếp được; hãy tạo job mới cho phần cần sửa.");
            skipExecution = true;
            continue;
          }
          const note = finalGate.note || "Please address the user's final review notes.";
          revisionNote = note;
          this.store.mutate(runId, (r) => {
            r.activeRevision = { kind: "final", note };
          });
          this.store.appendLog(runId, "info", `User requested execution revision: ${note}`);
          continue;
        }

        this.store.mutate(runId, (r) => {
          r.status = "completed";
        });
        this.store.appendLog(runId, "info", "Run approved and completed.");
        break;
      }
    } catch (error) {
      if (this.disposing || error instanceof EngineShutdownError) {
        // Plugin stopping: leave the run in its phase; the next start resumes it.
        return;
      }
      if (signal.aborted) {
        this.store.mutate(runId, (r) => {
          if (r.status !== "canceled") r.status = "canceled";
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.store.mutate(runId, (r) => {
        r.status = "failed";
        r.error = message;
        r.pendingGate = null;
      });
      this.store.appendLog(runId, "error", `Run failed: ${message}`);
    } finally {
      this.activeAbortControllers.delete(runId);
      this.earlyDecisions.delete(runId);
      this.gateRunIds.delete(runId);
      if (!this.disposing) {
        // Before the slot is released: a tripped circuit breaker must stop the next run starting.
        const finalStatus = this.store.get(runId)?.status;
        if (finalStatus) this.recordOutcome(finalStatus);
        void this.onRunFinished(runId);
      }
      this.scheduler.forget(runId);
      const finishedStatus = this.store.get(runId)?.status;
      if (finishedStatus && TERMINAL_RUN_STATUSES.has(finishedStatus)) {
        void removeGateCacheForRun(runId).catch((err) =>
          console.error("[ADE] gate cache cleanup failed:", err),
        );
      }
      // Of a run that failed or was canceled, this may be the only copy of some code.
      if (finishedStatus === "completed") void this.removePatches(runId);
    }
  }

  private removePatches(runId: string): Promise<void> {
    return rm(jobPatchDir(this.flowCacheRoot, runId), { recursive: true, force: true }).catch(() => {});
  }

  /** Phase 1 of a fresh run: documentation scan, workspace profiles, and memory recall. */
  private async prepareRunContext(
    runId: string,
    initialRun: AdeRun,
    s: Awaited<ReturnType<typeof readSettingsValues>>,
    memoryCfg: ResolvedMemoryConfig,
    effectiveSpecMode: "embedded" | "off",
    signal: AbortSignal,
  ): Promise<void> {
    // Phase 2 memory lifecycle: probe/init the project's Hindsight bank (guarded
    // update_bank) and Graphify before docs/debate. Non-fatal by contract
    // (FP-3): every outcome degrades to a recorded status, never a failed run.
    if (this.projectPrefs && this.memoryStatusStore) {
      const projectId = this.memoryProjectId(initialRun);
      const primaryTarget =
        initialRun.targets.find((t) => t.workspaceId === initialRun.primaryWorkspaceId) ??
        firstExecutionTarget(initialRun.targets);
      try {
        const result = await ensureProjectMemory(
          { prefs: this.projectPrefs, statusStore: this.memoryStatusStore },
          s,
          {
            ...(projectId ? { projectId } : {}),
            // The Paseo project root (never the worktree) drives bank lookup
            // and graph probing; the worktree cwd is only a fallback, and is
            // flagged as such so it cannot seed a per-project bank slug.
            rootPath: memoryCfg.projectRootPath ?? primaryTarget?.cwd,
            rootIsProjectRoot: memoryCfg.projectRootPath !== undefined,
            rootDirs: [
              memoryCfg.projectRootPath,
              ...initialRun.targets.map((t) => t.cwd),
            ].filter((d): d is string => Boolean(d)),
            // Job/template memory overrides live in run.config.memory; without
            // this the probe would only see project prefs + global settings.
            memoryOverride: initialRun.config.memory ?? null,
          },
          { signal },
        );
        if ("error" in result) {
          this.store.appendLog(runId, "warn", `Project memory check skipped: ${result.error}`);
        } else if (result.hindsight) {
          this.store.appendLog(
            runId,
            result.hindsight.status === "unavailable" ? "warn" : "info",
            `Project memory (Hindsight): ${result.hindsight.status}${result.hindsight.detail ? ` — ${result.hindsight.detail}` : ""}; Graphify: ${result.graphify.status}.`,
          );
        }
      } catch (err) {
        this.store.appendLog(
          runId,
          "warn",
          `Project memory check failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 1. Read Documentation
    this.store.mutate(runId, (r) => {
      r.status = "reading_docs";
    });
    this.store.appendLog(runId, "info", "Scanning workspace docs, knowledge paths, and URLs...");

    const effectiveKnowledgePaths = mergeUniqueStrings(
      s?.knowledgePaths ?? [],
      initialRun.knowledgePaths,
    );

    const scanResult = await scanDocumentation({
      targets: initialRun.targets,
      primaryWorkspaceId: initialRun.primaryWorkspaceId,
      projectRootPath: memoryCfg.projectRootPath,
      knowledgePaths: effectiveKnowledgePaths,
      referenceUrls: initialRun.referenceUrls,
      maxFiles: initialRun.config.docMaxFiles ?? s?.docMaxFiles ?? 25,
      maxCharsPerFile: initialRun.config.docMaxCharsPerFile ?? s?.docMaxCharsPerFile ?? 12000,
      totalMaxChars: initialRun.config.docTotalMaxChars ?? s?.docTotalMaxChars ?? 60000,
      signal,
    });

    const specSection =
      effectiveSpecMode === "embedded" && initialRun.spec?.markdown.trim()
        ? `## Specification (${initialRun.spec.title})\n\n${capSpecMarkdown(initialRun.spec.markdown, MAX_PROMPT_SPEC_CHARS)}`
        : "";
    const initialBrief = [scanResult.contextBrief, specSection].filter(Boolean).join("\n\n");

    this.store.mutate(runId, (r) => {
      r.docs = scanResult.docs;
      r.docsContextSummary = initialBrief;
    });
    this.store.appendLog(
      runId,
      "info",
      `Loaded ${scanResult.docs.length} documentation source(s) (${scanResult.totalChars} chars).`,
    );

    if (signal.aborted) throw new Error("Run canceled.");

    // Persist per-workspace profiles (instruction files, graphify graph, endpoint reachability)
    if (this.workspaceProfiles) {
      for (const target of initialRun.targets) {
        void this.workspaceProfiles
          .recordRun(
            target,
            memoryCfg.enabled
              ? { hindsightUrl: memoryCfg.hindsightUrl, graphifyUrl: memoryCfg.graphifyUrl }
              : null,
            runId,
            memoryCfg.projectRootPath,
          )
          .catch(() => {});
      }
    }

    // Recall relevant long-term memories into the debate context
    const bankUrl = resolveHindsightBankUrl(memoryCfg);
    if (memoryCfg.enabled && memoryCfg.hindsightEnabled && bankUrl) {
      const recallQuery = [
        initialRun.goal,
        ...initialRun.targets.map((t) => `${t.projectName}/${t.name}`),
      ].join("\n");
      const recall = await recallMemory(memoryCfg, recallQuery, {
        signal,
        projectId: this.memoryProjectId(initialRun),
      });
      if (recall.kind === "ok") {
        this.store.mutate(runId, (r) => {
          r.docsContextSummary = `${r.docsContextSummary}\n\n${recall.section}`.trim();
        });
        this.store.appendLog(
          runId,
          "info",
          `Recalled ${recall.count} hindsight memories from ${bankUrl}.`,
        );
      } else if (recall.kind === "empty") {
        this.store.appendLog(runId, "info", `Hindsight recall returned 0 results from ${bankUrl}.`);
      } else {
        this.store.appendLog(runId, "warn", `Hindsight recall failed: ${recall.reason}`);
      }
    }
  }

  /**
   * Paseo project id used for `project:<id>` Hindsight tags: the deferred
   * project target when the run was queued per-project, else a `proj:<id>`
   * workspace id, else the project prefs record matching a target root.
   */
  private memoryProjectId(run: AdeRun): string | null {
    const deferred = run.deferredProjects;
    if (deferred?.primaryProjectId) return deferred.primaryProjectId;
    const firstTarget = deferred?.projectTargets?.[0]?.projectId;
    if (firstTarget) return firstTarget;
    for (const t of run.targets) {
      if (t.workspaceId.startsWith("proj:")) return t.workspaceId.slice("proj:".length);
    }
    for (const t of run.targets) {
      const pref = this.projectPrefs?.findByRootPath(t.cwd);
      if (pref) return pref.projectId;
    }
    return null;
  }

  /**
   * MEM-1: resolve the Paseo project this run belongs to and its root on the
   * host — never a worktree name. Fallback order: the deferred project
   * target's `rootPath` (captured from `paseo.projects.list` at intake), then
   * a fresh `projects.list` match (by project id, else deepest root containing
   * the primary target), then the project prefs `rootPath`, then the parent of
   * `git rev-parse --git-common-dir` on the primary target (a worktree's
   * common dir is the main repo's `.git`). Returns `{projectId, projectRootPath?}`;
   * `projectRootPath` stays undefined when no source knows the project.
   */
  async resolveMemoryProject(run: AdeRun): Promise<{
    projectId: string | null;
    projectRootPath?: string;
  }> {
    const projectId = this.memoryProjectId(run);
    const primary =
      run.targets.find((t) => t.workspaceId === run.primaryWorkspaceId) ??
      firstExecutionTarget(run.targets);
    let root: string | undefined;

    const deferred = run.deferredProjects?.projectTargets ?? [];
    root =
      (projectId ? deferred.find((pt) => pt.projectId === projectId)?.rootPath : undefined) ??
      deferred[0]?.rootPath;

    if (!root) {
      try {
        const res = await this.paseo.projects.list();
        const projects = res.projects ?? [];
        const byId = projectId
          ? projects.find((p) => p.projectId === projectId)
          : undefined;
        const targetCwd = primary?.cwd;
        const byPath = targetCwd
          ? projects
              .filter((p) => {
                const r = path.resolve(p.projectRootPath);
                const t = path.resolve(targetCwd);
                return t === r || t.startsWith(`${r}${path.sep}`);
              })
              .sort((a, b) => b.projectRootPath.length - a.projectRootPath.length)[0]
          : undefined;
        root = (byId ?? byPath)?.projectRootPath;
      } catch {
        // Paseo unavailable: fall through to prefs/git.
      }
    }

    if (!root && this.projectPrefs) {
      const byId = projectId ? this.projectPrefs.get(projectId) : null;
      // findByRootPath is exact-match; a worktree cwd sits inside the project
      // root, so also accept the deepest pref root containing a target cwd.
      const containing = run.targets
        .map((t) => {
          const cwd = path.resolve(t.cwd);
          return this.projectPrefs
            ?.list()
            .filter((p) => {
              const r = path.resolve(p.rootPath);
              return cwd === r || cwd.startsWith(`${r}${path.sep}`);
            })
            .sort((a, b) => b.rootPath.length - a.rootPath.length)[0];
        })
        .find((p): p is NonNullable<typeof p> => Boolean(p));
      root = byId?.rootPath ?? containing?.rootPath;
    }

    if (!root && primary?.cwd && primary.isGit) {
      try {
        const res = await this.exec("git", ["-C", primary.cwd, "rev-parse", "--git-common-dir"], {
          cwd: primary.cwd,
          timeoutMs: 15_000,
        });
        const common = res.stdout.trim();
        if (common) {
          const abs = path.resolve(primary.cwd, common);
          root = path.basename(abs) === ".git" ? path.dirname(abs) : abs;
        }
      } catch {
        // Not a git repository (or git missing): no project root.
      }
    }

    return { projectId, ...(root?.trim() ? { projectRootPath: root.trim() } : {}) };
  }

  /** Build config.mcpServers + ade/memory label extras for an ADE agent role. */
  private memoryAgentExtras(
    runId: string,
    role: AgentMemoryRole,
    memory: ResolvedMemoryConfig,
    extraLabels?: Record<string, string>,
  ): { mcpServers?: AdeMcpServers; labels: Record<string, string> } {
    const mcpServers = buildAgentMcpServers(memory, role);
    return {
      ...(mcpServers ? { mcpServers } : {}),
      labels: {
        "ade/run": runId,
        "ade/role": role,
        "ade/tools": "true",
        ...(mcpServers ? { "ade/memory": "true" } : {}),
        ...extraLabels,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Formal verification (AnTT model proofs)
  // -------------------------------------------------------------------------

  /** Host-level AnTT settings resolved for one run (binaries, cache, allowed axioms). */
  private async anttConfigFor(runId: string, formal?: Pick<FormalState, "allowedAxioms" | "nativeExtensions"> | null): Promise<{
    cfg: AnttConfig;
    formalDir: string;
    finalKernelRecheck: boolean;
  }> {
    const state = await this.settings.read();
    const s = state.status === "ready" ? state.values : null;
    return {
      cfg: anttConfigFromSettings(s, runId, formal),
      formalDir: s?.formalDir ?? "formal",
      finalKernelRecheck: s?.finalKernelRecheck ?? true,
    };
  }

  /** What a job of flows needs from the engine. */
  private jobHost(runId: string, launches: RoleLaunches, memory: ResolvedMemoryConfig): JobHost {
    let gateContexts = new Map<string, TaskGateContext>();
    return {
      paseo: this.paseo,
      store: this.store,
      exec: this.exec,
      stopping: () => this.disposing,
      launch: (role, overrideKey) => this.effectiveLaunch(runId, launches, role, overrideKey),
      runTurn: (slot, turn) => this.runRoleTurnWithFallback(runId, slot, turn),
      extras: (role, labels) => this.memoryAgentExtras(runId, role, memory, labels),
      notify: (message) => {
        void this.notifications.send(message).catch(() => {});
      },
      antt: (formal) => this.anttConfigFor(runId, formal),
      prepareGates: async (plans, signal) => {
        const run = this.store.get(runId);
        if (!run) return;
        const settings = await readSettingsValues(this.settings);
        // Compared with the commit the shared worktree starts from.
        const tasksPlan = plans.map((plan) => ({ ...plan, useWorktree: true }));
        gateContexts = await buildTaskGateContexts({ store: this.store, runId, run: { ...run, tasksPlan }, settings, signal });
      },
      qualityGates: async (places, signal) => {
        const issues: string[] = [];
        for (const { plan, cwd } of places) {
          const gateContext = gateContexts.get(plan.id);
          if (!gateContext) continue;
          issues.push(...(await runTaskQualityGates(this.store, { runId, task: plan, executionCwd: cwd, gateContext, signal })).issues);
        }
        return issues;
      },
      releaseSlot: () => this.scheduler.release(runId),
      acquireSlot: (signal) => this.reacquireSlot(runId, signal),
      collectDiff: collectGitDiff,
      ...this.jobOverrides,
    };
  }
}
