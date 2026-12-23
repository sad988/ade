import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PaseoAgentHandle, PaseoAgentRunResult, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import {
  type AdeRun,
  type ApprovalGate,
  type DebateMessage,
  firstExecutionTarget,
  type IntakeSource,
  isUnstartedQueuedRun,
  type LoopPingResult,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  type RunIntake,
  type JobFileFormat,
  type SubmitJobInput,
  isExecutionTarget,
  type ProjectTargetInput,
  type RunConfig,
  type SpecDocument,
  type SpecSeed,
  type WorkspaceTargetInput,
  type WorkspaceTaskExecution,
  type WorkspaceTaskPlan,
} from "../shared/contracts";
import {
  DEBATE_THREAD_ID,
  forumThreadIdForTask,
  GENERAL_THREAD_ID,
  type ForumPost,
  type ForumVerdict,
} from "../shared/forum";
import {
  type ConformanceMode,
  FORMAL_TASK_ID,
  FORMAL_THREAD_ID,
  type FormalProperty,
  type FormalPropertyState,
  type FormalState,
  formatTraceabilityTable,
} from "../shared/formal";
import type { adeSettingsSchema } from "../shared/settings";
import {
  buildCriticPrompt,
  buildExecutorPrompt,
  buildFormalExecutorSection,
  buildFormalizerFixPrompt,
  buildFormalizerPrompt,
  buildFormalReviewerSection,
  buildProverFixPrompt,
  buildProverPrompt,
  buildPartExecutorPrompt,
  buildPartReviewerPrompt,
  buildProposerInitialPrompt,
  buildProposerRevisionPrompt,
  buildReviewerPrompt,
  buildSynthesizerPrompt,
  capSpecMarkdown,
  MAX_PROMPT_SPEC_CHARS,
  parseCritiqueOutput,
  parseProposalOutput,
  parseReviewOutput,
  resolveTaskParts,
  verdictToDebateBadge,
} from "./debate-parser";
import { mergeUniqueStrings, resolveUserPath, scanDocumentation } from "./docs-reader";
import {
  type AnttConfig,
  anttConfigFromSettings,
  applyConformance,
  applyVerification,
  approvedPropertiesHash,
  conformanceManifestPath,
  ensureFormalProject,
  ensureSpecProject,
  fingerprintWorkspaceTarget,
  FORMAL_LIBRARY_NAME,
  type FormalVerification,
  finalKernelRecheck,
  initialPropertyStates,
  linkPropertiesToTask,
  readConformanceCases,
  resolveFormalRoot,
  runConformance,
  specProjectDirForRun,
  theoremSignature,
  verifyFormalProject,
  type WorkspaceFingerprint,
  writeSpecSource,
} from "./formal";
import {
  buildAgentMcpServers,
  recallMemory,
  resolveMemoryConfig,
  retainMemory,
  type AgentMemoryRole,
  type AdeMcpServers,
  type ResolvedMemoryConfig,
} from "./memory";
import { runProcess } from "./process-runner";
import {
  buildTaskGateContexts,
  deliveryAllowed,
  formatGateSummary,
  gateCycleBound,
  gatesOk,
  removeGateCacheForRun,
  runTaskQualityGates,
  type TaskGateContext,
} from "./gates/quality-gates";
import { ensureProjectMemory } from "./memory-registry";
import type { ProjectMemoryStatusStore } from "./memory-status-store";
import { resolveRoleLaunches, type ResolvedRoleLaunch } from "./provider-selector";
import type { ProjectPrefsStore } from "./project-prefs";
import { inboxDestination, listInboxFiles, moveInboxFileTo, readInboxJobs, writeInboxResult } from "./jobs/inbox";
import {
  buildDigest,
  defaultExec,
  deliverRun,
  deliveryCwds,
  type ExecFn,
  findFileConflicts,
  formatConflicts,
  localDateKey,
} from "./continuous-extras";
import { detectJobFormat, MAX_JOB_FILE_BYTES, parseJobFile } from "./jobs/job-import";
import { type JobTemplateStore } from "./jobs/job-templates";
import {
  mergeProjectTemplateJobConfig,
  projectPrefsGatePolicy,
  projectPrefsToRunConfig,
  resolveDocStrings,
  resolveEffectiveGatePolicy,
} from "./config-resolver";
import { gatePolicyConfig, RunScheduler } from "./scheduler";
import { type AdeRunStore, TERMINAL_RUN_STATUSES } from "./store";
import type { WorkspaceProfileStore } from "./workspace-profiles";

const execFileAsync = promisify(execFile);
const AGENT_TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_TURN_ATTEMPTS = 3;
const TURN_RETRY_DELAY_MS = 2_000;
const PROVIDER_RESOLVE_ATTEMPTS = 4;
const PROVIDER_RESOLVE_DELAY_MS = 15_000;

/** Run `fn`, retrying failures with linear backoff (abort-aware). */
async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts: number; delayMs: number; signal: AbortSignal; onRetry?: (attempt: number, message: string) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (opts.signal.aborted || attempt >= opts.attempts) throw error;
      opts.onRetry?.(attempt, error instanceof Error ? error.message : String(error));
      await sleepWithAbort(opts.delayMs * attempt, opts.signal);
    }
  }
}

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
  if (run.decidedGate?.kind === "plan" && run.tasksPlan.length > 0) return "plan_gate";
  if (run.decidedGate?.kind === "final" && run.executions.length > 0) return "final_gate";
  switch (run.status) {
    case "awaiting_plan_approval":
      return run.tasksPlan.length > 0 ? "plan_gate" : "start";
    case "executing":
      return run.executions.length > 0 || run.tasksPlan.length > 0 ? "execute" : "start";
    case "awaiting_final_approval":
      return run.executions.length > 0 ? "final_gate" : "start";
    default:
      return "start";
  }
}

/**
 * "Green" for unattended final approval: every task completed, every code task's last review
 * APPROVED (when reviews are on), every formal property proved, and every recorded quality
 * gate green (an empty gate list is green, so gate-off runs behave as before).
 */
/** Short, branch-safe suffix of a run id ("ade-mxxna0pw-60gv6" → "60gv6"). */
export function runShortId(runId: string): string {
  const tail = runId.split("-").filter(Boolean).pop() ?? runId;
  return (tail.length >= 4 ? tail : runId.replace(/[^a-zA-Z0-9]/g, "")).slice(-6);
}

export function isRunGreen(run: AdeRun): boolean {
  if (run.executions.length === 0) return false;
  for (const ex of run.executions) {
    if (ex.status !== "completed") return false;
    const planned = run.tasksPlan.find((t) => t.id === ex.taskId);
    const isFormal = planned?.kind === "formal" || ex.taskId === FORMAL_TASK_ID;
    // A code task is green only with an approved review: with reviews off (maxReviewCycles 0)
    // nothing checked the work, so the final gate waits for a person. Formal tasks are checked
    // by their proofs instead.
    if (!isFormal && ex.lastReviewVerdict !== "APPROVED") return false;
  }
  if (run.formal && run.formal.properties.some((p) => p.status !== "proved")) return false;
  if (!gatesOk(run.gates ?? [])) return false;
  return true;
}

type SettingsValues = (typeof adeSettingsSchema)["_output"];

async function readSettingsValues(settings: PluginSettings<typeof adeSettingsSchema>): Promise<SettingsValues | null> {
  const state = await settings.read();
  return state.status === "ready" ? state.values : null;
}

/** Debate state rebuilt from stored messages (resuming at the plan gate after a restart). */
function debateStateFromHistory(run: AdeRun): { latestProposalText: string; latestCriticFeedback: string } {
  const last = (role: DebateMessage["role"]) =>
    [...run.debateMessages].reverse().find((m) => m.role === role && m.status === "completed" && m.fullText.trim());
  return {
    latestProposalText: last("proposer")?.fullText ?? "",
    latestCriticFeedback: last("critic")?.fullText ?? "",
  };
}

interface PendingApproval {
  resolve: (input: {
    decision: "approve" | "revise" | "cancel";
    note?: string;
    selectedTaskIds?: string[];
  }) => void;
  cleanup: () => void;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function validateRunInputs(input: {
  goal: string;
  targets: WorkspaceTargetInput[];
  primaryWorkspaceId?: string | null;
}): {
  goal: string;
  firstExec: WorkspaceTargetInput;
  primaryWorkspaceId?: string;
  debateWorkspaceId: string;
} {
  const trimmedGoal = input.goal.trim();
  if (!trimmedGoal) {
    throw new Error("Run goal must not be empty.");
  }
  if (input.targets.length === 0) {
    throw new Error("At least one target workspace is required.");
  }
  const firstExec = firstExecutionTarget(input.targets);
  if (!firstExec) {
    throw new Error('At least one execution-eligible ("full") target workspace is required.');
  }

  if (input.primaryWorkspaceId !== undefined && input.primaryWorkspaceId !== null) {
    const candidateId = input.primaryWorkspaceId.trim();
    const primaryTarget = candidateId
      ? input.targets.find((t) => t.workspaceId === candidateId)
      : undefined;
    if (!primaryTarget) {
      throw new Error(`primaryWorkspaceId "${input.primaryWorkspaceId}" must be present in targets.`);
    }
    if (!isExecutionTarget(primaryTarget)) {
      throw new Error(`primaryWorkspaceId "${candidateId}" must have targetRole "full".`);
    }
    return {
      goal: trimmedGoal,
      firstExec,
      primaryWorkspaceId: candidateId,
      debateWorkspaceId: candidateId,
    };
  }

  return {
    goal: trimmedGoal,
    firstExec,
    primaryWorkspaceId: undefined,
    debateWorkspaceId: firstExec.workspaceId,
  };
}

function mergeRunConfig(base: RunConfig, overrides?: Partial<RunConfig>): RunConfig {
  if (!overrides) return structuredClone(base);
  const mergedMemory =
    overrides.memory !== undefined
      ? { ...(base.memory ?? {}), ...overrides.memory }
      : base.memory
        ? { ...base.memory }
        : undefined;

  return {
    maxDebateRounds: overrides.maxDebateRounds ?? base.maxDebateRounds,
    maxReviewCycles: overrides.maxReviewCycles ?? base.maxReviewCycles,
    requirePlanApproval: overrides.requirePlanApproval ?? base.requirePlanApproval,
    requireFinalApproval: overrides.requireFinalApproval ?? base.requireFinalApproval,
    approvalTimeoutMinutes: overrides.approvalTimeoutMinutes ?? base.approvalTimeoutMinutes,
    onPlanTimeout: overrides.onPlanTimeout ?? base.onPlanTimeout,
    onFinalTimeout: overrides.onFinalTimeout ?? base.onFinalTimeout,
    autoCreateWorktree: overrides.autoCreateWorktree ?? base.autoCreateWorktree,
    proposerProvider: overrides.proposerProvider ?? base.proposerProvider,
    criticProvider: overrides.criticProvider ?? base.criticProvider,
    synthesizerProvider: overrides.synthesizerProvider ?? base.synthesizerProvider,
    executorProvider: overrides.executorProvider ?? base.executorProvider,
    reviewerProvider: overrides.reviewerProvider ?? base.reviewerProvider,
    ...(overrides.docMaxFiles !== undefined
      ? { docMaxFiles: overrides.docMaxFiles }
      : base.docMaxFiles !== undefined
        ? { docMaxFiles: base.docMaxFiles }
        : {}),
    ...(overrides.docMaxCharsPerFile !== undefined
      ? { docMaxCharsPerFile: overrides.docMaxCharsPerFile }
      : base.docMaxCharsPerFile !== undefined
        ? { docMaxCharsPerFile: base.docMaxCharsPerFile }
        : {}),
    ...(overrides.docTotalMaxChars !== undefined
      ? { docTotalMaxChars: overrides.docTotalMaxChars }
      : base.docTotalMaxChars !== undefined
        ? { docTotalMaxChars: base.docTotalMaxChars }
        : {}),
    ...(overrides.maxConcurrentTasks !== undefined
      ? { maxConcurrentTasks: overrides.maxConcurrentTasks }
      : base.maxConcurrentTasks !== undefined
        ? { maxConcurrentTasks: base.maxConcurrentTasks }
        : {}),
    ...(overrides.scalingMode !== undefined
      ? { scalingMode: overrides.scalingMode }
      : base.scalingMode !== undefined
        ? { scalingMode: base.scalingMode }
        : {}),
    ...(overrides.maxAutoConcurrency !== undefined
      ? { maxAutoConcurrency: overrides.maxAutoConcurrency }
      : base.maxAutoConcurrency !== undefined
        ? { maxAutoConcurrency: base.maxAutoConcurrency }
        : {}),
    ...(overrides.specMode !== undefined
      ? { specMode: overrides.specMode }
      : base.specMode !== undefined
        ? { specMode: base.specMode }
        : {}),
    ...(overrides.agentPermissionMode !== undefined
      ? { agentPermissionMode: overrides.agentPermissionMode }
      : base.agentPermissionMode !== undefined
        ? { agentPermissionMode: base.agentPermissionMode }
        : {}),
    ...(mergedMemory !== undefined ? { memory: mergedMemory } : {}),
    ...(overrides.finalAutoApproveIfGreen !== undefined
      ? { finalAutoApproveIfGreen: overrides.finalAutoApproveIfGreen }
      : base.finalAutoApproveIfGreen !== undefined
        ? { finalAutoApproveIfGreen: base.finalAutoApproveIfGreen }
        : {}),
    ...(overrides.verification !== undefined
      ? { verification: { ...(base.verification ?? {}), ...overrides.verification } }
      : base.verification !== undefined
        ? { verification: { ...base.verification } }
        : {}),
  };
}

async function collectGitDiff(cwd: string): Promise<{ diffStat: string; diffFiles: string[] }> {
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["status", "--short"], {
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

async function extractAssistantText(
  agent: PaseoAgentHandle,
  result: PaseoAgentRunResult,
): Promise<string> {
  if (result.lastMessage && result.lastMessage.trim()) {
    return result.lastMessage.trim();
  }
  try {
    const page = await agent.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const texts: string[] = [];
    for (const entry of page.entries) {
      if (entry.item.type === "assistant_message" && entry.item.text.trim()) {
        texts.push(entry.item.text.trim());
      }
    }
    return texts.join("\n\n").trim();
  } catch {
    return "";
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runTurnWithPermissionWait(
  agent: PaseoAgentHandle,
  prompt: string,
  signal: AbortSignal,
  onPermissionPause: () => void,
  onRetry?: (attempt: number, maxAttempts: number, error: string) => void,
): Promise<{ text: string; result: PaseoAgentRunResult }> {
  for (let attempt = 1; attempt <= MAX_TURN_ATTEMPTS; attempt += 1) {
    if (signal.aborted) {
      throw new Error("Run canceled.");
    }
    try {
      let result = await agent.run(prompt, { timeoutMs: AGENT_TURN_TIMEOUT_MS });
      while (result.status === "permission" && !signal.aborted) {
        onPermissionPause();
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub();
            signal.removeEventListener("abort", done);
            resolve();
          };
          const unsub = agent.subscribe((update) => {
            if (update.kind === "remove") {
              done();
              return;
            }
            if (
              update.agent.pendingPermissions.length === 0 &&
              update.agent.status !== "running"
            ) {
              done();
            }
          });
          const timer = setTimeout(done, 5000);
          signal.addEventListener("abort", done, { once: true });
        });

        if (signal.aborted) break;
        const refreshed = await agent.refresh().catch(() => null);
        if (refreshed && refreshed.agent.status === "idle" && refreshed.agent.pendingPermissions.length === 0) {
          const text = await extractAssistantText(agent, result);
          return { text, result: { ...result, status: "idle" } };
        }
        result = await agent.waitForFinish(AGENT_TURN_TIMEOUT_MS);
      }

      if (signal.aborted) {
        throw new Error("Run canceled.");
      }
      if (result.status === "error") {
        throw new Error(result.error ?? "Agent turn failed.");
      }
      if (result.status === "timeout") {
        throw new Error("Agent turn timed out.");
      }

      const text = await extractAssistantText(agent, result);
      return { text, result };
    } catch (error) {
      if (signal.aborted || attempt >= MAX_TURN_ATTEMPTS) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      onRetry?.(attempt, MAX_TURN_ATTEMPTS, message);
      await sleepWithAbort(TURN_RETRY_DELAY_MS * attempt, signal);
    }
  }
  throw new Error("Agent turn failed.");
}

const TERMINAL_STATUSES = new Set<AdeRun["status"]>(["completed", "failed", "canceled"]);

function summarizeForForum(text: string, max = 280): string {
  const flat = text.replace(/<ade_[a-z_]+>[\s\S]*?<\/ade_[a-z_]+>/gi, "").replace(/\s+/g, " ").trim();
  if (!flat) return text.slice(0, max).trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatHumanReplies(replies: readonly ForumPost[]): string {
  if (replies.length === 0) return "";
  return `### Replies From The Human On The Forum\n${replies.map((r) => `- ${r.body}`).join("\n")}`;
}

function sanitizeBranchSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "run"
  );
}

/** A job as the intake channels hand it to the engine. */
export type JobSubmission = SubmitJobInput & { source: IntakeSource; inboxFile?: string; externalUrl?: string };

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
  private inboxPolling = false;
  private readonly jobTemplates: JobTemplateStore | null;
  private readonly exec: ExecFn;
  private lastWorktreeSweepMs = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollWake: (() => void) | null = null;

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
  }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
    this.settings = deps.settings;
    this.notifications = deps.notifications;
    this.workspaceProfiles = deps.workspaceProfiles ?? null;
    this.projectPrefs = deps.projectPrefs ?? null;
    this.memoryStatusStore = deps.memoryStatus ?? null;
    this.resolveTimeoutMs = deps.resolveTimeoutMs ?? ((minutes) => minutes * 60_000);
    this.jobTemplates = deps.jobTemplates ?? null;
    this.exec = deps.exec ?? defaultExec;
    const meta = this.store.getQueueMeta();
    this.scheduler = new RunScheduler({
      limit: deps.maxActiveRuns ?? 2,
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
    this.ready = true;
    this.publishQueue();

    // Maintenance tick: worktree retention (hourly), daily digest.
    this.intervals.push(
      setInterval(() => {
        void this.maintenanceTick().catch((err) => console.error("[ADE] Maintenance error:", err));
      }, 60_000),
    );
    void this.pollInboxLoop();
  }

  dispose(): void {
    // Stopping the plugin must not cancel work: runs stay in their phase and resume on next start.
    this.disposing = true;
    for (const timer of this.intervals) clearInterval(timer);
    this.intervals.length = 0;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pollWake?.();
    this.pollWake = null;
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
    this.scheduler.setLimit(v.maxActiveRuns ?? 2);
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
    const wasWorking =
      run.status === "reading_docs" || run.status === "debating" || run.status === "executing";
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
        // Restart the plan phase cleanly (debate turns are cheap compared with execution).
        r.currentRound = 0;
        r.consensusReached = false;
        r.tasksPlan = [];
        r.agreedPlanSummary = "";
        r.formal = null;
        r.pendingGate = null;
        delete r.decidedGate;
      }
      if (point === "execute") {
        delete r.decidedGate;
        // An interrupted final-gate revision applies to every task, including ones the first
        // pass completed; otherwise only unfinished tasks run again.
        const revising = r.activeRevision?.kind === "final";
        for (const ex of r.executions) {
          if (revising ? ex.status !== "skipped" : ex.status !== "completed" && ex.status !== "skipped") {
            ex.status = "pending";
            ex.updatedAt = now;
          }
        }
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
    if (run.status === "completed" && !run.delivery) {
      await this.deliver(runId);
      run = this.store.get(runId) ?? run;
    }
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

  /** deliveryMode commit: commit the result locally (Conventional Commits) in the run's ADE worktrees. Never pushes. */
  async deliver(runId: string): Promise<void> {
    const values = await readSettingsValues(this.settings);
    const mode = values?.deliveryMode ?? "commit";
    if (mode !== "commit") return;
    const run = this.store.get(runId);
    if (!run || run.status !== "completed") return;
    // A failed quality gate is committed only when a person approved the final gate
    // (decision "approved"); auto-approvals never count.
    if (!deliveryAllowed(run)) {
      const entries = deliveryCwds(run).map((cwd) => ({
        cwd,
        skipped: "quality gate failed and no person approved the final gate",
      }));
      this.store.mutate(runId, (r) => {
        r.delivery = entries;
      });
      this.store.appendLog(
        runId,
        "warn",
        "Local commit skipped: a quality gate failed and no person approved the final gate.",
      );
      return;
    }
    const entries = await deliverRun(run, mode, this.exec);
    this.store.mutate(runId, (r) => {
      r.delivery = entries;
    });
    const errors = entries.filter((e) => e.error);
    const commits = entries.filter((e) => e.commit && !e.skipped);
    this.store.appendLog(
      runId,
      errors.length > 0 ? "warn" : "info",
      entries.length === 0
        ? "Local commit: no ADE worktree to commit."
        : `Local commit${commits[0]?.message ? ` "${commits[0].message}"` : ""}: ${entries
            .map(
              (e) =>
                `${e.branch ?? e.cwd}: ${e.error ? `error — ${e.error}` : e.skipped ? e.skipped : (e.commit ?? "")}${
                  e.excluded?.length ? ` (left out: ${e.excluded.slice(0, 10).join(", ")}${e.excluded.length > 10 ? ", …" : ""})` : ""
                }`,
            )
            .join("; ")}. Not pushed.`,
    );
    if (errors.length > 0 || commits.length > 0) {
      void this.notifications
        .send({
          title: errors.length > 0 ? "ADE: commit gặp lỗi" : "ADE đã commit kết quả tại máy",
          body: `${run.title}: ${errors.length > 0 ? errors[0]!.error! : commits.map((c) => `${c.branch} ${c.commit}`).join(", ")}`.slice(0, 300),
          key: `ade-delivery-${runId}`,
        })
        .catch(() => {});
    }
  }

  /** Poll inbox folders until the engine stops. */
  private async pollInboxLoop(): Promise<void> {
    while (!this.disposing) {
      const values = await readSettingsValues(this.settings).catch(() => null);
      if (values?.inboxFolderEnabled !== false) {
        await this.pollInboxOnce().catch((err) => console.error("[ADE] Inbox poll error:", err));
      }
      const seconds = values?.inboxPollSeconds ?? 30;
      await new Promise<void>((resolve) => {
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          this.pollWake = null;
          resolve();
        }, seconds * 1000);
        this.pollWake = resolve;
      });
    }
  }

  /** Pick up every ready file in `<project>/.ade/inbox/` of each Paseo project (and extra roots). */
  async pollInboxOnce(): Promise<{ queued: string[]; failed: string[] }> {
    const queued: string[] = [];
    const failed: string[] = [];
    if (this.inboxPolling) return { queued, failed };
    this.inboxPolling = true;
    try {
      const values = await readSettingsValues(this.settings);
      const roots = new Set<string>(values?.inboxProjectRoots.map((r) => resolveUserPath(r)) ?? []);
      for (const pref of this.projectPrefs?.list() ?? []) roots.add(pref.rootPath);
      try {
        const res = await this.paseo.projects.list();
        for (const p of res.projects) roots.add(p.projectRootPath);
      } catch {
        // Paseo unavailable: poll the roots we know.
      }
      const entries = await listInboxFiles(Array.from(roots));
      for (const entry of entries) {
        if (this.disposing) break;
        let queuedRuns: AdeRun[];
        let deduplicated: number;
        // Where the file will live once picked up; recorded on the runs before the move so a
        // fast-failing run still finds it for its result file.
        const dest = inboxDestination(entry.file, "processed");
        try {
          const jobs = await readInboxJobs(entry);
          ({ runs: queuedRuns, deduplicated } = await this.submitJobs(
            jobs.map((job) => ({
              label: `row ${job.row}`,
              ...(job.title ? { title: job.title } : {}),
              goal: job.goal,
              projectPath: job.projectPath,
              ...(job.priority !== undefined ? { priority: job.priority } : {}),
              ...(job.gatePolicy ? { gatePolicy: job.gatePolicy } : {}),
              ...(job.commitType ? { commitType: job.commitType } : {}),
              ...(job.template ? { template: job.template } : {}),
              knowledgePaths: [],
              referenceUrls: job.referenceUrls,
              submittedBy: job.submittedBy ?? "inbox folder",
              dedupeKey: job.dedupeKey,
              ...(job.ref ? { externalUrl: job.ref } : {}),
              source: "inbox_folder" as const,
              inboxFile: dest,
            })),
          ));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failed.push(entry.file);
          await moveInboxFileTo(entry.file, inboxDestination(entry.file, "failed"), `not queued: ${message}`).catch(() => {});
          void this.notifications
            .send({ title: "ADE: file inbox bị từ chối", body: `${entry.file}: ${message}`.slice(0, 200), key: `ade-inbox-${entry.file}` })
            .catch(() => {});
          continue;
        }
        // The job must be on disk before its file leaves the inbox (a crash in between would lose it).
        await this.store.flush();
        queued.push(...queuedRuns.map((r) => r.id));
        try {
          await moveInboxFileTo(
            entry.file,
            dest,
            `queued ${queuedRuns.length} job(s): ${queuedRuns.map((r) => r.id).join(", ")}${deduplicated ? ` (${deduplicated} already queued)` : ""}`,
          );
        } catch (error) {
          // Queued, but the file stayed in the inbox: the next poll dedupes it while the runs are unfinished.
          for (const r of queuedRuns) {
            this.store.appendLog(
              r.id,
              "warn",
              `Queued from ${entry.file} but could not move the file to processed/: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    } finally {
      this.inboxPolling = false;
    }
    return { queued, failed };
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

  /**
   * Accept a job into the queue: resolve its Paseo project, apply the gate policy, and create a
   * queued run. The run's worktree workspace is created when it gets a scheduler slot.
   */
  async submitJob(input: JobSubmission): Promise<{
    run: AdeRun;
    deduplicated: boolean;
  }> {
    const prepared = await this.prepareJob(input);
    if (prepared.existing) return { run: prepared.existing, deduplicated: true };
    return { run: await prepared.create(), deduplicated: false };
  }

  /**
   * Queue several jobs at once (a job file). Every job is validated first; if any is invalid
   * nothing is queued and the error names each failing job.
   */
  async submitJobs(inputs: readonly (JobSubmission & { label?: string })[]): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    if (inputs.length === 0) throw new Error("No jobs to queue.");
    const prepared: Awaited<ReturnType<AdeDebateEngine["prepareJob"]>>[] = [];
    const errors: string[] = [];
    for (const [i, input] of inputs.entries()) {
      try {
        prepared.push(await this.prepareJob(input));
      } catch (error) {
        errors.push(`${input.label ?? `job ${i + 1}`}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.slice(0, 10).join("; ") + (errors.length > 10 ? ` (+${errors.length - 10} more)` : ""));
    }
    const runs: AdeRun[] = [];
    let deduplicated = 0;
    for (const p of prepared) {
      if (p.existing) {
        deduplicated += 1;
        runs.push(p.existing);
      } else {
        runs.push(await p.create());
      }
    }
    return { runs, deduplicated };
  }

  /**
   * ade.jobs.import: queue every job of a JSON / CSV / Markdown job list, given as a file path on
   * this host or as content. Rows without their own `project` go to `projectId` / `projectPath`, or
   * to the project that contains the file.
   */
  async importJobs(input: {
    path?: string;
    content?: string;
    format?: JobFileFormat;
    projectId?: string;
    projectPath?: string;
    submittedBy?: string;
  }): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    let content = input.content ?? "";
    let filePath: string | undefined;
    if (input.path?.trim()) {
      filePath = path.resolve(resolveUserPath(input.path.trim()));
      const st = await stat(filePath).catch(() => null);
      if (!st?.isFile()) throw new Error(`Job file not found: ${filePath}`);
      if (st.size > MAX_JOB_FILE_BYTES) throw new Error(`Job file is larger than ${MAX_JOB_FILE_BYTES} bytes.`);
      content = await readFile(filePath, "utf8");
    }
    const format = input.format ?? detectJobFormat(filePath, content);
    const parsed = parseJobFile(content, format);
    if (parsed.errors.length > 0) {
      throw new Error(`Not imported (${format}): ${parsed.errors.slice(0, 10).join("; ")}`);
    }
    const base = input.projectPath?.trim() || (filePath ? path.dirname(filePath) : undefined);
    if (!input.projectId && !base && parsed.jobs.some((j) => !j.project)) {
      throw new Error("Choose a project for the imported jobs (projectId or projectPath).");
    }
    const project = input.projectId ? await this.resolveProject({ projectId: input.projectId }) : null;
    const baseDir = project?.rootPath ?? (base ? resolveUserPath(base) : undefined);
    const sourceKey = filePath ?? project?.rootPath ?? baseDir ?? "content";
    return this.submitJobs(
      parsed.jobs.map((job) => {
        const projectPath = job.project ? path.resolve(baseDir ?? process.cwd(), resolveUserPath(job.project)) : undefined;
        return {
          label: `row ${job.row}`,
          ...(job.title ? { title: job.title } : {}),
          goal: job.goal,
          ...(projectPath ? { projectPath } : project ? { projectId: project.projectId } : { projectPath: baseDir! }),
          ...(job.priority !== undefined ? { priority: job.priority } : {}),
          ...(job.gatePolicy ? { gatePolicy: job.gatePolicy } : {}),
          ...(job.commitType ? { commitType: job.commitType } : {}),
          ...(job.template ? { template: job.template } : {}),
          knowledgePaths: [],
          referenceUrls: job.referenceUrls,
          submittedBy: job.submittedBy ?? input.submittedBy ?? (filePath ? path.basename(filePath) : "file import"),
          ...(job.id ? { dedupeKey: `job:${sourceKey}:${job.id}`, externalUrl: job.id } : {}),
          source: "file_import" as const,
        };
      }),
    );
  }

  /** Validate a job and resolve everything it needs; `create()` then queues it. */
  private async prepareJob(input: JobSubmission): Promise<
    { existing: AdeRun; create?: undefined } | { existing?: undefined; create: () => Promise<AdeRun> }
  > {
    const goal = input.goal.trim();
    if (!goal) throw new Error("Job goal must not be empty.");
    if (input.dedupeKey) {
      const existing = this.store
        .listUnfinished()
        .find((r) => r.intake?.dedupeKey === input.dedupeKey);
      if (existing) return { existing };
    }

    const project = await this.resolveProject({
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    });

    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;
    const template = input.template ? (this.jobTemplates?.resolve(input.template, project.projectId) ?? null) : null;
    if (input.template && !template) {
      throw new Error(`Job template "${input.template}" not found for project ${project.projectName}.`);
    }
    // Project prefs resolve by projectId first, then by rootPath (same fallback
    // as resolveProjectMemoryContext) so jobs against path-only projects still
    // inherit saved config.
    const saved =
      this.projectPrefs?.get(project.projectId) ??
      this.projectPrefs?.findByRootPath(project.rootPath) ??
      null;
    // Five-layer resolution (proofs/src/Gate.antt jobConfigProj / pickPolicy / cap-rank):
    // requested policy = job ?? template ?? project ?? intake default; every non-UI
    // source is clamped to intakeMaxGatePolicy.
    const gate = resolveEffectiveGatePolicy({
      source: input.source,
      job: input.gatePolicy ?? null,
      template: template?.gatePolicy ?? null,
      project: projectPrefsGatePolicy(saved) ?? null,
      globalDefault: s?.intakeDefaultGatePolicy ?? null,
      cap: s?.intakeMaxGatePolicy ?? null,
    });
    const requestedPolicy = gate.requested;
    const gatePolicy = gate.effective;
    const projectConfig = projectPrefsToRunConfig(saved);
    const commitType = input.commitType ?? template?.commitType;

    return {
      create: async () => {
        const intake: RunIntake = {
          source: input.source,
          ...(input.submittedBy ? { submittedBy: input.submittedBy } : {}),
          priority: input.priority ?? template?.priority ?? RUN_PRIORITY_DEFAULT,
          gatePolicy,
          ...(template ? { templateId: template.id, templateName: template.name } : {}),
          ...(input.externalUrl ? { externalUrl: input.externalUrl } : {}),
          ...(commitType ? { commitType } : {}),
          queuedAt: new Date().toISOString(),
          ...(input.inboxFile ? { inboxFile: input.inboxFile } : {}),
          ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
        };
        const fullGoal = template?.instructions.trim()
          ? `${goal}\n\n## Standing instructions (template "${template.name}")\n${template.instructions.trim()}`
          : goal;
        const run = await this.startRun({
          ...(input.title ? { title: input.title } : {}),
          goal: fullGoal,
          targets: [],
          projectTargets: [{ ...project, targetRole: "full" }],
          primaryProjectId: project.projectId,
          knowledgePaths: resolveDocStrings({
            project: saved?.knowledgePaths ?? [],
            template: template?.knowledgePaths ?? [],
            job: input.knowledgePaths,
          }),
          referenceUrls: resolveDocStrings({
            project: saved?.referenceUrls ?? [],
            template: template?.referenceUrls ?? [],
            job: input.referenceUrls,
          }),
          // Only the project layer is remembered on the project; template/job
          // doc strings are per-run and must not leak into saved prefs.
          persistDocStrings: {
            knowledgePaths: saved?.knowledgePaths,
            referenceUrls: saved?.referenceUrls,
          },
          ...(input.specSeed ? { specSeed: input.specSeed } : {}),
          // The gate policy owns the gate fields: project, template or job overrides
          // cannot turn a "manual" job into one without gates (or add timeouts that
          // auto-approve). Non-gate fields resolve job > template > project > global.
          configOverrides: {
            ...mergeProjectTemplateJobConfig({
              job: input.configOverrides,
              template: template?.configOverrides,
              project: projectConfig,
            }),
            ...gatePolicyConfig(gatePolicy),
          },
          intake,
          deferWorkspaces: true,
        });
        if (gatePolicy !== requestedPolicy) {
          this.store.appendLog(
            run.id,
            "warn",
            `Gate policy lowered from ${requestedPolicy} to ${gatePolicy}: jobs from ${input.source.replace(/_/g, " ")} are limited by the "most automatic gate policy for agent/file jobs" setting.`,
          );
        }
        return run;
      },
    };
  }

  /** Find the Paseo project by id, or the one whose root contains the given path (deepest root wins). */
  private async resolveProject(input: { projectId?: string; projectPath?: string }): Promise<ProjectTargetInput> {
    if (!input.projectId && !input.projectPath) {
      throw new Error("A job needs projectId or projectPath.");
    }
    const res = await this.paseo.projects.list();
    const projects = res.projects;
    let match: (typeof projects)[number] | undefined;
    if (input.projectId) {
      match = projects.find((p) => p.projectId === input.projectId);
    } else if (input.projectPath) {
      const target = path.resolve(resolveUserPath(input.projectPath));
      match = projects
        .filter((p) => {
          const root = path.resolve(p.projectRootPath);
          return target === root || target.startsWith(`${root}${path.sep}`);
        })
        .sort((a, b) => b.projectRootPath.length - a.projectRootPath.length)[0];
    }
    if (!match) {
      throw new Error(
        input.projectId
          ? `Paseo project ${input.projectId} not found.`
          : `No Paseo project contains ${input.projectPath}. Add the project in Paseo first.`,
      );
    }
    return {
      projectId: match.projectId,
      projectName: match.projectCustomName || match.projectDisplayName,
      rootPath: match.projectRootPath,
      isGit: match.projectKind === "git",
    };
  }

  async startRun(input: {
    title?: string;
    goal: string;
    targets: WorkspaceTargetInput[];
    projectTargets?: ProjectTargetInput[];
    knowledgePaths: string[];
    referenceUrls: string[];
    primaryWorkspaceId?: string;
    primaryProjectId?: string;
    sourceRunId?: string;
    specSeed?: SpecSeed;
    configOverrides?: Partial<RunConfig>;
    intake?: RunIntake;
    /**
     * Doc strings remembered on the primary project's prefs. Defaults to the
     * run's merged per-run lists (UI "remember for this project" behavior);
     * job submissions pass only the project layer so template/job one-off
     * paths never leak into saved project config. `undefined` fields are not persisted.
     */
    persistDocStrings?: { knowledgePaths?: string[]; referenceUrls?: string[] };
    /** Queue jobs: create the project worktree workspaces only when the run gets a slot. */
    deferWorkspaces?: boolean;
  }): Promise<AdeRun> {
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
        const materialized = await this.materializeProjectTargets(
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
      maxReviewCycles: s?.defaultMaxReviewCycles ?? 2,
      requirePlanApproval: s?.requirePlanApproval ?? true,
      requireFinalApproval: s?.requireFinalApproval ?? true,
      approvalTimeoutMinutes: s?.approvalTimeoutMinutes ?? 5,
      onPlanTimeout: s?.onPlanTimeout ?? "auto_approve",
      onFinalTimeout: s?.onFinalTimeout ?? "auto_approve",
      autoCreateWorktree: s?.autoCreateWorktree ?? true,
      proposerProvider: s?.proposerProvider ?? "auto",
      criticProvider: s?.criticProvider ?? "auto",
      synthesizerProvider: s?.synthesizerProvider ?? "auto",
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
        conformanceMode: s?.conformanceMode ?? "property_tests",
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

  /** Create one Paseo workspace per execution project (worktree on git, else directory). */
  private async materializeProjectTargets(
    runId: string,
    derivedTitle: string,
    projectTargets: ProjectTargetInput[],
    primaryProjectId: string,
  ): Promise<{ targets: WorkspaceTargetInput[]; primaryWorkspaceId?: string; logs: AdeRun["logs"] }> {
    const logs: AdeRun["logs"] = [];
    const createdTargets: WorkspaceTargetInput[] = [];
    let mappedPrimaryWsId: string | undefined;
    const log = (level: "info" | "warn", message: string) =>
      logs.push({ id: makeId("log"), timestamp: new Date().toISOString(), level, message });

    for (const pt of projectTargets) {
      if (!isExecutionTarget(pt)) {
        createdTargets.push({
          workspaceId: `proj:${pt.projectId}`,
          cwd: pt.rootPath,
          name: pt.projectName,
          projectName: pt.projectName,
          isGit: pt.isGit,
          targetRole: "docs_only",
        });
        continue;
      }

      const wsTitle = `[ADE] ${derivedTitle.slice(0, 42)}`;
      const branchName = `ade/${runShortId(runId)}-${sanitizeBranchSlug(pt.projectName)}`;
      let ws: PaseoWorkspaceHandle | null = null;
      if (pt.isGit) {
        try {
          ws = await this.paseo.workspaces.create({
            title: wsTitle,
            source: {
              kind: "worktree",
              projectId: pt.projectId,
              cwd: pt.rootPath,
              action: "branch-off",
              branchName,
            },
          });
          log("info", `Created new worktree workspace "${ws.name ?? ws.id}" (branch: ${branchName}) for project "${pt.projectName}".`);
        } catch (err) {
          log(
            "warn",
            `Worktree workspace creation failed for "${pt.projectName}" (${err instanceof Error ? err.message : String(err)}); falling back to directory workspace.`,
          );
        }
      }
      if (!ws) {
        ws = await this.paseo.workspaces.create({
          title: wsTitle,
          source: {
            kind: "directory",
            path: pt.rootPath,
            projectId: pt.projectId,
          },
        });
        log("info", `Created new workspace "${ws.name ?? ws.id}" for project "${pt.projectName}".`);
      }

      createdTargets.push({
        workspaceId: ws.id,
        cwd: ws.directory ?? pt.rootPath,
        name: ws.name ?? `${pt.projectName} (${runShortId(runId)})`,
        projectName: pt.projectName,
        isGit: pt.isGit,
        targetRole: "full",
      });
      if (pt.projectId === primaryProjectId) {
        mappedPrimaryWsId = ws.id;
      }
    }
    return { targets: createdTargets, ...(mappedPrimaryWsId ? { primaryWorkspaceId: mappedPrimaryWsId } : {}), logs };
  }

  /** Queue jobs: replace placeholder project targets with real workspaces once the run has a slot. */
  private async materializeDeferredTargets(runId: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run?.deferredProjects) return;
    const { projectTargets, primaryProjectId } = run.deferredProjects;
    const materialized = await this.materializeProjectTargets(runId, run.title, projectTargets, primaryProjectId);
    const validated = validateRunInputs({
      goal: run.goal,
      targets: materialized.targets,
      ...(materialized.primaryWorkspaceId ? { primaryWorkspaceId: materialized.primaryWorkspaceId } : {}),
    });
    this.store.mutate(runId, (r) => {
      r.targets = materialized.targets;
      r.createdWorkspaceIds = materialized.targets
        .filter((t) => isExecutionTarget(t) && !t.workspaceId.startsWith("proj:"))
        .map((t) => t.workspaceId);
      if (validated.primaryWorkspaceId) r.primaryWorkspaceId = validated.primaryWorkspaceId;
      else delete r.primaryWorkspaceId;
      r.debateWorkspaceId = validated.debateWorkspaceId;
      delete r.deferredProjects;
      r.logs.push(...materialized.logs);
    });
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

  /** Run an agent turn mirrored as a forum post (running → completed/failed). */
  private async forumTurn<T>(
    runId: string,
    post: Omit<Parameters<AdeRunStore["addForumPost"]>[1], "status" | "summary" | "body"> & { summary: string },
    turn: () => Promise<{ text: string; value: T }>,
    finalize: (value: T, text: string) => { summary: string; verdict?: ForumVerdict; body?: string },
  ): Promise<T> {
    const created = this.store.addForumPost(runId, { ...post, status: "running", body: "" });
    try {
      const { text, value } = await turn();
      if (created) {
        const fin = finalize(value, text);
        this.store.updateForumPost(runId, created.id, {
          status: "completed",
          summary: fin.summary,
          body: fin.body ?? text,
          ...(fin.verdict ? { verdict: fin.verdict } : {}),
        });
      }
      return value;
    } catch (error) {
      if (created) {
        const msg = error instanceof Error ? error.message : String(error);
        this.store.updateForumPost(runId, created.id, {
          status: "failed",
          verdict: "ERROR",
          summary: msg.slice(0, 280),
        });
      }
      throw error;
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
        // Clear queueOrder when canceled
        if (r.intake?.queueOrder) {
          r.intake = { ...r.intake, queueOrder: undefined };
        }
      }
    });
  }

  async cleanupWorktrees(
    runId: string,
    force = false,
    options: { includeCreatedWorkspaces?: boolean } = {},
  ): Promise<{ archivedWorkspaceIds: string[]; errors: string[] }> {
    const run = this.store.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    const archivedWorkspaceIds: string[] = [];
    const errors: string[] = [];

    const uniqueWorktreeIds = Array.from(
      new Set(
        run.executions
          .filter((ex) => ex.isWorktree && ex.executionWorkspaceId)
          .map((ex) => ex.executionWorkspaceId!)
          .concat(options.includeCreatedWorkspaces ? (run.createdWorkspaceIds ?? []) : []),
      ),
    );

    for (const workspaceId of uniqueWorktreeIds) {
      try {
        const ws = this.paseo.workspaces.ref(workspaceId);
        // Archive ADE-owned agents in this worktree first when force=true
        if (force) {
          const agents = await this.paseo.agents.list({
            filter: { workspaceId, includeArchived: false },
            page: { limit: 50 },
          });
          for (const entry of agents.entries) {
            if (entry.agent.labels["ade/run"] === runId) {
              await this.paseo.agents.ref(entry.agent.id).archive().catch(() => {});
            }
          }
        }
        const res = await ws.archive();
        if (res.archivedAt) {
          archivedWorkspaceIds.push(workspaceId);
        } else {
          errors.push(res.error ?? `Workspace ${workspaceId} could not be archived.`);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    this.store.appendLog(
      runId,
      errors.length > 0 ? "warn" : "info",
      `Worktree cleanup archived ${archivedWorkspaceIds.length} workspace(s)${errors.length > 0 ? ` with ${errors.length} error(s)` : ""}.`,
    );

    return { archivedWorkspaceIds, errors };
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
      const run = this.store.get(runId);
      const snap = this.scheduler.snapshot();
      if (snap.activeRunIds.length >= snap.limit) {
        this.store.appendLog(
          runId,
          "info",
          `Gate decision "${result.decision}" recorded; waiting for a free slot (${snap.activeRunIds.length}/${snap.limit} runs working).`,
        );
      }
      await this.scheduler.acquire(
        runId,
        {
          kind: "resume",
          priority: run?.intake?.priority ?? RUN_PRIORITY_DEFAULT,
          queuedAt: run?.intake?.queuedAt ?? run?.createdAt ?? new Date().toISOString(),
        },
        signal,
      );
    }
    this.store.mutate(runId, (r) => {
      delete r.decidedGate;
    });
    return result;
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
          if (r.pendingGate) {
            r.gateHistory.push({
              ...r.pendingGate,
              resolvedAt: new Date().toISOString(),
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
      await this.materializeDeferredTargets(runId);

      const initialRun = this.store.get(runId);
      if (!initialRun) return;

      const settingsState = await this.settings.read();
      const s = settingsState.status === "ready" ? settingsState.values : null;
      const effectiveSpecMode = initialRun.config.specMode ?? s?.specMode ?? "embedded";
      // Resolve memory integration (hindsight + graphify)
      const memoryCfg = resolveMemoryConfig(s, initialRun.config.memory);

      if (resumeFrom === "start") {
        await this.prepareRunContext(runId, initialRun, s, memoryCfg, effectiveSpecMode, signal);
      }

      // Resolve providers & models
      const permissionMode =
        initialRun.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
      // Providers can still be starting right after a daemon restart: retry with backoff.
      const launches = await withRetry(
        () =>
          resolveRoleLaunches(
            this.paseo,
            {
              proposer: initialRun.config.proposerProvider,
              critic: initialRun.config.criticProvider,
              synthesizer: initialRun.config.synthesizerProvider,
              executor: initialRun.config.executorProvider,
              reviewer: initialRun.config.reviewerProvider,
            },
            {
              permissionMode,
              onFallback: (role, requested) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Configured provider model "${requested}" for role ${role} is not available on this daemon; falling back to automatic selection.`,
                ),
            },
          ),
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

      // 2. Debate Loop (supports human revision loop at Gate 1!)
      if (resumeFrom === "start" || resumeFrom === "plan_gate") {
        let skipDebate = resumeFrom === "plan_gate";
        let humanFeedbackNote: string | undefined;
        const debateState: {
          proposerAgent?: PaseoAgentHandle;
          criticAgent?: PaseoAgentHandle;
          latestProposalText: string;
          latestCriticFeedback: string;
        } = skipDebate
          ? debateStateFromHistory(initialRun)
          : { latestProposalText: "", latestCriticFeedback: "" };

        for (;;) {
          let resumeGate: ApprovalGate | null = null;
          if (skipDebate) {
            resumeGate = this.store.get(runId)?.pendingGate ?? null;
            skipDebate = false;
          } else {
            await this.runDebateLoop(
              runId,
              launches,
              memoryCfg,
              debateState,
              humanFeedbackNote,
              signal,
              effectiveSpecMode,
            );
            this.store.mutate(runId, (r) => {
              delete r.activeRevision;
            });
          }
          if (signal.aborted) throw new Error("Run canceled.");

          const currentRun = this.store.get(runId);
          if (!currentRun) return;

          if (!currentRun.config.requirePlanApproval) {
            this.recordFormalApproval(runId, "no plan gate configured — locked automatically");
            break;
          }

          const planBaseSummary =
            currentRun.agreedPlanSummary || `Plan with ${currentRun.tasksPlan.length} task(s) ready.`;
          const planWithSpec =
            effectiveSpecMode !== "off" && currentRun.spec?.markdown.trim()
              ? `${planBaseSummary}\n\n## Specification: ${currentRun.spec.title}\n${capSpecMarkdown(currentRun.spec.markdown, MAX_PROMPT_SPEC_CHARS)}`
              : planBaseSummary;
          const formalGateSection = this.formalPlanGateSection(currentRun);
          const planGateSummary = formalGateSection ? `${planWithSpec}\n\n${formalGateSection}` : planWithSpec;

          const gateDecision = await this.waitForGate(
            runId,
            "plan",
            resumeGate?.summary ?? planGateSummary,
            signal,
            resumeGate,
          );

          if (gateDecision.decision === "cancel") {
            this.store.mutate(runId, (r) => {
              r.status = "canceled";
              // Clear queueOrder when canceled at gate
              if (r.intake?.queueOrder) {
                r.intake = { ...r.intake, queueOrder: undefined };
              }
            });
            return;
          }

          if (gateDecision.decision === "revise") {
            humanFeedbackNote = gateDecision.note || "Please revise the plan based on user review.";
            const note = humanFeedbackNote;
            this.store.mutate(runId, (r) => {
              r.activeRevision = { kind: "plan", note };
            });
            this.store.appendLog(runId, "info", `User requested plan revision: ${humanFeedbackNote}`);
            continue;
          }

          // Approved! Filter selected tasks if specified
          if (gateDecision.selectedTaskIds && gateDecision.selectedTaskIds.length > 0) {
            const selected = new Set(gateDecision.selectedTaskIds);
            this.store.mutate(runId, (r) => {
              r.tasksPlan = r.tasksPlan.filter((t) => selected.has(t.id));
            });
          }
          this.recordFormalApproval(
            runId,
            gateDecision.note?.startsWith("Auto-approved") ? "auto-approved at plan gate timeout" : "approved at plan gate",
          );
          break;
        }
      }

      // 3. Execution + Review Loop across workspaces
      let finalRevisionNote: string | undefined =
        resumeFrom === "execute" && initialRun.activeRevision?.kind === "final"
          ? initialRun.activeRevision.note
          : undefined;
      let skipExecution = resumeFrom === "final_gate";
      let resumeExecution = resumeFrom === "execute";

      for (;;) {
        let resumeGate: ApprovalGate | null = null;
        let formalSummary = "";
        if (skipExecution) {
          resumeGate = this.store.get(runId)?.pendingGate ?? null;
          skipExecution = false;
        } else {
          await this.runWorkspaceExecutions(runId, launches, memoryCfg, finalRevisionNote, signal, {
            resume: resumeExecution,
          });
          resumeExecution = false;
          this.store.mutate(runId, (r) => {
            delete r.activeRevision;
          });
          if (signal.aborted) throw new Error("Run canceled.");
          formalSummary = await this.runFinalFormalCheck(runId, signal);
          if (signal.aborted) throw new Error("Run canceled.");
        }

        const postExecRun = this.store.get(runId);
        if (!postExecRun) return;

        const failedCount = postExecRun.executions.filter((e) => e.status === "failed").length;
        const completedCount = postExecRun.executions.filter((e) => e.status === "completed").length;

        if (!postExecRun.config.requireFinalApproval) {
          // Nobody approves the result, so only a run whose every task completed AND whose
          // quality gates are green counts as completed (and gets committed). A partial result
          // or a failed gate is a failure: it counts for the circuit breaker and its finished
          // tasks stay in their worktrees for the user to inspect.
          const total = postExecRun.executions.length;
          const gatesGreen = gatesOk(postExecRun.gates ?? []);
          const allDone = total > 0 && completedCount === total && gatesGreen;
          this.store.mutate(runId, (r) => {
            r.status = allDone ? "completed" : "failed";
            if (!allDone) {
              r.error = !gatesGreen
                ? "A quality gate failed; without a final approval gate a failed gate is not accepted or committed."
                : total === 0
                  ? "No task was executed."
                  : `${total - completedCount} of ${total} task(s) did not complete (${failedCount} failed); without a final approval gate a partial result is not accepted or committed.`;
            }
          });
          if (postExecRun.executions.some((e) => e.status === "completed")) {
            await this.maybeRetainMemory(runId, memoryCfg);
          }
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
        const gateSummary = formatGateSummary(postExecRun.gates ?? []);
        const finalSummary =
          resumeGate?.summary ??
          `${completedCount}/${postExecRun.executions.length} tác vụ hoàn thành${failedCount > 0 ? `, ${failedCount} thất bại` : ""}. Xem lại diff trước khi chốt.${formalSummary ? `\n\n${formalSummary}` : ""}${gateSummary ? `\n\n${gateSummary}` : ""}${conflictSection ? `\n\n${conflictSection}` : ""}`;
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
              note: "Auto-approved: every task completed with an approved review (gate policy).",
            });
            r.status = "completed";
          });
          this.store.appendLog(runId, "info", "Final gate auto-approved: all tasks green. Run completed.");
          void this.notifications
            .send({
              title: "ADE: công việc hoàn thành",
              body: `${postExecRun.title}: ${completedCount} tác vụ đã hoàn thành và được đánh giá duyệt.`,
              key: `ade-done-${runId}`,
            })
            .catch(() => {});
          await this.maybeRetainMemory(runId, memoryCfg);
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
          finalRevisionNote = finalGate.note || "Please address the user's final review notes.";
          const note = finalRevisionNote;
          this.store.mutate(runId, (r) => {
            r.activeRevision = { kind: "final", note };
          });
          this.store.appendLog(runId, "info", `User requested execution revision: ${finalRevisionNote}`);
          continue;
        }

        this.store.mutate(runId, (r) => {
          r.status = "completed";
        });
        this.store.appendLog(runId, "info", "Run approved and completed.");
        await this.maybeRetainMemory(runId, memoryCfg);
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
    }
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
            ...(primaryTarget?.cwd ? { rootPath: primaryTarget.cwd } : {}),
            rootDirs: initialRun.targets.map((t) => t.cwd),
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
          )
          .catch(() => {});
      }
    }

    // Recall relevant long-term memories into the debate context
    if (memoryCfg.enabled && memoryCfg.hindsightEnabled) {
      const recallQuery = [
        initialRun.goal,
        ...initialRun.targets.map((t) => `${t.projectName}/${t.name}`),
      ].join("\n");
      const memorySection = await recallMemory(memoryCfg, recallQuery, {
        signal,
        projectId: this.memoryProjectId(initialRun),
      });
      if (memorySection) {
        this.store.mutate(runId, (r) => {
          r.docsContextSummary = `${r.docsContextSummary}\n\n${memorySection}`.trim();
        });
        this.store.appendLog(runId, "info", "Recalled hindsight memories into debate context.");
      } else {
        this.store.appendLog(
          runId,
          "warn",
          "Hindsight recall unavailable or returned nothing; continuing without memory context.",
        );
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

  /** Retain the run outcome into hindsight long-term memory (best-effort). */
  private async maybeRetainMemory(runId: string, memory: ResolvedMemoryConfig): Promise<void> {
    if (!memory.enabled || !memory.hindsightEnabled) return;
    const run = this.store.get(runId);
    if (!run) return;

    const effectiveSpecMode = run.config.specMode ?? "embedded";
    const specBlock =
      effectiveSpecMode !== "off" && run.spec?.markdown.trim()
        ? `Spec: ${run.spec.title} (v${run.spec.version}, ${run.spec.status})\n${capSpecMarkdown(run.spec.markdown, 2000)}`
        : "";

    const content = [
      `ADE run "${run.title}" (${run.id}) completed.`,
      `Status: ${run.status}. Consensus: ${run.consensusReached}.`,
      `Goal: ${run.goal}`,
      `Agreed plan: ${run.agreedPlanSummary || "(none)"}`,
      ...(specBlock ? [specBlock] : []),
      "Tasks:",
      ...run.tasksPlan.map((t) => `- ${t.title} (${t.id}) -> ${t.targetCwd}`),
      "Executions:",
      ...run.executions.map(
        (e) =>
          `- [${e.status}] ${e.title}: review=${e.lastReviewVerdict ?? "n/a"}${e.diffStat ? ` | diff: ${e.diffStat.split("\n")[0]}` : ""}`,
      ),
    ]
      .join("\n")
      .slice(0, 8000);

    const ok = await retainMemory(memory, {
      content,
      context: "ade_run",
      projectId: this.memoryProjectId(run),
      tags: ["ade", `run:${run.id}`, ...run.targets.map((t) => `ws:${t.workspaceId}`)],
      metadata: {
        runId: run.id,
        status: run.status,
        taskCount: run.tasksPlan.length,
        targets: run.targets.map((t) => t.cwd),
        ...(effectiveSpecMode !== "off" && run.spec ? { specTitle: run.spec.title, specVersion: run.spec.version } : {}),
      },
    });

    this.store.appendLog(
      runId,
      ok ? "info" : "warn",
      ok
        ? "Retained run summary to hindsight memory."
        : "Hindsight retain failed or unavailable; memory not stored.",
    );
  }

  // -------------------------------------------------------------------------
  // Formal verification (AnTT model proofs)
  // -------------------------------------------------------------------------

  /** Host-level AnTT settings resolved for one run (binaries, cache, allowed axioms). */
  private async anttConfigFor(runId: string, formal?: Pick<FormalState, "allowedAxioms" | "nativeExtensions"> | null): Promise<{
    cfg: AnttConfig;
    formalDir: string;
    finalKernelRecheck: boolean;
    conformanceTimeoutMs: number;
    skillPath: string;
  }> {
    const state = await this.settings.read();
    const s = state.status === "ready" ? state.values : null;
    return {
      cfg: anttConfigFromSettings(s, runId, formal),
      formalDir: s?.formalDir ?? "formal",
      finalKernelRecheck: s?.finalKernelRecheck ?? true,
      conformanceTimeoutMs: (s?.conformanceTimeoutSeconds ?? 300) * 1000,
      skillPath: s?.anttSkillPath ?? "",
    };
  }

  /** Notice + forum post when the spec gate cannot run; keeps the natural-language properties. */
  private async specGateSkip(runId: string, notice: string): Promise<null> {
    this.store.appendLog(runId, "warn", `AnTT spec gate skipped: ${notice}`);
    this.store.mutate(runId, (r) => {
      r.specGate = { attempts: r.specGate?.attempts ?? 0, status: "skipped", notice };
    });
    this.ensureFormalThread(runId);
    this.store.addForumPost(runId, {
      threadId: FORMAL_THREAD_ID,
      authorRole: "system",
      agentId: null,
      kind: "status",
      summary: `AnTT spec gate skipped: ${notice}`,
      body: notice,
    });
    return null;
  }

  /** SPEC_FAILED path shared by every spec-gate failure: notice, post, state, cache cleanup. */
  private async specGateFail(runId: string, body: string): Promise<null> {
    this.store.appendLog(runId, "warn", `AnTT spec gate failed: ${body}`);
    this.store.mutate(runId, (r) => {
      if (r.specGate) {
        r.specGate.status = "failed";
        r.specGate.notice = body.slice(0, 500);
        delete r.specGate.specSource;
        delete r.specGate.specHash;
      }
    });
    this.ensureFormalThread(runId);
    this.postVerification(runId, { verdict: "SPEC_FAILED", summary: "Spec gate failed", body });
    await rm(specProjectDirForRun(runId), { recursive: true, force: true }).catch(() => {});
    return null;
  }

  /**
   * AnTT spec gate (settings.formalSpecGate): after consensus, a read-only formalizer agent
   * (plan mode, cwd = primary workspace) writes `Spec.antt` — one holed theorem per approved
   * property — into a per-run spec project via `ade_spec_write`. ADE verifies it with holes
   * allowed, pins `requiredModule`/`signature`, and fingerprints every full target before and
   * after each turn: any workspace change fails the gate (nothing is restored). Failure or no
   * plan mode skips with a notice and keeps the natural-language properties.
   */
  private async runFormalSpecGate(input: {
    runId: string;
    properties: FormalProperty[];
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>;
    memory: ResolvedMemoryConfig;
    signal: AbortSignal;
  }): Promise<FormalProperty[] | null> {
    const { runId, signal } = input;
    const run = this.store.get(runId);
    if (!run) return null;

    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;
    if (s?.formalSpecGate !== true) {
      // Disabled since a previous pass: drop stale gate state and spec-project leftovers.
      this.store.mutate(runId, (r) => {
        if (r.specGate) delete r.specGate;
      });
      await rm(specProjectDirForRun(runId), { recursive: true, force: true }).catch(() => {});
      return null;
    }

    const primary =
      run.targets.find((t) => t.workspaceId === run.primaryWorkspaceId && isExecutionTarget(t)) ??
      firstExecutionTarget(run.targets);
    if (!primary) return this.specGateSkip(runId, "no full target workspace for the primary project.");

    if (input.launches.proposer.modeId !== "plan") {
      return this.specGateSkip(
        runId,
        `provider ${input.launches.proposer.providerModel} has no plan mode; the formalizer must be read-only.`,
      );
    }

    const { cfg, formalDir } = await this.anttConfigFor(runId);
    const specRoot = specProjectDirForRun(runId);
    const specCfg: AnttConfig = { ...cfg, cacheDir: path.join(specRoot, "cache") };
    const libraryName = FORMAL_LIBRARY_NAME;
    const requiredModule = `${libraryName}.Spec`;

    // Fresh spec project on every pass (revision / resume regenerate it).
    await rm(specRoot, { recursive: true, force: true }).catch(() => {});
    await ensureSpecProject(specRoot, libraryName, specCfg);

    // Every property is pinned to module Spec while the gate runs. The debate's draft
    // signature is a hint for the formalizer, not a lock: the gate records whatever the
    // accepted Spec.antt declares (the human approves it at the plan gate).
    const gatedStates = initialPropertyStates(
      input.properties.map((p) => ({ ...p, requiredModule, signature: undefined })),
      libraryName,
    );
    // The prompt still shows the debate's draft signature as a hint; only verification
    // ignores it (whatever the accepted Spec.antt declares becomes the locked signature).
    const promptStates = initialPropertyStates(
      input.properties.map((p) => ({ ...p, requiredModule })),
      libraryName,
    );

    const fingerprintTargets = async (): Promise<Map<string, WorkspaceFingerprint>> => {
      const out = new Map<string, WorkspaceFingerprint>();
      for (const t of run.targets.filter(isExecutionTarget)) {
        out.set(t.workspaceId, await fingerprintWorkspaceTarget(t.cwd, formalDir));
      }
      return out;
    };
    const baseline = await fingerprintTargets();
    if ([...baseline.values()].some((f) => !f.ok)) {
      return this.specGateFail(runId, "could not fingerprint the workspace targets before the first turn");
    }
    const detectWorkspaceChanges = async (): Promise<{ changed: string[]; failed: boolean }> => {
      const now = await fingerprintTargets();
      const changed: string[] = [];
      let failed = false;
      for (const [key, fp] of now) {
        if (!fp.ok) failed = true;
        if (JSON.stringify(baseline.get(key)) !== JSON.stringify(fp)) {
          const target = run.targets.find((t) => t.workspaceId === key);
          changed.push(target ? `${target.name} (${target.cwd})` : key);
        }
      }
      return { changed, failed };
    };

    const specExtras = this.memoryAgentExtras(runId, "proposer", input.memory, {
      "ade/role": "formalizer",
      "ade/formal": "true",
    });
    const formalizerWs = this.paseo.workspaces.ref(primary.workspaceId);
    const formalizer = await formalizerWs.agents.create({
      config: {
        provider: input.launches.proposer.providerModel,
        ...(input.launches.proposer.modeId ? { modeId: input.launches.proposer.modeId } : {}),
        ...(specExtras.mcpServers ? { mcpServers: specExtras.mcpServers } : {}),
      },
      title: `[ADE Spec] Formalizer — ${run.title.slice(0, 30)}`,
      labels: specExtras.labels,
    });
    this.store.mutate(runId, (r) => {
      r.specGate = { status: "running", agentId: formalizer.id, attempts: 0 };
    });
    this.ensureFormalThread(runId);
    this.store.appendLog(
      runId,
      "info",
      `AnTT spec gate: formalizer ${formalizer.id} (${input.launches.proposer.providerModel}) drafting Spec.antt for ${input.properties.length} propert${input.properties.length === 1 ? "y" : "ies"}.`,
    );

    const maxAttempts = run.config.verification?.maxProofAttempts ?? 3;
    let issues: string[] = [];
    let lastPostId: string | undefined;

    // The formalizer is archived however the gate ends (ready, failed, aborted, thrown).
    try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) throw new Error("Run canceled.");
      this.store.mutate(runId, (r) => {
        if (r.specGate) r.specGate.attempts = attempt;
      });

      const prompt =
        attempt === 1
          ? buildFormalizerPrompt({
              goal: run.goal,
              agreedPlanSummary: run.agreedPlanSummary,
              spec: run.spec ? { title: run.spec.title, markdown: run.spec.markdown } : null,
              properties: promptStates,
              libraryName,
              maxAttempts,
            })
          : buildFormalizerFixPrompt({ attempt, maxAttempts, issues });

      const postId = makeId("post");
      let turnError: string | null = null;
      try {
        await this.forumTurn(
          runId,
          {
            id: postId,
            threadId: FORMAL_THREAD_ID,
            ...(lastPostId ? { parentId: lastPostId } : {}),
            authorRole: "formalizer",
            agentId: formalizer.id,
            provider: input.launches.proposer.providerModel,
            kind: "status",
            summary:
              attempt === 1
                ? "Formalizing approved properties into AnTT statements…"
                : `Spec gate fix (attempt ${attempt}/${maxAttempts})…`,
          },
          async () => {
            const { text } = await runTurnWithPermissionWait(
              formalizer,
              prompt,
              signal,
              () => this.store.appendLog(runId, "warn", "Formalizer paused awaiting permission in Paseo."),
              (a, m, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Formalizer turn failed (attempt ${a}/${m}): ${err}. Retrying...`,
                ),
            );
            return { text, value: { text } };
          },
          ({ text }) => ({
            summary:
              attempt === 1
                ? "Spec.antt drafted"
                : `Spec.antt revised (attempt ${attempt}/${maxAttempts})`,
            body: text.slice(0, 8000),
          }),
        );
      } catch (error) {
        if (signal.aborted) throw error;
        // A failed formalizer turn counts as a refused attempt, like a failed proof gate —
        // but the fingerprint below still runs: a crashed turn may have touched files.
        turnError = error instanceof Error ? error.message : String(error);
      }
      lastPostId = postId;

      // A "read-only" agent that touched a full target — or a fingerprint that failed —
      // fails the gate; nothing is restored.
      const { changed, failed: fingerprintFailed } = await detectWorkspaceChanges();
      if (changed.length > 0 || fingerprintFailed) {
        const msg = fingerprintFailed && changed.length === 0
          ? "The workspace fingerprint failed (a git command errored, timed out or was truncated), so the spec gate cannot prove the formalizer stayed read-only. Spec gate failed; nothing was restored."
          : `The formalizer modified files outside the spec project (targets: ${changed.join(", ")}). Spec gate failed; nothing was restored — review the diff.`;
        return this.specGateFail(runId, msg);
      }

      if (turnError !== null) {
        issues = [turnError];
        this.store.appendLog(runId, "warn", `AnTT spec gate attempt ${attempt}/${maxAttempts} failed: ${turnError}`);
        continue;
      }

      const result = await verifyFormalProject({
        cfg: specCfg,
        root: specRoot,
        libraryName,
        properties: gatedStates,
        allowHoles: true,
        signal,
      });
      if (result.ok) {
        // Lock signatures from the accepted spec (`antt type`, source signature as fallback
        // for holed declarations) and pin every property to module Spec. A declaration whose
        // signature cannot be read is a refusal, not an unpinned pass.
        const finalProperties: FormalProperty[] = [];
        const sigIssues: string[] = [];
        for (const p of input.properties) {
          const qualifiedName = `${requiredModule}.${p.theorem}`;
          const signature = await theoremSignature({
            cfg: specCfg,
            root: specRoot,
            libraryName,
            qualifiedName,
            signal,
          });
          if (!signature) {
            sigIssues.push(`${p.id}: could not read the AnTT signature of \`${qualifiedName}\` from Spec.antt — is the declaration well-formed?`);
          }
          finalProperties.push({
            ...p,
            requiredModule,
            ...(signature ? { signature } : {}),
          });
        }
        if (sigIssues.length > 0) {
          issues = sigIssues;
          this.store.appendLog(
            runId,
            "warn",
            `AnTT spec gate attempt ${attempt}/${maxAttempts} refused: ${sigIssues[0]}`,
          );
          continue;
        }
        const specSource = await readFile(path.join(specRoot, "src", "Spec.antt"), "utf8").catch(() => "");
        const specHash = createHash("sha256").update(specSource).digest("hex");
        this.store.mutate(runId, (r) => {
          r.specGate = {
            status: "ready",
            agentId: formalizer.id,
            attempts: attempt,
            specHash,
            specSource: specSource.slice(0, 200000),
          };
        });
        this.postVerification(runId, {
          verdict: "SPEC_READY",
          summary: `AnTT statements ready: ${finalProperties.length} propert${finalProperties.length === 1 ? "y" : "ies"} in \`${requiredModule}\` (attempt ${attempt}).`,
          body: specSource.slice(0, 12000),
        });
        this.store.appendLog(
          runId,
          "info",
          `AnTT spec gate ready: ${finalProperties.length} statements in ${requiredModule} (specHash ${specHash.slice(0, 12)}…).`,
        );
        return finalProperties;
      }

      issues = result.issues;
      this.store.appendLog(
        runId,
        "warn",
        `AnTT spec gate attempt ${attempt}/${maxAttempts} refused: ${issues[0] ?? "verification failed"}`,
      );
    }

    const msg = `The formalizer could not produce an acceptable Spec.antt after ${maxAttempts} attempt(s). Keeping the natural-language properties; proofs proceed without pinned signatures.`;
    const body = issues.slice(0, 20).map((i) => `- ${i}`).join("\n") || msg;
    return this.specGateFail(runId, body);
    } finally {
      try {
        await formalizer.archive();
      } catch {
        // Archiving is best-effort; the agent may already be gone.
      }
    }
  }

  /**
   * After plan approval: copy the accepted Spec.antt into the formal project and declare
   * `pub mod Spec` in Lib.antt so the prover fills the holes in place.
   */
  private async installSpecSource(runId: string, formalRoot: string): Promise<void> {
    const run = this.store.get(runId);
    if (run?.specGate?.status !== "ready") return;
    const specPath = path.join(specProjectDirForRun(runId), "src", "Spec.antt");
    const content = await readFile(specPath, "utf8").catch(() => null);
    if (content === null) {
      this.store.appendLog(runId, "warn", "Spec gate marked ready but Spec.antt is missing; proving without it.");
      return;
    }
    // The cached file must still be exactly what the gate approved — ade_spec_write only
    // accepts writes while the gate runs, but verify anyway before installing.
    if (run.specGate.specHash) {
      const actual = createHash("sha256").update(content).digest("hex");
      if (actual !== run.specGate.specHash) {
        this.store.appendLog(
          runId,
          "warn",
          "Spec.antt in the spec cache no longer matches the approved hash; refusing to install it.",
        );
        return;
      }
    }
    const target = path.join(formalRoot, "src", "Spec.antt");
    const existing = await readFile(target, "utf8").catch(() => null);
    if (existing !== null) {
      // Already installed (or the prover has since filled its holes on a resumed run) —
      // never overwrite prover work with the holed copy.
      this.store.appendLog(runId, "info", "src/Spec.antt already exists in the formal project; leaving it untouched.");
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      this.store.appendLog(runId, "info", `Installed spec-gate statements: src/Spec.antt in ${formalRoot}.`);
    }
    const libPath = path.join(formalRoot, "src", "Lib.antt");
    const lib = await readFile(libPath, "utf8").catch(() => null);
    if (lib === null) {
      await writeFile(libPath, "-- Formal model managed by ADE.\n\npub mod Spec\n", "utf8");
    } else if (!/^\s*pub\s+mod\s+Spec\b/m.test(lib)) {
      await writeFile(libPath, `${lib.trimEnd()}\n\npub mod Spec\n`, "utf8");
    }
  }

  /**
   * Turn the debated `formalProperties` into run state: a formal state rooted in the primary
   * workspace, an ADE-owned `formal-model` task, and dependencies from linked code tasks.
   */
  private async planFormal(
    runId: string,
    tasks: WorkspaceTaskPlan[],
    properties: FormalProperty[],
  ): Promise<{ tasks: WorkspaceTaskPlan[]; state: FormalState } | null> {
    const run = this.store.get(runId);
    if (!run) return null;
    if (properties.length === 0) {
      this.store.appendLog(runId, "warn", "Formal verification is on but the agreed plan has no formal properties; skipping proofs.");
      return null;
    }
    const primary =
      run.targets.find((t) => t.workspaceId === run.primaryWorkspaceId && isExecutionTarget(t)) ??
      firstExecutionTarget(run.targets);
    if (!primary) return null;
    const { cfg, formalDir } = await this.anttConfigFor(runId);
    const root = resolveFormalRoot(primary.cwd, formalDir);
    const conformanceMode: ConformanceMode = run.config.verification?.conformanceMode ?? "property_tests";
    const state: FormalState = {
      root,
      libraryName: FORMAL_LIBRARY_NAME,
      conformanceMode,
      allowedAxioms: cfg.allowedAxioms,
      nativeExtensions: cfg.nativeExtensions,
      properties: initialPropertyStates(properties, FORMAL_LIBRARY_NAME),
      proofAttempts: 0,
      checks: [],
    };
    const formalTask: WorkspaceTaskPlan = {
      id: FORMAL_TASK_ID,
      title: "Formal model & proofs (AnTT)",
      description: [
        `Write a small AnTT model of the design in ${root} and prove the approved properties:`,
        ...properties.map((p) => `- ${p.id} \`${p.theorem}\`: ${p.statement}`),
      ].join("\n"),
      targetCwd: primary.cwd,
      targetWorkspaceId: primary.workspaceId,
      useWorktree: false,
      acceptanceCriteria: properties.map((p) => `${p.id}: \`${p.theorem}\` accepted by ADE's proof gate (no holes, no unapproved axioms).`),
      dependsOn: [],
      kind: "formal",
      requirementIds: Array.from(new Set(properties.flatMap((p) => p.requirementIds))),
    };
    const codeTasks = tasks
      .filter((t) => t.id !== FORMAL_TASK_ID)
      .map((t) =>
        linkPropertiesToTask(t, properties).length > 0 && !t.dependsOn.includes(FORMAL_TASK_ID)
          ? { ...t, dependsOn: [...t.dependsOn, FORMAL_TASK_ID] }
          : t,
      );
    this.store.appendLog(
      runId,
      "info",
      `Formal verification planned: ${properties.length} propert${properties.length === 1 ? "y" : "ies"} in ${root}.`,
    );
    return { tasks: [formalTask, ...codeTasks], state };
  }

  /** Markdown for the plan gate: what will be proved, about what, and what it will NOT say. */
  private formalPlanGateSection(run: AdeRun): string {
    if (!run.formal || run.formal.properties.length === 0) return "";
    const specSource = run.specGate?.specSource?.trim();
    const specStatements =
      run.specGate?.status === "ready" && specSource
        ? [
            "",
            "## AnTT statements (spec gate)",
            "The formalizer's `Spec.antt` — approving locks these signatures and module placement:",
            "```antt",
            specSource.slice(0, 20000) + (specSource.length > 20000 ? "\n-- … truncated; the installed file is complete" : ""),
            "```",
          ]
        : run.specGate && run.specGate.status !== "ready"
          ? [
              "",
              "## AnTT spec gate",
              `The spec gate did not produce statements (${run.specGate.status}${run.specGate.notice ? `: ${run.specGate.notice}` : ""}). Properties will be proven from their natural-language statements without pinned AnTT signatures.`,
            ]
          : [];
    return [
      "## Formal Properties To Prove (AnTT model)",
      "Approving locks these statements. Proofs are about a model of the design, not the code itself.",
      ...run.formal.properties.map(
        (p) =>
          `- **${p.id}** \`${p.qualifiedName}\`${p.requirementIds.length > 0 ? ` (${p.requirementIds.join(", ")})` : ""}: ${p.statement}${p.signature ? `\n  Signature: \`${p.signature}\`` : ""}`,
      ),
      `Conformance target: ${run.formal.conformanceMode}.`,
      ...specStatements,
    ].join("\n");
  }

  /** Lock the approved property list (or drop formal verification if its task was deselected). */
  private recordFormalApproval(runId: string, note: string): void {
    this.store.mutate(runId, (r) => {
      if (!r.formal) return;
      if (!r.tasksPlan.some((t) => t.id === FORMAL_TASK_ID)) {
        r.formal = null;
        r.tasksPlan = r.tasksPlan.map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== FORMAL_TASK_ID) }));
        r.logs.push({
          id: makeId("log"),
          timestamp: new Date().toISOString(),
          level: "warn",
          message: "Formal model task was not selected; formal verification is off for this run.",
        });
        return;
      }
      r.formal.approvedHash = approvedPropertiesHash(r.formal.properties);
      r.formal.approvedAt = new Date().toISOString();
      r.logs.push({
        id: makeId("log"),
        timestamp: r.formal.approvedAt,
        level: "info",
        message: `Locked ${r.formal.properties.length} formal propert${r.formal.properties.length === 1 ? "y" : "ies"} (${note}).`,
      });
    });
  }

  private ensureFormalThread(runId: string): void {
    this.store.ensureForumThread(runId, {
      id: FORMAL_THREAD_ID,
      kind: "formal",
      taskId: FORMAL_TASK_ID,
      title: "Formal model & proofs",
    });
  }

  private postVerification(
    runId: string,
    input: { parentId?: string; verdict: ForumVerdict; summary: string; body: string; threadId?: string },
  ): string | undefined {
    const post = this.store.addForumPost(runId, {
      threadId: input.threadId ?? FORMAL_THREAD_ID,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      authorRole: "verifier",
      agentId: null,
      kind: "verification",
      verdict: input.verdict,
      summary: input.summary,
      body: input.body,
    });
    return post?.id;
  }

  private recordFormalCheck(
    runId: string,
    kind: "proof" | "recheck" | "final",
    result: FormalVerification,
    freshCache = false,
  ): void {
    this.store.mutate(runId, (r) => {
      if (!r.formal) return;
      r.formal = applyVerification(r.formal, result);
      // Lock the whole model when the proof gate accepts it; later checks compare against it.
      if (kind === "proof" && result.ok && result.modelHash) {
        r.formal.modelHash = result.modelHash;
        r.formal.modelLockedAt = new Date().toISOString();
      }
      r.formal.checks.push({
        at: new Date().toISOString(),
        kind,
        ok: result.ok,
        outcome: result.outcome,
        ...(result.verdict ? { verdict: result.verdict } : {}),
        durationMs: result.durationMs,
        holes: result.holes,
        axioms: result.axioms,
        issues: result.issues.map((i) => i.slice(0, 2000)).slice(0, 20),
        freshCache,
      });
      if (r.formal.checks.length > 30) r.formal.checks = r.formal.checks.slice(-30);
    });
  }

  private formatVerificationBody(result: FormalVerification): string {
    const rows = result.properties.map((p) => `- ${p.propertyId} \`${p.qualifiedName}\`: **${p.status}**${p.error ? ` — ${p.error}` : ""}`);
    return [
      `Verdict: ${result.verdict ?? result.outcome} · ${Math.round(result.durationMs / 100) / 10}s · holes: ${result.holes} · axioms: ${result.axioms.join(", ") || "none"}`,
      ...rows,
      ...(result.issues.length > 0 ? ["", "Issues:", ...result.issues.map((i) => `- ${i}`)] : []),
    ].join("\n");
  }

  /** The formal task: prover agent ⇄ server proof gate, up to maxProofAttempts. */
  private async executeFormalTask(input: {
    runId: string;
    task: WorkspaceTaskPlan;
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>;
    memory: ResolvedMemoryConfig;
    completedOutputs: Map<string, string>;
    revisionNote?: string;
    /** Set when the task re-runs after a restart interrupted it. */
    resumeNote?: string;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, task, launches, memory, completedOutputs, revisionNote, signal } = input;
    const run = this.store.get(runId);
    if (!run) return;
    const updateTask = (updater: (ex: WorkspaceTaskExecution) => void) => {
      this.store.mutate(runId, (r) => {
        const ex = r.executions.find((e) => e.taskId === task.id);
        if (ex) {
          updater(ex);
          ex.updatedAt = new Date().toISOString();
        }
      });
    };
    this.ensureFormalThread(runId);
    this.store.updateForumThread(runId, FORMAL_THREAD_ID, { status: "open" });

    try {
      const formal = run.formal;
      if (!formal) throw new Error("Formal verification state is missing for this run.");
      const { cfg } = await this.anttConfigFor(runId, formal);
      const maxAttempts = run.config.verification?.maxProofAttempts ?? 3;
      // Plan gate approved: install the spec-gate Spec.antt so the prover fills its holes.
      await this.installSpecSource(runId, formal.root);

      const probe = await runProcess(cfg.binary, ["--version"], { cwd: resolveUserPath(task.targetCwd), timeoutMs: 30_000, signal });
      if (probe.outcome === "unavailable") {
        throw new Error(`AnTT checker not available (${probe.stderr.trim()}). Set "AnTT binary path" in ADE settings.`);
      }
      const scaffold = await ensureFormalProject(formal.root, formal.libraryName, cfg);
      if (scaffold.created) this.store.appendLog(runId, "info", `Created AnTT project at ${formal.root}.`);

      updateTask((ex) => {
        ex.targetCwd = task.targetCwd;
        ex.executionCwd = formal.root;
        ex.sourceWorkspaceId = task.targetWorkspaceId;
        ex.executionWorkspaceId = task.targetWorkspaceId;
        ex.isWorktree = false;
        ex.status = "executing";
        ex.executorProvider = launches.executor.providerModel;
        ex.partsTotal = maxAttempts;
        ex.partsCompleted = 0;
      });

      // On a revision whose model already passed, only re-verify (tamper check).
      if (revisionNote && formal.properties.every((p) => p.status === "proved")) {
        const recheck = await verifyFormalProject({
          cfg,
          root: formal.root,
          libraryName: formal.libraryName,
          properties: formal.properties,
          lockedModelHash: formal.modelHash,
          signal,
        });
        this.recordFormalCheck(runId, "recheck", recheck);
        this.postVerification(runId, {
          verdict: recheck.ok ? "PROVED" : "PROOF_FAILED",
          summary: recheck.ok ? "Revision: model re-verified unchanged." : `Revision: model re-check failed (${recheck.issues.length} issue(s)).`,
          body: this.formatVerificationBody(recheck),
        });
        if (recheck.ok) {
          completedOutputs.set(task.id, this.formalDependencyOutput(runId));
          updateTask((ex) => {
            ex.status = "completed";
            ex.lastReviewVerdict = "APPROVED";
          });
          this.store.updateForumThread(runId, FORMAL_THREAD_ID, { status: "resolved" });
          return;
        }
      }

      const workspace = task.targetWorkspaceId
        ? this.paseo.workspaces.ref(task.targetWorkspaceId)
        : await this.paseo.workspaces.open(task.targetCwd);
      const existing = run.executions.find((e) => e.taskId === task.id);
      let prover: PaseoAgentHandle;
      if (existing?.executorAgentId) {
        prover = this.paseo.agents.ref(existing.executorAgentId);
      } else {
        const extras = this.memoryAgentExtras(runId, "executor", memory, {
          "ade/role": "prover",
          "ade/task": task.id,
          "ade/formal": "true",
        });
        prover = await workspace.agents.create({
          config: {
            provider: launches.executor.providerModel,
            ...(launches.executor.modeId ? { modeId: launches.executor.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Prover] ${run.title.slice(0, 34)}`,
          labels: extras.labels,
        });
      }
      updateTask((ex) => {
        ex.executorAgentId = prover.id;
      });

      const activeSpec =
        (run.config.specMode ?? "embedded") !== "off" && run.spec?.markdown.trim()
          ? { title: run.spec.title, markdown: run.spec.markdown }
          : null;

      let issues: string[] = revisionNote ? [`Human reviewer requested: ${revisionNote}`] : [];
      let lastPostId: string | undefined;
      let proved = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (signal.aborted) throw new Error("Run canceled.");
        const current = this.store.get(runId)?.formal ?? formal;
        const humanReplies = this.store.takeUnconsumedHumanPosts(runId, FORMAL_THREAD_ID).map((p) => p.body);
        const prompt =
          attempt === 1 && !existing?.executorAgentId
            ? [
                buildProverPrompt({
                  goal: run.goal,
                  agreedPlanSummary: run.agreedPlanSummary,
                  spec: activeSpec,
                  properties: current.properties,
                  formalRoot: current.root,
                  libraryName: current.libraryName,
                  allowedAxioms: current.allowedAxioms,
                  nativeExtensions: current.nativeExtensions,
                  conformanceMode: current.conformanceMode,
                  maxAttempts,
                }),
                ...(issues.length > 0 ? [`## Also Address\n${issues.map((i) => `- ${i}`).join("\n")}`] : []),
                ...(humanReplies.length > 0 ? [formatHumanReplies(humanReplies.map((body) => ({ body }) as ForumPost))] : []),
              ].join("\n\n")
            : buildProverFixPrompt({ attempt, maxAttempts, issues, humanReplies });

        updateTask((ex) => {
          ex.status = attempt === 1 ? "executing" : "fixing";
          ex.currentPartId = `attempt-${attempt}`;
        });
        const proofPostId = makeId("post");
        const output = await this.forumTurn(
          runId,
          {
            id: proofPostId,
            threadId: FORMAL_THREAD_ID,
            ...(lastPostId ? { parentId: lastPostId } : {}),
            authorRole: "prover",
            agentId: prover.id,
            provider: launches.executor.providerModel,
            kind: "proof",
            partId: `attempt-${attempt}`,
            summary: `Attempt ${attempt}/${maxAttempts}: writing model & proofs…`,
          },
          async () => {
            const { text } = await runTurnWithPermissionWait(
              prover,
              prompt,
              signal,
              () => this.store.appendLog(runId, "warn", "Prover paused awaiting permission in Paseo."),
              (a, max, err) => this.store.appendLog(runId, "warn", `Prover turn failed (attempt ${a}/${max}): ${err}. Retrying...`),
            );
            const out = text || "Prover finished without text output.";
            return { text: out, value: out };
          },
          (out) => ({ summary: `Attempt ${attempt}/${maxAttempts}: ${summarizeForForum(out, 220)}` }),
        );
        updateTask((ex) => {
          ex.lastExecutorOutput = output;
          ex.partsCompleted = attempt;
          ex.status = "reviewing";
        });

        const stateNow = this.store.get(runId)?.formal ?? current;
        this.store.mutate(runId, (r) => {
          if (r.formal) r.formal.proofAttempts += 1;
        });
        const result = await verifyFormalProject({
          cfg,
          root: stateNow.root,
          libraryName: stateNow.libraryName,
          properties: stateNow.properties,
          signal,
        });
        this.recordFormalCheck(runId, "proof", result);
        lastPostId = this.postVerification(runId, {
          parentId: proofPostId,
          verdict: result.ok ? "PROVED" : "PROOF_FAILED",
          summary: result.ok
            ? `Proof gate: all ${result.properties.length} theorem(s) accepted (${result.verdict ?? "accepted"}).`
            : `Proof gate refused attempt ${attempt}: ${result.issues.length} issue(s).`,
          body: this.formatVerificationBody(result),
        });
        this.store.appendLog(
          runId,
          result.ok ? "info" : "warn",
          `Proof gate attempt ${attempt}/${maxAttempts}: ${result.ok ? "accepted" : `refused (${result.outcome})`}.`,
        );
        if (result.outcome === "unavailable") {
          throw new Error(result.issues.join(" ") || "AnTT checker unavailable.");
        }
        if (result.ok) {
          proved = true;
          break;
        }
        issues = result.issues;
        updateTask((ex) => {
          ex.lastReviewVerdict = "CHANGES_REQUESTED";
          ex.openIssues = issues.length;
        });
      }

      if (!proved) {
        throw new Error(`Proof gate still refused the model after ${maxAttempts} attempt(s).`);
      }
      completedOutputs.set(task.id, this.formalDependencyOutput(runId));
      updateTask((ex) => {
        ex.status = "completed";
        ex.lastReviewVerdict = "APPROVED";
        ex.openIssues = 0;
        ex.currentPartId = undefined;
      });
      this.store.updateForumThread(runId, FORMAL_THREAD_ID, { status: "resolved" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      updateTask((ex) => {
        ex.status = "failed";
        ex.error = msg;
      });
      this.store.mutate(runId, (r) => {
        if (!r.formal) return;
        for (const p of r.formal.properties) {
          if (p.status === "pending") p.status = "failed";
          if (!p.lastError) p.lastError = msg.slice(0, 500);
        }
      });
      this.store.updateForumThread(runId, FORMAL_THREAD_ID, { status: "blocked" });
      this.store.addForumPost(runId, {
        threadId: FORMAL_THREAD_ID,
        authorRole: "system",
        agentId: null,
        kind: "status",
        verdict: "ERROR",
        summary: `Formal task failed: ${msg.slice(0, 240)}`,
        body: msg,
      });
      this.store.appendLog(runId, "error", `Formal task failed: ${msg}`);
    }
  }

  /** What dependents see of the formal task: the proved theorems and their locked statements. */
  private formalDependencyOutput(runId: string): string {
    const formal = this.store.get(runId)?.formal;
    if (!formal) return "";
    return [
      `Formal model proved at ${formal.root} (library ${formal.libraryName}).`,
      ...formal.properties.map(
        (p) => `- ${p.id} \`${p.qualifiedName}\` [${p.status}]${p.lockedType ? `: ${p.lockedType.replace(/\s+/g, " ").slice(0, 300)}` : ""}`,
      ),
    ].join("\n");
  }

  /** Proved properties a code task must conform to (empty when formal verification is off/failed). */
  private linkedProvedProperties(runId: string, task: WorkspaceTaskPlan): FormalPropertyState[] {
    const formal = this.store.get(runId)?.formal;
    if (!formal) return [];
    return linkPropertiesToTask(task, formal.properties).filter((p) => p.status === "proved");
  }

  /** Server-side conformance for one code task; records levels and returns issues. */
  private async checkTaskConformance(input: {
    runId: string;
    task: WorkspaceTaskPlan;
    executionCwd: string;
    properties: readonly FormalPropertyState[];
    reviewerConformance?: Record<string, "ok" | "mismatch">;
    reviewerApproved: boolean;
    threadId: string;
    parentId?: string;
    signal: AbortSignal;
  }): Promise<string[]> {
    const formal = this.store.get(input.runId)?.formal;
    if (!formal || input.properties.length === 0) return [];
    const ids = input.properties.map((p) => p.id);
    const reviewed: Record<string, { level: "reviewed" | "none"; evidence: string[] }> = {};
    const issues: string[] = [];
    for (const id of ids) {
      const v = input.reviewerConformance?.[id];
      if (input.reviewerApproved && v === "ok") {
        reviewed[id] = { level: "reviewed", evidence: [`reviewer: ${input.task.id} conforms`] };
      } else {
        reviewed[id] = { level: "none", evidence: [] };
        if (v === "mismatch") issues.push(`${id}: reviewer found the code does not match the model.`);
        else if (input.reviewerApproved) issues.push(`${id}: reviewer gave no conformance verdict.`);
      }
    }
    this.store.mutate(input.runId, (r) => {
      if (r.formal) r.formal = applyConformance(r.formal, reviewed);
    });

    const { cfg, formalDir, conformanceTimeoutMs } = await this.anttConfigFor(input.runId, formal);
    const manifestFile = conformanceManifestPath(input.executionCwd, formalDir, input.task.id);
    const result = await runConformance({
      mode: formal.conformanceMode,
      manifestFile,
      cwd: input.executionCwd,
      formalRoot: formal.root,
      cfg,
      propertyIds: ids,
      timeoutMs: conformanceTimeoutMs,
      signal: input.signal,
    });
    this.store.mutate(input.runId, (r) => {
      if (r.formal) r.formal = applyConformance(r.formal, result.perProperty);
    });
    issues.push(...result.issues);
    const levels = (this.store.get(input.runId)?.formal?.properties ?? [])
      .filter((p) => ids.includes(p.id))
      .map((p) => `${p.id}: ${p.conformance}`);
    const target = formal.conformanceMode === "review" ? "reviewed" : formal.conformanceMode === "property_tests" ? "property_tested" : "differential_tested";
    const reached = (this.store.get(input.runId)?.formal?.properties ?? [])
      .filter((p) => ids.includes(p.id))
      .every((p) => p.conformance === target || (target === "property_tested" && p.conformance === "differential_tested"));
    this.postVerification(input.runId, {
      threadId: input.threadId,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      verdict: reached && issues.length === 0 ? "APPROVED" : "CHANGES_REQUESTED",
      summary: `Conformance (${formal.conformanceMode}): ${levels.join(", ")}`,
      body: [`Target: ${target}`, ...levels.map((l) => `- ${l}`), ...(issues.length > 0 ? ["", "Issues:", ...issues.map((i) => `- ${i}`)] : [])].join("\n"),
    });
    return reached ? issues.filter((i) => !/reviewer gave no conformance verdict/.test(i)) : issues;
  }

  /** Final-gate formal check: fresh cache, proved-kernel recheck, standalone prints, tamper check. */
  private async runFinalFormalCheck(runId: string, signal: AbortSignal): Promise<string> {
    const run = this.store.get(runId);
    const formal = run?.formal;
    if (!run || !formal || formal.properties.length === 0) return "";
    this.ensureFormalThread(runId);
    const { cfg, finalKernelRecheck: useCore } = await this.anttConfigFor(runId, formal);
    const approvedNow = approvedPropertiesHash(formal.properties);
    const approvalIssue =
      formal.approvedHash && approvedNow !== formal.approvedHash
        ? "The formal property list differs from what was approved at the plan gate."
        : "";
    let summary: string;
    try {
      const result = await finalKernelRecheck({
        cfg,
        root: formal.root,
        libraryName: formal.libraryName,
        properties: formal.properties,
        useCoreKernel: useCore,
        lockedModelHash: formal.modelHash,
        signal,
      });
      this.recordFormalCheck(runId, "final", result.verification, true);
      this.store.mutate(runId, (r) => {
        if (!r.formal) return;
        for (const p of r.formal.properties) {
          const k = result.perProperty[p.id];
          if (!k) continue;
          p.kernelRecheck = k.kernel;
          if (k.standalonePrint) p.standalonePrint = k.standalonePrint;
          if (k.kernelOutput) p.kernelOutput = k.kernelOutput;
          if (k.error && k.kernel === "failed") p.lastError = k.error.slice(0, 1000);
        }
      });
      const after = this.store.get(runId)?.formal;
      const table = after ? formatTraceabilityTable(after) : "";
      const ok = result.ok && !approvalIssue;
      this.postVerification(runId, {
        verdict: ok ? "PROVED" : "PROOF_FAILED",
        summary: ok
          ? `Kiểm tra cuối: chứng minh được kiểm lại từ cache trống${useCore ? " và bởi kernel đã chứng minh (antt-core)" : ""}.`
          : "Kiểm tra cuối phát hiện vấn đề trong các chứng minh hình thức.",
        body: [table, "", this.formatVerificationBody(result.verification), approvalIssue].filter(Boolean).join("\n"),
      });
      summary = [
        "## Kiểm chứng hình thức",
        ok
          ? "Chứng minh đã được kiểm lại từ cache trống" + (useCore ? " và bởi kernel đã chứng minh." : ".")
          : `⚠ Kiểm tra hình thức cuối thất bại${approvalIssue ? `: ${approvalIssue}` : ""}.`,
        table,
        "Chứng minh nói về mô hình. Độ khớp mã cho biết mã bám vào mô hình chặt đến đâu; hãy đọc mệnh đề in ra của từng định lý trong chi tiết lượt chạy trước khi duyệt.",
      ].join("\n\n"); // blank lines: a markdown table must not touch the paragraphs around it
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.store.appendLog(runId, "error", `Final formal check failed: ${msg}`);
      summary = `## Kiểm chứng hình thức\n\n⚠ Không chạy được kiểm tra hình thức cuối: ${msg}`;
    }
    return summary;
  }

  private async runDebateLoop(
    runId: string,
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>,
    memory: ResolvedMemoryConfig,
    state: {
      proposerAgent?: PaseoAgentHandle;
      criticAgent?: PaseoAgentHandle;
      latestProposalText: string;
      latestCriticFeedback: string;
    },
    humanFeedbackNote: string | undefined,
    signal: AbortSignal,
    specModeOverride?: "embedded" | "off",
  ): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return;

    const effectiveSpecMode = specModeOverride ?? run.config.specMode ?? "embedded";
    const formalOn = run.config.verification?.mode === "antt";
    const initialSpecSeed =
      effectiveSpecMode !== "off" && run.spec?.markdown.trim()
        ? { title: run.spec.title, markdown: run.spec.markdown }
        : null;

    this.store.mutate(runId, (r) => {
      r.status = "debating";
      r.consensusReached = false;
    });
    this.ensureBaseThreads(runId);
    let lastDebatePostId: string | undefined;

    const debateWorkspaceId =
      run.debateWorkspaceId ??
      run.primaryWorkspaceId ??
      firstExecutionTarget(run.targets)?.workspaceId ??
      run.targets[0]!.workspaceId;
    const debateWs = this.paseo.workspaces.ref(debateWorkspaceId);
    const runSlug = run.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 14);
    const startRound = run.currentRound + 1;
    const targetEndRound =
      humanFeedbackNote !== undefined
        ? Math.max(startRound, run.currentRound + 1)
        : run.config.maxDebateRounds;

    let consensus = false;
    let latestProposal = parseProposalOutput(
      state.latestProposalText,
      run.targets,
      run.config.autoCreateWorktree,
      runSlug,
      { specMode: effectiveSpecMode, formal: formalOn },
    );

    for (let round = startRound; round <= targetEndRound; round++) {
      if (signal.aborted) throw new Error("Run canceled.");
      this.store.mutate(runId, (r) => {
        r.currentRound = round;
      });
      this.store.appendLog(runId, "info", `Starting Debate Round ${round}...`);

      // Proposer turn
      const proposerIsFresh = !state.proposerAgent;
      if (!state.proposerAgent) {
        const extras = this.memoryAgentExtras(runId, "proposer", memory);
        state.proposerAgent = await debateWs.agents.create({
          config: {
            provider: launches.proposer.providerModel,
            ...(launches.proposer.modeId ? { modeId: launches.proposer.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Debate] Proposer — ${run.title.slice(0, 32)}`,
          labels: extras.labels,
        });
      }

      const proposerMsgId = makeId("msg");
      const proposerPlaceholder: DebateMessage = {
        id: proposerMsgId,
        round,
        role: "proposer",
        agentId: state.proposerAgent.id,
        provider: launches.proposer.providerModel,
        title: `Round ${round} — Proposer`,
        status: "running",
        summary: "Drafting proposal...",
        fullText: "",
        createdAt: new Date().toISOString(),
      };
      this.store.mutate(runId, (r) => {
        r.debateMessages.push(proposerPlaceholder);
      });

      const debateReplies = formatHumanReplies(
        this.store.takeUnconsumedHumanPosts(runId, DEBATE_THREAD_ID),
      );
      const baseProposerPrompt =
        round === 1 && !state.latestProposalText
          ? buildProposerInitialPrompt({
              goal: run.goal,
              contextBrief: run.docsContextSummary,
              autoCreateWorktree: run.config.autoCreateWorktree,
              specMode: effectiveSpecMode,
              specSeed: initialSpecSeed,
              formal: formalOn,
            })
          : buildProposerRevisionPrompt({
              round,
              criticFeedback: state.latestCriticFeedback || "Refine the plan.",
              userNote: round === startRound ? humanFeedbackNote : undefined,
              specMode: effectiveSpecMode,
              formal: formalOn,
            });
      // A new proposer agent revising an earlier proposal (resumed after a restart) has not seen it.
      const resumedContext =
        proposerIsFresh && state.latestProposalText
          ? `## Context (session resumed after a restart)\n### Goal\n${run.goal}\n\n### Documentation brief\n${run.docsContextSummary.slice(0, 12_000)}\n\n### Your previous proposal\n${state.latestProposalText}\n\n`
          : "";
      const proposerPrompt = `${resumedContext}${
        debateReplies ? `${baseProposerPrompt}\n\n${debateReplies}` : baseProposerPrompt
      }`;

      const proposerAgent = state.proposerAgent;
      const proposalPostId = makeId("post");
      const { text: proposalText, parsed: parsedProposal } = await this.forumTurn(
        runId,
        {
          id: proposalPostId,
          threadId: DEBATE_THREAD_ID,
          ...(lastDebatePostId ? { parentId: lastDebatePostId } : {}),
          authorRole: "proposer",
          agentId: proposerAgent.id,
          provider: launches.proposer.providerModel,
          kind: "proposal",
          summary: `Round ${round}: drafting proposal…`,
        },
        async () => {
          const { text } = await runTurnWithPermissionWait(
            proposerAgent,
            proposerPrompt,
            signal,
            () => this.store.appendLog(runId, "warn", "Proposer paused awaiting permission in Paseo."),
            (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Proposer turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
          );
          const parsed = parseProposalOutput(
            text,
            run.targets,
            run.config.autoCreateWorktree,
            runSlug,
            { specMode: effectiveSpecMode, formal: formalOn },
          );
          return { text, value: { text, parsed } };
        },
        ({ parsed }) => ({
          summary: `Round ${round}: ${summarizeForForum(parsed.summary)} (${parsed.tasks.length} task(s))`,
          verdict: round === 1 ? "PROPOSAL" : "PLAN_READY",
        }),
      );
      lastDebatePostId = proposalPostId;
      state.latestProposalText = proposalText;
      latestProposal = parsedProposal;

      this.store.mutate(runId, (r) => {
        const msg = r.debateMessages.find((m) => m.id === proposerMsgId);
        if (msg) {
          msg.status = "completed";
          msg.verdict = round === 1 ? "PROPOSAL" : "PLAN_READY";
          msg.summary = latestProposal.summary;
          msg.fullText = proposalText;
          msg.finishedAt = new Date().toISOString();
        }
      });

      // Critic turn
      const isFirstCriticTurn = !state.criticAgent;
      if (!state.criticAgent) {
        const extras = this.memoryAgentExtras(runId, "critic", memory);
        state.criticAgent = await debateWs.agents.create({
          config: {
            provider: launches.critic.providerModel,
            ...(launches.critic.modeId ? { modeId: launches.critic.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Debate] Critic — ${run.title.slice(0, 32)}`,
          labels: extras.labels,
        });
      }

      const criticMsgId = makeId("msg");
      this.store.mutate(runId, (r) => {
        r.debateMessages.push({
          id: criticMsgId,
          round,
          role: "critic",
          agentId: state.criticAgent!.id,
          provider: launches.critic.providerModel,
          title: `Round ${round} — Critic`,
          status: "running",
          summary: "Reviewing proposal...",
          fullText: "",
          createdAt: new Date().toISOString(),
        });
      });

      const criticPrompt = buildCriticPrompt({
        round,
        maxRounds: targetEndRound,
        goal: run.goal,
        contextBrief: isFirstCriticTurn ? run.docsContextSummary : undefined,
        proposalText,
        specMode: effectiveSpecMode,
        formal: formalOn,
      });

      const criticAgent = state.criticAgent;
      const critiquePostId = makeId("post");
      const { text: criticText, parsed: parsedCritique } = await this.forumTurn(
        runId,
        {
          id: critiquePostId,
          threadId: DEBATE_THREAD_ID,
          parentId: proposalPostId,
          authorRole: "critic",
          agentId: criticAgent.id,
          provider: launches.critic.providerModel,
          kind: "critique",
          summary: `Round ${round}: reviewing proposal…`,
        },
        async () => {
          const { text } = await runTurnWithPermissionWait(
            criticAgent,
            criticPrompt,
            signal,
            () => this.store.appendLog(runId, "warn", "Critic paused awaiting permission in Paseo."),
            (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Critic turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
          );
          return { text, value: { text, parsed: parseCritiqueOutput(text) } };
        },
        ({ parsed }) => ({
          summary: `Round ${round}: ${summarizeForForum(parsed.summary)}`,
          verdict: verdictToDebateBadge(parsed.verdict),
        }),
      );
      lastDebatePostId = critiquePostId;
      state.latestCriticFeedback = criticText;

      this.store.mutate(runId, (r) => {
        const msg = r.debateMessages.find((m) => m.id === criticMsgId);
        if (msg) {
          msg.status = "completed";
          msg.verdict = verdictToDebateBadge(parsedCritique.verdict);
          msg.summary = parsedCritique.summary;
          msg.fullText = criticText;
          msg.finishedAt = new Date().toISOString();
        }
      });

      this.store.appendLog(
        runId,
        "info",
        `Round ${round} Critic verdict: ${parsedCritique.verdict} — ${parsedCritique.summary}`,
      );

      if (parsedCritique.verdict === "CONSENSUS") {
        consensus = true;
        break;
      }
    }

    // If consensus wasn't reached cleanly (or if multiple rounds happened), invoke Synthesizer to lock final plan
    let finalSummary = latestProposal.summary;
    let finalTasks: WorkspaceTaskPlan[] = latestProposal.tasks;
    let finalParsedSpec = latestProposal.spec;
    let finalFormalProperties = latestProposal.formalProperties;
    let finalWarnings = latestProposal.warnings;

    if (!consensus) {
      const updatedRun = this.store.get(runId)!;
      const transcript = updatedRun.debateMessages
        .map(
          (m) =>
            `### [Round ${m.round} - ${m.role.toUpperCase()} (${m.provider})]\nVerdict: ${m.verdict ?? "N/A"}\n${m.fullText}`,
        )
        .join("\n\n---\n\n");

      const synthExtras = this.memoryAgentExtras(runId, "synthesizer", memory);
      const synthAgent = await debateWs.agents.create({
        config: {
          provider: launches.synthesizer.providerModel,
          ...(launches.synthesizer.modeId ? { modeId: launches.synthesizer.modeId } : {}),
          ...(synthExtras.mcpServers ? { mcpServers: synthExtras.mcpServers } : {}),
        },
        title: `[ADE Debate] Synthesizer — ${run.title.slice(0, 30)}`,
        labels: synthExtras.labels,
      });

      const synthMsgId = makeId("msg");
      this.store.mutate(runId, (r) => {
        r.debateMessages.push({
          id: synthMsgId,
          round: updatedRun.currentRound,
          role: "synthesizer",
          agentId: synthAgent.id,
          provider: launches.synthesizer.providerModel,
          title: "Moderator Synthesis",
          status: "running",
          summary: "Synthesizing final agreed plan...",
          fullText: "",
          createdAt: new Date().toISOString(),
        });
      });

      const { text: synthText, parsed: parsedPlan } = await this.forumTurn(
        runId,
        {
          threadId: DEBATE_THREAD_ID,
          ...(lastDebatePostId ? { parentId: lastDebatePostId } : {}),
          authorRole: "synthesizer",
          agentId: synthAgent.id,
          provider: launches.synthesizer.providerModel,
          kind: "synthesis",
          summary: "Synthesizing final agreed plan…",
        },
        async () => {
          const { text } = await runTurnWithPermissionWait(
            synthAgent,
            buildSynthesizerPrompt({
              goal: run.goal,
              debateTranscript: transcript,
              specMode: effectiveSpecMode,
              formal: formalOn,
            }),
            signal,
            () => this.store.appendLog(runId, "warn", "Synthesizer paused awaiting permission."),
            (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Synthesizer turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
          );
          const parsed = parseProposalOutput(
            text,
            run.targets,
            run.config.autoCreateWorktree,
            runSlug,
            { specMode: effectiveSpecMode, formal: formalOn },
          );
          return { text, value: { text, parsed } };
        },
        ({ parsed }) => ({
          summary: `${summarizeForForum(parsed.summary)} (${parsed.tasks.length} task(s))`,
          verdict: "PLAN_READY",
        }),
      );
      finalSummary = parsedPlan.summary;
      finalTasks = parsedPlan.tasks;
      finalParsedSpec = parsedPlan.spec;
      finalFormalProperties = parsedPlan.formalProperties;
      finalWarnings = parsedPlan.warnings;

      this.store.mutate(runId, (r) => {
        const msg = r.debateMessages.find((m) => m.id === synthMsgId);
        if (msg) {
          msg.status = "completed";
          msg.verdict = "PLAN_READY";
          msg.summary = parsedPlan.summary;
          msg.fullText = synthText;
          msg.finishedAt = new Date().toISOString();
        }
      });
    }

    for (const warning of finalWarnings) {
      this.store.appendLog(runId, "warn", warning);
    }

    // AnTT spec gate: a read-only formalizer turns the agreed properties into holed
    // `Spec.antt` statements (signatures + requiredModule) before the plan gate locks them.
    let gatedProperties = finalFormalProperties;
    if (formalOn && finalFormalProperties.length > 0) {
      const gated = await this.runFormalSpecGate({
        runId,
        properties: finalFormalProperties,
        launches,
        memory,
        signal,
      });
      if (gated) gatedProperties = gated;
    } else {
      // Gate off (or nothing to formalize): drop any stale spec-gate state from an earlier pass.
      this.store.mutate(runId, (r) => {
        if (r.specGate) delete r.specGate;
      });
    }

    const formalPlan = formalOn ? await this.planFormal(runId, finalTasks, gatedProperties) : null;

    let persistedSpecInfo: { title: string; version: number; length: number } | null = null;
    this.store.mutate(runId, (r) => {
      r.consensusReached = consensus;
      r.agreedPlanSummary = finalSummary;
      r.tasksPlan = formalPlan ? formalPlan.tasks : finalTasks;
      r.formal = formalPlan ? formalPlan.state : null;
      if (effectiveSpecMode !== "off" && finalParsedSpec) {
        const now = new Date().toISOString();
        const hadExistingSpec = Boolean(r.spec);
        r.spec = {
          id: r.spec?.id ?? makeId("spec"),
          title: finalParsedSpec.title || r.spec?.title || `${r.title} Spec`,
          markdown: finalParsedSpec.markdown,
          status: "ready",
          version: r.spec ? r.spec.version + 1 : 1,
          updatedAt: now,
          source: hadExistingSpec ? "revised" : "generated",
        };
        persistedSpecInfo = {
          title: r.spec.title,
          version: r.spec.version,
          length: r.spec.markdown.length,
        };
      }
    });
    if (persistedSpecInfo !== null) {
      const info: { title: string; version: number; length: number } = persistedSpecInfo;
      this.store.appendLog(
        runId,
        "info",
        `Persisted specification "${info.title}" (v${info.version}, ${info.length} chars).`,
      );
    }
  }

  private async runWorkspaceExecutions(
    runId: string,
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>,
    memory: ResolvedMemoryConfig,
    revisionNote: string | undefined,
    signal: AbortSignal,
    options: { resume?: boolean } = {},
  ): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return;
    const resume = options.resume === true && run.executions.length > 0;

    this.store.mutate(runId, (r) => {
      r.status = "executing";
      if (!resume && (r.executions.length === 0 || !revisionNote)) {
        r.executions = r.tasksPlan.map((task) => ({
          taskId: task.id,
          title: task.title,
          description: task.description,
          targetCwd: task.targetCwd,
          sourceWorkspaceId: task.targetWorkspaceId,
          branchName: task.branchName,
          isWorktree: false,
          status: "pending",
          reviewCycles: 0,
          updatedAt: new Date().toISOString(),
        }));
      }
    });

    const tasks = run.tasksPlan;
    if (tasks.length === 0) return;

    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;
    const gateContexts = await buildTaskGateContexts({ store: this.store, runId, run, settings: s, signal });
    // Runs created before scaling existed have no scalingMode and keep the fixed pool.
    const scalingMode = run.config.scalingMode ?? "fixed";
    const rawLimit =
      scalingMode === "auto"
        ? run.config.maxAutoConcurrency ?? s?.defaultMaxAutoConcurrency ?? 6
        : run.config.maxConcurrentTasks ?? s?.defaultMaxConcurrentTasks;
    const concurrencyLimit = rawLimit && rawLimit > 0 ? rawLimit : Infinity;
    let lastPoolTarget = -1;
    if (scalingMode === "auto") {
      this.ensureBaseThreads(runId);
    }

    const completedOutputs = new Map<string, string>();
    const pendingTaskIds = new Set(tasks.map((t) => t.id));
    // Resuming after a restart: finished tasks stay finished; the rest run again in their workspace.
    const resumeNote = resume
      ? "ADE was restarted while this task was running. The workspace may already contain partial changes from the interrupted attempt: inspect `git status` / `git diff` first, keep work that is correct, and finish the task."
      : undefined;
    if (resume) {
      for (const ex of this.store.get(runId)?.executions ?? []) {
        if (ex.status === "completed" || ex.status === "skipped") {
          pendingTaskIds.delete(ex.taskId);
          if (ex.lastExecutorOutput) completedOutputs.set(ex.taskId, ex.lastExecutorOutput);
        }
      }
      this.store.appendLog(
        runId,
        "info",
        `Resuming execution: ${tasks.length - pendingTaskIds.size} task(s) already finished, ${pendingTaskIds.size} to run.`,
      );
    }
    const inFlightPromises = new Map<string, Promise<void>>();

    while (pendingTaskIds.size > 0 || inFlightPromises.size > 0) {
      if (signal.aborted) throw new Error("Run canceled.");

      let readyTasks = tasks.filter(
        (t) =>
          pendingTaskIds.has(t.id) &&
          t.dependsOn.every((dep) => !pendingTaskIds.has(dep) && !inFlightPromises.has(dep)),
      );

      // Only break dependency cycles when nothing is currently in flight
      if (readyTasks.length === 0 && inFlightPromises.size === 0 && pendingTaskIds.size > 0) {
        const fallback = tasks.find((t) => pendingTaskIds.has(t.id));
        if (fallback) {
          readyTasks = [fallback];
        }
      }

      const availableSlots = Number.isFinite(concurrencyLimit)
        ? Math.max(0, concurrencyLimit - inFlightPromises.size)
        : readyTasks.length;

      const toStart = readyTasks.slice(0, availableSlots);

      if (scalingMode === "auto") {
        // Auto-scale: the pool grows to cover every task that can run in parallel, bounded by the cap.
        const poolTarget = Math.min(concurrencyLimit, readyTasks.length + inFlightPromises.size);
        if (poolTarget !== lastPoolTarget && poolTarget > 0) {
          const message = `Auto-scaled worker pool to ${poolTarget} (ready=${readyTasks.length}, running=${inFlightPromises.size}, cap=${concurrencyLimit}).`;
          this.store.appendLog(runId, "info", message);
          this.store.addForumPost(runId, {
            threadId: GENERAL_THREAD_ID,
            authorRole: "system",
            agentId: null,
            kind: "status",
            summary: message,
            body: message,
          });
          lastPoolTarget = poolTarget;
        }
      }
      for (const task of toStart) {
        pendingTaskIds.delete(task.id);
        const promise = (task.kind === "formal" ? this.executeFormalTask.bind(this) : this.executeSingleTask.bind(this))({
          runId,
          task,
          launches,
          memory,
          completedOutputs,
          revisionNote,
          ...(resumeNote ? { resumeNote } : {}),
          ...(gateContexts.get(task.id) ? { gateContext: gateContexts.get(task.id) } : {}),
          signal,
        }).finally(() => {
          inFlightPromises.delete(task.id);
        });
        inFlightPromises.set(task.id, promise);
      }

      if (inFlightPromises.size > 0) {
        await Promise.race(inFlightPromises.values());
      }
    }
  }

  private async executeSingleTask(input: {
    runId: string;
    task: WorkspaceTaskPlan;
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>;
    memory: ResolvedMemoryConfig;
    completedOutputs: Map<string, string>;
    revisionNote?: string;
    /** Set when the task re-runs after a restart interrupted it. */
    resumeNote?: string;
    gateContext?: TaskGateContext;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, task, launches, memory, completedOutputs, revisionNote, resumeNote, gateContext, signal } = input;
    const run = this.store.get(runId);
    if (!run) return;

    const updateTask = (updater: (ex: WorkspaceTaskExecution) => void) => {
      this.store.mutate(runId, (r) => {
        const ex = r.executions.find((e) => e.taskId === task.id);
        if (ex) {
          updater(ex);
          ex.updatedAt = new Date().toISOString();
        }
      });
    };

    const threadId = forumThreadIdForTask(task.id);
    this.store.ensureForumThread(runId, { id: threadId, kind: "task", taskId: task.id, title: task.title });
    this.store.updateForumThread(runId, threadId, { status: "open" });

    try {
      const executionTargets = run.targets.filter(isExecutionTarget);
      const matchedTarget =
        executionTargets.find((t) => t.cwd === task.targetCwd) ??
        executionTargets.find((t) => t.workspaceId === task.targetWorkspaceId);
      const target = matchedTarget ?? firstExecutionTarget(run.targets);
      if (!target) {
        throw new Error(`No execution-eligible target workspace available for task "${task.title}".`);
      }
      if (!matchedTarget) {
        this.store.appendLog(
          runId,
          "warn",
          `Task "${task.title}" target (${task.targetCwd}) is not execution-eligible; falling back to ${target.cwd} (${target.workspaceId}).`,
        );
      }

      let execWorkspace: PaseoWorkspaceHandle | null = null;
      let executionCwd = target.cwd;
      let isWorktree = false;

      // Reuse existing execution workspace on revision if present
      const existingExec = run.executions.find((e) => e.taskId === task.id);
      if (existingExec?.executionWorkspaceId) {
        execWorkspace = this.paseo.workspaces.ref(existingExec.executionWorkspaceId);
        executionCwd = existingExec.executionCwd ?? target.cwd;
        isWorktree = existingExec.isWorktree;
      } else if (task.useWorktree && target.isGit && run.config.autoCreateWorktree) {
        updateTask((ex) => {
          ex.status = "creating_worktree";
        });
        const branchName = task.branchName ?? `ade/${runShortId(runId)}-${task.id}`;
        try {
          execWorkspace = await this.paseo.workspaces.create({
            title: `[ADE] ${task.title.slice(0, 40)}`,
            source: {
              kind: "worktree",
              cwd: target.cwd,
              action: "branch-off",
              branchName,
            },
          });
          executionCwd = execWorkspace.directory ?? target.cwd;
          isWorktree = true;
          this.store.appendLog(
            runId,
            "info",
            `Created isolated worktree "${branchName}" at ${executionCwd} for task "${task.title}".`,
          );
        } catch (wtError) {
          const msg = wtError instanceof Error ? wtError.message : String(wtError);
          this.store.appendLog(
            runId,
            "warn",
            `Worktree creation failed for "${task.title}" (${msg}); falling back to target workspace.`,
          );
        }
      }

      if (!execWorkspace) {
        execWorkspace = target.workspaceId
          ? this.paseo.workspaces.ref(target.workspaceId)
          : await this.paseo.workspaces.open(target.cwd);
        executionCwd = execWorkspace.directory ?? target.cwd;
      }

      updateTask((ex) => {
        ex.targetCwd = target.cwd;
        ex.sourceWorkspaceId = target.workspaceId;
        ex.executionWorkspaceId = execWorkspace!.id;
        ex.executionCwd = executionCwd;
        ex.isWorktree = isWorktree;
        ex.status = "executing";
        ex.executorProvider = launches.executor.providerModel;
      });

      let executorAgent: PaseoAgentHandle;
      if (existingExec?.executorAgentId) {
        executorAgent = this.paseo.agents.ref(existingExec.executorAgentId);
      } else {
        const execExtras = this.memoryAgentExtras(runId, "executor", memory, {
          "ade/task": task.id,
        });
        executorAgent = await execWorkspace.agents.create({
          config: {
            provider: launches.executor.providerModel,
            ...(launches.executor.modeId ? { modeId: launches.executor.modeId } : {}),
            ...(execExtras.mcpServers ? { mcpServers: execExtras.mcpServers } : {}),
          },
          title: `[ADE Exec] ${task.title.slice(0, 36)}`,
          labels: execExtras.labels,
        });
      }

      updateTask((ex) => {
        ex.executorAgentId = executorAgent.id;
      });

      const dependencyOutputs = task.dependsOn
        .map((depId) => {
          const out = completedOutputs.get(depId);
          return out ? `### Task ${depId}\n${out}` : "";
        })
        .filter(Boolean);

      const activeSpec =
        (run.config.specMode ?? "embedded") !== "off" && run.spec?.markdown.trim()
          ? { title: run.spec.title, markdown: run.spec.markdown }
          : null;

      const formalProps = this.linkedProvedProperties(runId, task);
      const formalState = formalProps.length > 0 ? this.store.get(runId)?.formal ?? null : null;
      const formalNow = this.store.get(runId)?.formal;
      if (formalNow && formalProps.length === 0 && linkPropertiesToTask(task, formalNow.properties).length > 0) {
        this.store.appendLog(
          runId,
          "warn",
          `Task "${task.title}" runs without a proved model: its formal properties were not proved, so no conformance is checked.`,
        );
      }
      let formalExecSection = "";
      if (formalState) {
        const { formalDir } = await this.anttConfigFor(runId, formalState);
        formalExecSection = buildFormalExecutorSection({
          formalRoot: formalState.root,
          properties: formalProps,
          conformanceMode: formalState.conformanceMode,
          manifestPath: conformanceManifestPath(executionCwd, formalDir, task.id),
          cases: formalState.conformanceMode === "differential" ? await readConformanceCases(formalState.root) : [],
        });
      }
      const formalReviewSection = formalState
        ? buildFormalReviewerSection({
            formalRoot: formalState.root,
            properties: formalProps,
            conformanceMode: formalState.conformanceMode,
          })
        : "";

      const corePrompt = revisionNote
        ? [
            `Human reviewer requested the following revisions:\n\n${revisionNote}`,
            activeSpec
              ? `## Specification (${activeSpec.title})\n${capSpecMarkdown(activeSpec.markdown, MAX_PROMPT_SPEC_CHARS)}`
              : "",
            "Apply the changes in this workspace, verify tests/checks and specification requirements, and report back.",
          ]
            .filter(Boolean)
            .join("\n\n")
        : buildExecutorPrompt({
            goal: run.goal,
            agreedPlanSummary: run.agreedPlanSummary,
            taskTitle: task.title,
            taskDescription: task.description,
            acceptanceCriteria: task.acceptanceCriteria,
            contextBrief: run.docsContextSummary,
            dependencyOutputs,
            spec: activeSpec,
            e2eGate: Boolean(gateContext?.e2e),
          }) + (resumeNote ? `\n\n## Resumed After A Restart\n${resumeNote}` : "");
      const basePrompt = formalExecSection ? `${corePrompt}\n\n${formalExecSection}` : corePrompt;

      // Revisions run as a single part; otherwise execute the planned parts in order.
      const parts = revisionNote
        ? [{ id: "revision", title: "Revision", description: revisionNote }]
        : resolveTaskParts(task);
      const reviewsEnabled = run.config.maxReviewCycles > 0;
      const openIssues: string[] = [];
      const partReviews: Promise<void>[] = [];
      let reviewChain: Promise<void> = Promise.resolve();
      let reviewerAgent: PaseoAgentHandle | undefined = existingExec?.reviewerAgentId
        ? this.paseo.agents.ref(existingExec.reviewerAgentId)
        : undefined;
      let lastTaskPostId: string | undefined;

      const ensureReviewer = async (): Promise<PaseoAgentHandle> => {
        if (reviewerAgent) return reviewerAgent;
        const revExtras = this.memoryAgentExtras(runId, "reviewer", memory, {
          "ade/task": task.id,
        });
        const created = await execWorkspace!.agents.create({
          config: {
            provider: launches.reviewer.providerModel,
            ...(launches.reviewer.modeId ? { modeId: launches.reviewer.modeId } : {}),
            ...(revExtras.mcpServers ? { mcpServers: revExtras.mcpServers } : {}),
          },
          title: `[ADE Review] ${task.title.slice(0, 34)}`,
          labels: revExtras.labels,
        });
        reviewerAgent = created;
        updateTask((ex) => {
          ex.reviewerAgentId = created.id;
          ex.reviewerProvider = launches.reviewer.providerModel;
        });
        return created;
      };

      updateTask((ex) => {
        ex.partsTotal = parts.length;
        ex.partsCompleted = 0;
        ex.openIssues = 0;
      });

      let latestExecOutput = "";
      let diff: { diffStat: string; diffFiles: string[] } = { diffStat: "", diffFiles: [] };

      for (let i = 0; i < parts.length; i++) {
        if (signal.aborted) throw new Error("Run canceled.");
        // Bounded review lag: part i may only start once the review of part i-2 has finished.
        const laggingReview = i >= 2 ? (partReviews[i - 2] as Promise<void> | undefined) : undefined;
        if (laggingReview) {
          await laggingReview;
          if (signal.aborted) throw new Error("Run canceled.");
        }
        const part = parts[i]!;
        const issuesForPart = openIssues.splice(0);
        const humanReplies = this.store.takeUnconsumedHumanPosts(runId, threadId);
        updateTask((ex) => {
          ex.status = "executing";
          ex.currentPartId = part.id;
          ex.openIssues = openIssues.length;
        });

        let partPrompt: string;
        if (parts.length === 1 && issuesForPart.length === 0) {
          const replies = formatHumanReplies(humanReplies);
          partPrompt = replies ? `${basePrompt}\n\n${replies}` : basePrompt;
        } else {
          partPrompt = buildPartExecutorPrompt({
            partIndex: i,
            partCount: parts.length,
            part,
            ...(i === 0 ? { basePrompt } : {}),
            openIssues: issuesForPart,
            humanReplies: humanReplies.map((r) => r.body),
          });
        }

        const partPostId = makeId("post");
        const partOutput = await this.forumTurn(
          runId,
          {
            id: partPostId,
            threadId,
            ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
            authorRole: "executor",
            agentId: executorAgent.id,
            provider: launches.executor.providerModel,
            kind: issuesForPart.length > 0 ? "fix" : "progress",
            partId: part.id,
            summary: `Part ${i + 1}/${parts.length}: ${part.title} — working…`,
          },
          async () => {
            const { text } = await runTurnWithPermissionWait(
              executorAgent,
              partPrompt,
              signal,
              () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor for "${task.title}" paused awaiting permission in Paseo.`,
                ),
              (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
            );
            const output = text || "Executor finished without text output.";
            diff = target.isGit ? await collectGitDiff(executionCwd) : { diffStat: "", diffFiles: [] };
            return { text: output, value: output };
          },
          (output) => ({
            summary: `Part ${i + 1}/${parts.length}: ${part.title} — ${summarizeForForum(output, 220)}`,
            body: diff.diffStat ? `${output}\n\n---\n${diff.diffStat}` : output,
          }),
        );
        lastTaskPostId = partPostId;
        latestExecOutput = partOutput;
        updateTask((ex) => {
          ex.lastExecutorOutput = latestExecOutput;
          ex.diffStat = diff.diffStat;
          ex.diffFiles = diff.diffFiles;
          ex.partsCompleted = i + 1;
        });

        // Pipelined per-part critique: every part except the last is reviewed while the
        // executor moves on; the last part is covered by the holistic review below.
        if (reviewsEnabled && i < parts.length - 1) {
          const snapshotOutput = partOutput;
          const snapshotDiff = diff.diffStat;
          const reviewPromise = reviewChain.then(async () => {
            if (signal.aborted) return;
            try {
              const reviewer = await ensureReviewer();
              const parsed = await this.forumTurn(
                runId,
                {
                  threadId,
                  parentId: partPostId,
                  authorRole: "reviewer",
                  agentId: reviewer.id,
                  provider: launches.reviewer.providerModel,
                  kind: "review",
                  partId: part.id,
                  summary: `Reviewing part ${i + 1}/${parts.length}: ${part.title}…`,
                },
                async () => {
                  const { text } = await runTurnWithPermissionWait(
                    reviewer,
                    buildPartReviewerPrompt({
                      goal: run.goal,
                      taskTitle: task.title,
                      taskDescription: task.description,
                      acceptanceCriteria: task.acceptanceCriteria,
                      partIndex: i,
                      partCount: parts.length,
                      part,
                      executorOutput: snapshotOutput,
                      diffStat: snapshotDiff,
                      spec: activeSpec,
                    }),
                    signal,
                    () =>
                      this.store.appendLog(
                        runId,
                        "warn",
                        `Reviewer for "${task.title}" paused awaiting permission.`,
                      ),
                    (attempt, maxAttempts, err) =>
                      this.store.appendLog(
                        runId,
                        "warn",
                        `Part reviewer turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                      ),
                  );
                  return { text, value: parseReviewOutput(text) };
                },
                (review) => ({
                  summary: `Part ${i + 1}: ${review.verdict} — ${summarizeForForum(review.summary, 220)}`,
                  verdict: review.verdict,
                }),
              );
              if (parsed.verdict === "CHANGES_REQUESTED") {
                const issues =
                  parsed.issues.length > 0 ? parsed.issues : [parsed.summary || "Reviewer requested changes."];
                openIssues.push(...issues.map((issue) => `[Part ${i + 1}] ${issue}`));
              }
              updateTask((ex) => {
                ex.lastReviewVerdict = parsed.verdict;
                ex.openIssues = openIssues.length;
              });
              this.store.appendLog(
                runId,
                "info",
                `Part review ${i + 1}/${parts.length} for "${task.title}": ${parsed.verdict} — ${parsed.summary}`,
              );
            } catch (reviewError) {
              if (signal.aborted) return;
              const msg = reviewError instanceof Error ? reviewError.message : String(reviewError);
              updateTask((ex) => {
                ex.lastReviewVerdict = "ERROR";
              });
              this.store.appendLog(
                runId,
                "warn",
                `Part review ${i + 1} for "${task.title}" failed (${msg}); continuing execution.`,
              );
            }
          });
          reviewChain = reviewPromise;
          partReviews[i] = reviewPromise;
        }
      }

      await Promise.all(partReviews.filter(Boolean));
      if (signal.aborted) throw new Error("Run canceled.");

      // Address feedback that arrived after the last part started.
      if (openIssues.length > 0) {
        const lateIssues = openIssues.splice(0);
        const fixPostId = makeId("post");
        latestExecOutput = await this.forumTurn(
          runId,
          {
            id: fixPostId,
            threadId,
            ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
            authorRole: "executor",
            agentId: executorAgent.id,
            provider: launches.executor.providerModel,
            kind: "fix",
            summary: `Addressing ${lateIssues.length} outstanding part review issue(s)…`,
          },
          async () => {
            updateTask((ex) => {
              ex.status = "fixing";
              ex.openIssues = 0;
            });
            const { text } = await runTurnWithPermissionWait(
              executorAgent,
              [
                "## Outstanding Reviewer Feedback From Part Reviews",
                lateIssues.map((issue) => `- ${issue}`).join("\n"),
                "",
                "Please fix these issues, rerun checks, and report the updated result.",
              ].join("\n"),
              signal,
              () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor for "${task.title}" paused awaiting permission during fix.`,
                ),
              (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor fix turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
            );
            const output = text || latestExecOutput;
            if (target.isGit) diff = await collectGitDiff(executionCwd);
            return { text: output, value: output };
          },
          (output) => ({ summary: summarizeForForum(output, 260) }),
        );
        lastTaskPostId = fixPostId;
        updateTask((ex) => {
          ex.lastExecutorOutput = latestExecOutput;
          ex.diffStat = diff.diffStat;
          ex.diffFiles = diff.diffFiles;
        });
      }

      if (formalProps.length > 0 && run.config.maxReviewCycles === 0) {
        await this.checkTaskConformance({
          runId,
          task,
          executionCwd,
          properties: formalProps,
          reviewerApproved: false,
          threadId,
          ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
          signal,
        });
      }

      // Reviews off still run the output gates once: a failed deslop/e2e result is recorded and
      // keeps the run from being green, but there is no reviewer cycle to convert it into a fix.
      if (run.config.maxReviewCycles === 0 && gateContext) {
        await runTaskQualityGates(this.store, {
          runId,
          task,
          executionCwd,
          gateContext,
          ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
          signal,
        });
      }

      // Holistic verification loop (Reviewer vs Executor) over the whole task. Gate-only
      // failures may extend the bound by one cycle at a time, up to maxGateAttempts - 1 extra.
      let reviewBound = run.config.maxReviewCycles;
      let extraGateCycles = 0;
      for (let cycle = 1; cycle <= reviewBound; cycle++) {
        if (signal.aborted) throw new Error("Run canceled.");

        updateTask((ex) => {
          ex.status = "reviewing";
          ex.reviewCycles = cycle;
          ex.reviewerProvider = launches.reviewer.providerModel;
        });

        const reviewer = await ensureReviewer();
        const baseReviewPrompt = buildReviewerPrompt({
          goal: run.goal,
          taskTitle: task.title,
          taskDescription: task.description,
          acceptanceCriteria: task.acceptanceCriteria,
          executorOutput: latestExecOutput,
          diffStat: diff.diffStat,
          spec: activeSpec,
        });
        const reviewPrompt = formalReviewSection ? `${baseReviewPrompt}\n\n${formalReviewSection}` : baseReviewPrompt;

        const reviewPostId = makeId("post");
        const { text: reviewText, parsed: reviewerVerdict } = await this.forumTurn(
          runId,
          {
            id: reviewPostId,
            threadId,
            ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
            authorRole: "reviewer",
            agentId: reviewer.id,
            provider: launches.reviewer.providerModel,
            kind: "review",
            summary: `Final review cycle ${cycle}…`,
          },
          async () => {
            const { text } = await runTurnWithPermissionWait(
              reviewer,
              reviewPrompt,
              signal,
              () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Reviewer for "${task.title}" paused awaiting permission.`,
                ),
              (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Reviewer turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
            );
            return { text, value: { text, parsed: parseReviewOutput(text) } };
          },
          ({ parsed }) => ({
            summary: `Final review ${cycle}: ${parsed.verdict} — ${summarizeForForum(parsed.summary, 220)}`,
            verdict: parsed.verdict,
          }),
        );
        let parsedReview = reviewerVerdict;
        if (formalProps.length > 0 && reviewerVerdict.verdict === "APPROVED") {
          const conformanceIssues = await this.checkTaskConformance({
            runId,
            task,
            executionCwd,
            properties: formalProps,
            ...(reviewerVerdict.conformance ? { reviewerConformance: reviewerVerdict.conformance } : {}),
            reviewerApproved: true,
            threadId,
            parentId: reviewPostId,
            signal,
          });
          if (conformanceIssues.length > 0) {
            parsedReview = {
              verdict: "CHANGES_REQUESTED",
              summary: `Model conformance not reached: ${conformanceIssues.length} issue(s).`,
              issues: conformanceIssues,
            };
          }
        }
        // Quality gates run only while the review (and conformance) still approves the task.
        // A gate failure becomes CHANGES_REQUESTED so the normal fix turn gets another attempt.
        let cycleGateOnly = false;
        if (parsedReview.verdict === "APPROVED" && gateContext) {
          const gateOutcome = await runTaskQualityGates(this.store, {
            runId,
            task,
            executionCwd,
            gateContext,
            parentId: reviewPostId,
            signal,
          });
          if (gateOutcome.issues.length > 0) {
            parsedReview = {
              verdict: "CHANGES_REQUESTED",
              summary: `Quality gate failed: ${gateOutcome.issues.length} issue(s).`,
              issues: gateOutcome.issues,
            };
            cycleGateOnly = true;
          }
        }
        updateTask((ex) => {
          ex.lastReviewVerdict = parsedReview.verdict;
          ex.lastReviewOutput = reviewText;
        });

        this.store.appendLog(
          runId,
          "info",
          `Review cycle ${cycle} for "${task.title}": ${parsedReview.verdict} — ${parsedReview.summary}`,
        );

        if (parsedReview.verdict === "APPROVED") {
          break;
        }

        if (parsedReview.verdict === "CHANGES_REQUESTED") {
          const next = gateCycleBound({
            cycle,
            maxReviewCycles: run.config.maxReviewCycles,
            extraGateCycles,
            maxGateAttempts: gateContext?.maxGateAttempts ?? 2,
            lastCycleGateOnly: cycleGateOnly,
          });
          extraGateCycles = next.extraGateCycles;
          reviewBound = next.reviewBound;
        }

        if (cycle < reviewBound) {
          updateTask((ex) => {
            ex.status = "fixing";
          });
          const fixHumanReplies = formatHumanReplies(this.store.takeUnconsumedHumanPosts(runId, threadId));
          const fixPrompt = [
            `## Reviewer Feedback (Cycle ${cycle})`,
            parsedReview.issues.length > 0
              ? parsedReview.issues.map((i) => `- ${i}`).join("\n")
              : reviewText,
            ...(fixHumanReplies ? [fixHumanReplies] : []),
            "",
            "Please fix the issues identified by the reviewer, rerun checks, and report the updated result.",
          ].join("\n");

          const fixPostId = makeId("post");
          latestExecOutput = await this.forumTurn(
            runId,
            {
              id: fixPostId,
              threadId,
              parentId: reviewPostId,
              authorRole: "executor",
              agentId: executorAgent.id,
              provider: launches.executor.providerModel,
              kind: "fix",
              summary: `Fixing review cycle ${cycle} feedback…`,
            },
            async () => {
              const { text: fixedOutput } = await runTurnWithPermissionWait(
                executorAgent,
                fixPrompt,
                signal,
                () =>
                  this.store.appendLog(
                    runId,
                    "warn",
                    `Executor for "${task.title}" paused awaiting permission during fix.`,
                  ),
                (attempt, maxAttempts, err) =>
                  this.store.appendLog(
                    runId,
                    "warn",
                    `Executor fix turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                  ),
              );
              const output = fixedOutput || latestExecOutput;
              if (target.isGit) diff = await collectGitDiff(executionCwd);
              return { text: output, value: output };
            },
            (output) => ({ summary: summarizeForForum(output, 260) }),
          );
          lastTaskPostId = fixPostId;
          updateTask((ex) => {
            ex.lastExecutorOutput = latestExecOutput;
            ex.diffStat = diff.diffStat;
            ex.diffFiles = diff.diffFiles;
          });
        } else {
          lastTaskPostId = reviewPostId;
        }
      }

      completedOutputs.set(task.id, latestExecOutput);
      updateTask((ex) => {
        ex.status = "completed";
        ex.currentPartId = undefined;
      });
      this.store.updateForumThread(runId, threadId, { status: "resolved" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      updateTask((ex) => {
        ex.status = "failed";
        ex.error = msg;
      });
      this.store.updateForumThread(runId, threadId, { status: "blocked" });
      this.store.addForumPost(runId, {
        threadId,
        authorRole: "system",
        agentId: null,
        kind: "status",
        verdict: "ERROR",
        summary: `Task failed: ${msg.slice(0, 240)}`,
        body: msg,
      });
      this.store.appendLog(runId, "error", `Task "${task.title}" failed: ${msg}`);
    }
  }
}
