import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PaseoAgentHandle, PaseoAgentRunResult, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import {
  type AdeRun,
  type ApprovalGate,
  type DebateMessage,
  firstExecutionTarget,
  isUnstartedQueuedRun,
  type LoopPingResult,
  type PlanPieceId,
  type PlanReopen,
  type FastReviewState,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  isExecutionTarget,
  type RunConfig,
  type SpecDocument,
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
  buildFullProposalRetryPrompt,
  buildProverFixPrompt,
  buildProverPrompt,
  buildPartExecutorPrompt,
  buildPartReviewerPrompt,
  buildProposerInitialPrompt,
  buildProposerRevisionPrompt,
  buildReviewerPrompt,
  buildSynthesizerPrompt,
  capSpecMarkdown,
  extractSpecRequirementIds,
  MAX_PROMPT_SPEC_CHARS,
  parseCritiqueOutput,
  parseProposalOutput,
  type ProposalChanges,
  parseReviewOutput,
  resolveTaskParts,
  verdictToDebateBadge,
} from "./debate-parser";
import { type ProposalOptions, readProposalDoc, resolveProposalTurn } from "./debate-patch";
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
  mapToGraphifyPath,
  recallMemory,
  resolveHindsightBank,
  resolveHindsightBankUrl,
  resolveMemoryConfig,
  type AgentMemoryRole,
  type AdeMcpServers,
  type ResolvedMemoryConfig,
} from "./memory";
import { runProcess } from "./process-runner";
import {
  buildTaskGateContexts,
  formatGateSummary,
  gateCycleBound,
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
import { runTurnWithPermissionWait, sleepWithAbort, stopLeftoverTurn, withRetry } from "./engine/agent-turn";
import {
  applyFastMode,
  fastExecutorSection,
  fastPlanSection,
  fastPlanWarnings,
  ownedDiff,
  tasksConflict,
  unownedFiles,
} from "./fast-plan";
import { createSharedWorktree, isRunWorktree, sameTree, type SharedWorktree, treeRoot } from "./fast-worktree";
import { type FastReviewInput, type FastReviewIssue, type FastReviewResult, runFastReview } from "./engine/fast-review";
import { InboxPoller } from "./engine/inbox-poller";
import { type ImportJobsInput, JobIntake, type JobSubmission } from "./engine/job-intake";
import { minorConcernsGateSection, minorConcernsPromptSection } from "./engine/minor-concerns";
import { humanReopenFromNote } from "./engine/plan-pieces";
import { mergeRunConfig, readSettingsValues, type StartRunInput, validateRunInputs } from "./engine/run-config";
import { RunDelivery } from "./engine/run-delivery";
import { RunDependencies } from "./engine/run-dependencies";
import { makeId, runShortId } from "./engine/run-ids";
import { addDebateTurn, addFastTime, fastRunSummary, markDebate, markFirstCode, markPlanGate, markProof } from "./engine/run-timings";
import { RunWorkspaces } from "./engine/run-workspaces";
import { runStagedDebate, type StagedTurn } from "./engine/staged-debate";
import { PIECE_LABELS } from "./engine/staged-part";

const execFileAsync = promisify(execFile);
const PROVIDER_RESOLVE_ATTEMPTS = 4;
const PROVIDER_RESOLVE_DELAY_MS = 15_000;
/** A quota wait never exceeds 10 minutes; longer resets fail the turn instead. */
const MAX_QUOTA_WAIT_MS = 10 * 60_000;
type RoleLaunches = Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>;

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
  if (isFast(run) && run.fastReview?.status !== "approved") return false;
  return true;
}

const isFast = (run: Pick<AdeRun, "config">): boolean => run.config.speedMode === "fast";

/** A fast run whose whole-job review left problems: only a person may accept it. */
const fastReviewBlocks = (run: AdeRun): boolean =>
  isFast(run) && (run.config.maxReviewCycles > 0 ? !isRunGreen(run) : (run.fastReview?.issues.length ?? 0) > 0);

function fastPlanGateSection(run: AdeRun): string {
  if (!isFast(run)) return "";
  return [
    "## Chế độ nhanh",
    "Các task viết song song trong một worktree chung, review một lần cho cả job.",
    ...(run.config.verification?.mode === "antt" && !run.formal?.properties.length
      ? ["- ⚠ AnTT đang bật nhưng kế hoạch không có tính chất nào để chứng minh. Hãy yêu cầu sửa kế hoạch nếu cần chứng minh."]
      : []),
    ...fastPlanWarnings(run.tasksPlan).map((warning) => `- ⚠ ${warning}`),
  ].join("\n");
}

function fastReviewGateSection(run: AdeRun): string {
  if (!isFast(run) || !run.fastReview) return "";
  const { status, issues } = run.fastReview;
  if (status === "approved") return "## Review chung\nĐã duyệt, không còn vấn đề nào.";
  if (run.config.maxReviewCycles === 0) {
    return ["## Review chung", "⚠ Review đang tắt: chưa ai kiểm tra kết quả.", ...issues.map((issue) => `- ${issue}`)].join("\n");
  }
  return [
    "## Review chung",
    `⚠ Còn ${issues.length} vấn đề sau lượt sửa. Hãy xem kỹ trước khi duyệt.`,
    ...issues.map((issue) => `- ${issue.replace(/\s+/g, " ").trim()}`),
  ].join("\n");
}

/** Notes of the final gate before the one being applied now, oldest first. */
const earlierRevisionNotes = (run: AdeRun): string[] =>
  run.gateHistory.flatMap((gate) => (gate.kind === "final" && gate.decision === "revise" && gate.note ? [gate.note] : [])).slice(0, -1);

/** One line for several worktrees reviewed at the same time: the one furthest behind counts. */
function mergeFastReviews(states: readonly Pick<FastReviewState, "status" | "issues">[]): Omit<FastReviewState, "updatedAt"> {
  const order: FastReviewState["status"][] = ["reviewing", "fixing", "confirming", "changes_requested", "approved"];
  return {
    status: order.find((status) => states.some((state) => state.status === status)) ?? "reviewing",
    issues: states.flatMap((state) => state.issues),
  };
}

/** Final-state view of one task dependency for {@link mayStartTask}. */
export interface TaskDependencyState {
  /** Execution status of the dependency ("completed", "failed", "skipped", ...). */
  status: string;
  /** True for `kind: "formal"` tasks and the FORMAL_TASK_ID task. */
  formal?: boolean;
}

/**
 * In-run dependency start rule (FP-7 `in-run-start-rule`): a task may start once
 * every dependency completed, or failed as a formal-model task — checklist item
 * 12 keeps code tasks running when the formal task failed. A failed code task or
 * a skipped dependency never satisfies the rule, so dependents are skipped.
 */
export function mayStartTask(depStates: readonly TaskDependencyState[]): boolean {
  return depStates.every((d) => d.status === "completed" || (d.status === "failed" && d.formal === true));
}

/** Debate state carried across the passes of one plan phase. */
interface DebateState {
  proposerAgent?: PaseoAgentHandle;
  criticAgent?: PaseoAgentHandle;
  /** Complete, merged proposal (raw text only when the reply was unreadable). */
  latestProposalText: string;
  latestCriticFeedback: string;
  /** The Synthesizer replaced the plan, so the live Proposer has not seen the text it must patch. */
  planUnseenByProposer?: boolean;
  /** Agents of the staged flow by `role:agentKey`, reused across parts and plan revisions. */
  stagedSlots: Map<string, StagedSlot>;
}

interface StagedSlot {
  agent: PaseoAgentHandle;
  providerModel: string;
  /** This agent finished at least one turn. */
  used: boolean;
}

interface PlanPassInput {
  runId: string;
  launches: RoleLaunches;
  memory: ResolvedMemoryConfig;
  state: DebateState;
  humanFeedbackNote: string | undefined;
  signal: AbortSignal;
  specMode: "embedded" | "off";
}

const STAGED_ROLES = {
  proposer: { label: "Proposer", postKind: "proposal", working: "đang soạn" },
  critic: { label: "Critic", postKind: "critique", working: "đang phản biện" },
  synthesizer: { label: "Synthesizer", postKind: "synthesis", working: "đang chốt" },
} as const;

/** Specs are the backbone of the staged flow, so it needs specMode on. */
const usesStagedFlow = (run: AdeRun, specMode: "embedded" | "off"): boolean =>
  run.config.planFlow === "staged" && specMode !== "off";

function unresolvedGateSection(unresolved: readonly string[] | undefined): string {
  if (!unresolved?.length) return "";
  return [
    "## Vấn đề chưa giải quyết",
    "⚠ Các vấn đề sau vẫn còn mở khi hết lượt phản biện. Hãy xem kỹ trước khi duyệt.",
    ...unresolved.map((item) => `- ${item.replace(/\s+/g, " ").trim()}`),
  ].join("\n");
}

const isReadableProposal = (text: string): boolean => text.trim().length > 0 && readProposalDoc(text) !== null;

/** Debate state rebuilt from stored messages (resuming at the plan gate after a restart). */
function debateStateFromHistory(run: AdeRun): DebateState {
  const completed = run.debateMessages.filter((m) => m.status === "completed" && m.fullText.trim()).reverse();
  const plan = completed.find(
    (m) =>
      m.role === "proposer" ||
      (m.role === "synthesizer" && (Boolean(m.mergedProposalText) || isReadableProposal(m.fullText))),
  );
  return {
    latestProposalText: plan?.mergedProposalText ?? plan?.fullText ?? "",
    latestCriticFeedback: completed.find((m) => m.role === "critic")?.fullText ?? "",
    stagedSlots: new Map(),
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

async function collectGitDiff(cwd: string, listNewFiles = false): Promise<{ diffStat: string; diffFiles: string[] }> {
  try {
    const { stdout: statusOut } = await execFileAsync("git", ["status", "--short", ...(listNewFiles ? ["-uall"] : [])], {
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

function formatHumanReplies(replies: readonly ForumPost[]): string {
  if (replies.length === 0) return "";
  return `### Replies From The Human On The Forum\n${replies.map((r) => `- ${r.body}`).join("\n")}`;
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
  /** Shared worktrees being created or created by this process, by run and target directory. */
  private readonly fastWorktrees = new Map<string, Promise<SharedWorktree>>();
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
  /** Runs whose first code start predates timings, so it must not be recorded as "now". */
  private readonly unknownFirstCode = new Set<string>();
  /** providerModel → cooldown-until for models that reported quota exhaustion (in memory only). */
  private readonly exhaustedModels = new ExhaustedModels();
  /** runId → roleOverrides key → launch picked at swap time (providerModel + modeId). */
  private readonly overrideLaunches = new Map<string, Map<string, ResolvedRoleLaunch>>();
  private quotaFallbackEnabled = true;
  private maxModelFallbacks = 3;
  private quotaCooldownMinutes = 30;
  private readonly exec: ExecFn;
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
    // A staged debate continues from its locked parts; a classic one starts over.
    const keepStages =
      point === "start" && Boolean(run.planStages) && usesStagedFlow(run, run.config.specMode ?? "embedded");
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
        if (!keepStages) {
          r.currentRound = 0;
          delete r.planStages;
        }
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
        // pass completed or skipped (a skip is decided again from the new dependency results);
        // otherwise only unfinished tasks run again.
        // In fast mode one executor applies the note in the review phase, so finished tasks stay finished.
        const revising = r.activeRevision?.kind === "final";
        for (const ex of r.executions) {
          if (revising && isFast(r) && ex.status === "completed") continue;
          if (revising || (ex.status !== "completed" && ex.status !== "skipped")) {
            ex.status = "pending";
            ex.updatedAt = now;
          }
        }
      }
      // With kept stages the staged pass turns the request into a reopening itself.
      if (point === "start" && !keepStages && r.activeRevision?.kind === "plan") {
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
      planFlow: s?.defaultPlanFlow ?? "classic",
      speedMode: s?.defaultSpeedMode ?? "standard",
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
      // A stopped engine must not write late: the next instance owns the stored run.
      if (created && !this.disposing) {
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

  /** Provider name part of a "provider/model" id. */
  private providerPart(providerModel: string): string {
    const slash = providerModel.indexOf("/");
    return slash > 0 ? providerModel.slice(0, slash) : providerModel;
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
          : existingRun && fastReviewBlocks(existingRun)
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
        if (resumeFrom === "start" && isFast(r)) {
          const { maxDebateRounds, maxReviewCycles, planFlow, scalingMode, maxAutoConcurrency } = r.config;
          // A debate restarted after an interruption already has the fixed values in `config`.
          r.configBeforeFast ??= { maxDebateRounds, maxReviewCycles, planFlow, scalingMode, maxAutoConcurrency };
          r.config = applyFastMode(r.config);
        }
      });
      if (resumeFrom === "start" && isFast(queued)) {
        const proof = queued.config.verification?.mode === "antt" ? " Kiểm chứng AnTT vẫn bật." : "";
        this.store.appendLog(runId, "info", `Chế độ nhanh: kế hoạch 1 vòng, task chạy song song, review một lần cho cả job.${proof}`);
      }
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
              synthesizer: overrides.synthesizer ?? initialRun.config.synthesizerProvider,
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

      // 2. Debate Loop (supports human revision loop at Gate 1!)
      if (resumeFrom === "start" || resumeFrom === "plan_gate") {
        let skipDebate = resumeFrom === "plan_gate";
        let humanFeedbackNote: string | undefined;
        const debateState: DebateState = skipDebate
          ? debateStateFromHistory(initialRun)
          : { latestProposalText: "", latestCriticFeedback: "", stagedSlots: new Map() };

        for (;;) {
          let resumeGate: ApprovalGate | null = null;
          let planWarning: string | null = null;
          if (skipDebate) {
            resumeGate = this.store.get(runId)?.pendingGate ?? null;
            skipDebate = false;
          } else {
            const staged = this.choosePlanFlow(runId, effectiveSpecMode) === "staged";
            this.store.mutate(runId, (r) => markDebate(r, "started", new Date().toISOString()));
            try {
              if (staged) {
                await this.runStagedPass({
                  runId,
                  launches,
                  memory: memoryCfg,
                  state: debateState,
                  humanFeedbackNote,
                  signal,
                  specMode: effectiveSpecMode,
                });
              } else {
                planWarning = await this.runDebateLoop(
                  runId,
                  launches,
                  memoryCfg,
                  debateState,
                  humanFeedbackNote,
                  signal,
                  effectiveSpecMode,
                );
              }
            } finally {
              if (!staged || !this.disposing) {
                this.store.mutate(runId, (r) => markDebate(r, "finished", new Date().toISOString()));
              }
            }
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

          const planBaseSummary = [
            unresolvedGateSection(currentRun.planStages?.unresolved),
            currentRun.agreedPlanSummary || `Plan with ${currentRun.tasksPlan.length} task(s) ready.`,
            planWarning ? `⚠ ${planWarning}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
          const planWithSpec =
            effectiveSpecMode !== "off" && currentRun.spec?.markdown.trim()
              ? `${planBaseSummary}\n\n## Specification: ${currentRun.spec.title}\n${capSpecMarkdown(currentRun.spec.markdown, MAX_PROMPT_SPEC_CHARS)}`
              : planBaseSummary;
          const planGateSummary = [
            planWithSpec,
            this.formalPlanGateSection(currentRun),
            minorConcernsGateSection(currentRun.minorConcerns),
            fastPlanGateSection(currentRun),
          ]
            .filter(Boolean)
            .join("\n\n");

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
          const reviewOpen = fastReviewBlocks(postExecRun);
          const allDone = total > 0 && completedCount === total && gatesGreen && !reviewOpen;
          this.store.mutate(runId, (r) => {
            r.status = allDone ? "completed" : "failed";
            if (!allDone) {
              r.error = !gatesGreen
                ? "A quality gate failed; without a final approval gate a failed gate is not accepted or committed."
                : total === 0
                  ? "No task was executed."
                  : completedCount === total
                    ? `Review chung còn ${postExecRun.fastReview?.issues.length ?? 0} vấn đề chưa giải quyết: ${postExecRun.fastReview?.issues.join("; ") ?? ""}`
                    : `${total - completedCount} of ${total} task(s) did not complete (${failedCount} failed); without a final approval gate a partial result is not accepted or committed.`;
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
        const gateSummary = [fastReviewGateSection(postExecRun), formatGateSummary(postExecRun.gates ?? [])]
          .filter(Boolean)
          .join("\n\n");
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
      for (const key of this.fastWorktrees.keys()) if (key.startsWith(`${runId}\u0000`)) this.fastWorktrees.delete(key);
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
      // Without files it would hold back every task of the shared worktree.
      ...(isFast(run) ? { files: [`${path.relative(primary.cwd, root)}/`] } : {}),
    };
    const codeTasks = tasks
      .filter((t) => t.id !== FORMAL_TASK_ID)
      .map((t) => {
        if (linkPropertiesToTask(t, properties).length === 0) return t;
        const manifest = path.relative(t.targetCwd, conformanceManifestPath(t.targetCwd, formalDir, t.id));
        return {
          ...t,
          dependsOn: [...new Set([...t.dependsOn, FORMAL_TASK_ID])],
          // In fast mode a task may write only the files it owns.
          ...(isFast(run) && t.files?.length && conformanceMode !== "review" ? { files: [...new Set([...t.files, manifest])] } : {}),
        };
      });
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
        ex.executorProvider = this.effectiveLaunch(runId, launches, "executor", "prover").providerModel;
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
      const proverLaunch = this.effectiveLaunch(runId, launches, "executor", "prover");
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
            provider: proverLaunch.providerModel,
            ...(proverLaunch.modeId ? { modeId: proverLaunch.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Prover] ${run.title.slice(0, 34)}`,
          labels: extras.labels,
        });
      }
      // A resumed prover keeps the provider it was actually created with.
      const proverProviderModel = existing?.executorAgentId
        ? (existing.executorProvider ?? proverLaunch.providerModel)
        : proverLaunch.providerModel;
      updateTask((ex) => {
        ex.executorAgentId = prover.id;
        ex.executorProvider = proverProviderModel;
      });
      const proverSlot = { agent: prover, providerModel: proverProviderModel };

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
            agentId: proverSlot.agent.id,
            provider: proverSlot.providerModel,
            kind: "proof",
            partId: `attempt-${attempt}`,
            summary: `Attempt ${attempt}/${maxAttempts}: writing model & proofs…`,
          },
          async () => {
            const { text } = await this.runRoleTurnWithFallback(runId, proverSlot, {
              role: "executor",
              overrideKey: "prover",
              counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "reviewer").providerModel),
              workspace,
              forumThreadId: FORMAL_THREAD_ID,
              executorNote: true,
              handoffContext: () =>
                [
                  `Goal: ${run.goal}`,
                  `Task: ${task.title} (${task.id}) — AnTT model & proofs in ${formal.root}.`,
                  activeSpec
                    ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                    : "",
                  `Approved properties: ${current.properties.map((p) => `${p.id}: ${p.statement}`).join("\n")}`,
                  issues.length > 0 ? `Outstanding issues:\n${issues.map((i) => `- ${i}`).join("\n")}` : "",
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              recreate: (providerModel, modeId) => {
                const extras = this.memoryAgentExtras(runId, "executor", memory, {
                  "ade/role": "prover",
                  "ade/task": task.id,
                  "ade/formal": "true",
                });
                return workspace.agents.create({
                  config: {
                    provider: providerModel,
                    ...(modeId ? { modeId } : {}),
                    ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                  },
                  title: `[ADE Prover] ${run.title.slice(0, 34)}`,
                  labels: extras.labels,
                });
              },
              signal,
              prompt,
              onPermissionPause: () => this.store.appendLog(runId, "warn", "Prover paused awaiting permission in Paseo."),
              onRetry: (a, max, err) => this.store.appendLog(runId, "warn", `Prover turn failed (attempt ${a}/${max}): ${err}. Retrying...`),
              onAgentChange: (agent, providerModel) => {
                prover = agent;
                this.store.updateForumPost(runId, proofPostId, { agentId: agent.id, provider: providerModel });
                updateTask((ex) => {
                  ex.executorAgentId = agent.id;
                  ex.executorProvider = providerModel;
                });
              },
            });
            prover = proverSlot.agent;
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

  /** A revision may drop plan units on purpose, but never without a trace in the log. */
  private logRemovedUnits(runId: string, author: string, changes: ProposalChanges | null): void {
    const removed = [...(changes?.removed ?? []), ...(changes?.removedRequirementIds ?? [])];
    if (removed.length > 0) {
      this.store.appendLog(runId, "warn", `${author} đã bỏ khỏi kế hoạch: ${removed.join(", ")}.`);
    }
  }

  /** One debate pass. Returns a warning for the plan gate when the plan rests on a kept earlier proposal. */
  private async runDebateLoop(
    runId: string,
    launches: Record<"proposer" | "critic" | "synthesizer" | "executor" | "reviewer", ResolvedRoleLaunch>,
    memory: ResolvedMemoryConfig,
    state: DebateState,
    humanFeedbackNote: string | undefined,
    signal: AbortSignal,
    specModeOverride?: "embedded" | "off",
  ): Promise<string | null> {
    const run = this.store.get(runId);
    if (!run) return null;

    const effectiveSpecMode = specModeOverride ?? run.config.specMode ?? "embedded";
    const formalOn = run.config.verification?.mode === "antt";
    const withFastRules = (role: Parameters<typeof fastPlanSection>[0], prompt: string) =>
      isFast(run) ? `${prompt}\n\n${fastPlanSection(role, formalOn)}` : prompt;
    const proposalOptions: ProposalOptions = { specMode: effectiveSpecMode, formal: formalOn };
    let planWarning: string | null = null;
    // Kept across passes so the Critic settles each one instead of it vanishing on a revision.
    let openMinorConcerns = [...(run.minorConcerns ?? [])];
    const initialSpecSeed =
      effectiveSpecMode !== "off" && run.spec?.markdown.trim()
        ? { title: run.spec.title, markdown: run.spec.markdown }
        : null;

    this.store.mutate(runId, (r) => {
      r.status = "debating";
      r.consensusReached = false;
      delete r.minorConcerns;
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
      const proposerLaunch = this.effectiveLaunch(runId, launches, "proposer");
      if (!state.proposerAgent) {
        const extras = this.memoryAgentExtras(runId, "proposer", memory);
        state.proposerAgent = await debateWs.agents.create({
          config: {
            provider: proposerLaunch.providerModel,
            ...(proposerLaunch.modeId ? { modeId: proposerLaunch.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Debate] Proposer — ${run.title.slice(0, 32)}`,
          labels: extras.labels,
        });
      }
      const proposerSlot = { agent: state.proposerAgent!, providerModel: proposerLaunch.providerModel };

      const proposerMsgId = makeId("msg");
      const proposerPlaceholder: DebateMessage = {
        id: proposerMsgId,
        round,
        role: "proposer",
        agentId: proposerSlot.agent.id,
        provider: proposerSlot.providerModel,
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
      // The complete proposal a patch may be merged into; "" while none is readable.
      const baseProposalText = isReadableProposal(state.latestProposalText) ? state.latestProposalText : "";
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
              allowPatch: baseProposalText !== "",
              specMode: effectiveSpecMode,
              formal: formalOn,
            });
      // A new proposer agent revising an earlier proposal (resumed after a restart) has not seen it.
      const resumedContext =
        proposerIsFresh && state.latestProposalText
          ? `## Context (session resumed after a restart)\n### Goal\n${run.goal}\n\n### Documentation brief\n${run.docsContextSummary.slice(0, 12_000)}\n\n### Your previous proposal\n${state.latestProposalText}\n\n`
          : state.planUnseenByProposer
            ? `## Current Plan\nThe Moderator finalized this plan after your last proposal. It replaces that proposal: revise this text.\n\n${state.latestProposalText}\n\n`
            : "";
      let proposalInPrompt = resumedContext !== "";
      const proposerPrompt = withFastRules(
        "proposer",
        `${resumedContext}${debateReplies ? `${baseProposerPrompt}\n\n${debateReplies}` : baseProposerPrompt}`,
      );

      const proposalPostId = makeId("post");
      const {
        raw: proposalRaw,
        text: proposalText,
        merged: mergedProposal,
        changes: proposalChanges,
        parsed: parsedProposal,
      } = await this.forumTurn(
        runId,
        {
          id: proposalPostId,
          threadId: DEBATE_THREAD_ID,
          ...(lastDebatePostId ? { parentId: lastDebatePostId } : {}),
          authorRole: "proposer",
          agentId: proposerSlot.agent.id,
          provider: proposerSlot.providerModel,
          kind: "proposal",
          summary: `Round ${round}: drafting proposal…`,
        },
        async () => {
          const turnOptions: Parameters<typeof this.runRoleTurnWithFallback>[2] = {
            role: "proposer",
            counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "critic").providerModel),
            workspace: debateWs,
            forumThreadId: DEBATE_THREAD_ID,
            handoffContext: () =>
              [
                `Goal: ${run.goal}`,
                run.spec?.markdown.trim()
                  ? `Specification (${run.spec.title}):\n${capSpecMarkdown(run.spec.markdown, 4000)}`
                  : "",
                `Debate round ${round}; you are the Proposer.`,
                state.latestProposalText
                  ? proposalInPrompt
                    ? ""
                    : `Previous agent's last proposal:\n${state.latestProposalText}`
                  : state.latestCriticFeedback
                    ? `Latest critic feedback:\n${state.latestCriticFeedback.slice(0, 2000)}`
                    : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
            recreate: (providerModel, modeId) => {
              const extras = this.memoryAgentExtras(runId, "proposer", memory);
              return debateWs.agents.create({
                config: {
                  provider: providerModel,
                  ...(modeId ? { modeId } : {}),
                  ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                },
                title: `[ADE Debate] Proposer — ${run.title.slice(0, 32)}`,
                labels: extras.labels,
              });
            },
            signal,
            prompt: proposerPrompt,
            onPermissionPause: () =>
              this.store.appendLog(runId, "warn", "Proposer paused awaiting permission in Paseo."),
            onRetry: (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Proposer turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
            onAgentChange: (agent, providerModel) => {
              state.proposerAgent = agent;
              this.store.updateForumPost(runId, proposalPostId, { agentId: agent.id, provider: providerModel });
              this.store.mutate(runId, (r) => {
                const msg = r.debateMessages.find((m) => m.id === proposerMsgId);
                if (msg) {
                  msg.agentId = agent.id;
                  msg.provider = providerModel;
                }
              });
            },
          };
          let { text: raw } = await this.runRoleTurnWithFallback(runId, proposerSlot, turnOptions);
          let turn = resolveProposalTurn(raw, baseProposalText, proposalOptions);
          if (turn.kind === "invalid" && baseProposalText) {
            this.store.appendLog(
              runId,
              "warn",
              `Vòng ${round}: không ghép được phần sửa của Proposer (${turn.errors.join("; ")}). Giữ nguyên đề xuất trước và yêu cầu gửi lại bản đầy đủ một lần.`,
            );
            proposalInPrompt = true;
            const rejectedReply = raw;
            ({ text: raw } = await this.runRoleTurnWithFallback(runId, proposerSlot, {
              ...turnOptions,
              // A new model taking over here saw neither the feedback nor the rejected revision.
              handoffContext: () =>
                [
                  turnOptions.handoffContext?.() ?? "",
                  state.latestCriticFeedback ? `Critic feedback to address:\n${state.latestCriticFeedback}` : "",
                  round === startRound && humanFeedbackNote ? `Human guidance:\n${humanFeedbackNote}` : "",
                  debateReplies,
                  `The revision you intended (ADE could not apply this reply):\n${rejectedReply}`,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              prompt: withFastRules(
                "proposer",
                buildFullProposalRetryPrompt({
                  round,
                  errors: turn.errors,
                  currentProposalText: baseProposalText,
                  specMode: effectiveSpecMode,
                  formal: formalOn,
                }),
              ),
            }));
            turn = resolveProposalTurn(raw, baseProposalText, proposalOptions);
          }
          let merged: string | undefined;
          let changes: ProposalChanges | null = null;
          planWarning = null;
          if (turn.kind !== "invalid") {
            merged = turn.text;
            changes = turn.changes;
            this.logRemovedUnits(runId, `Vòng ${round}: Proposer`, changes);
          } else if (baseProposalText) {
            merged = baseProposalText;
            changes = { added: [], changed: [], removed: [], removedRequirementIds: [] };
            planWarning = `Vòng ${round}: bản gửi lại của Proposer vẫn không dùng được (${turn.errors.join("; ")}). Giữ nguyên đề xuất trước, các góp ý của vòng này chưa được áp dụng.`;
            this.store.appendLog(runId, "warn", `${planWarning} Critic sẽ xem lại đề xuất được giữ.`);
          } else {
            this.store.appendLog(runId, "warn", `Vòng ${round}: đề xuất của Proposer có vấn đề (${turn.errors.join("; ")}).`);
          }
          // Without a readable proposal the raw reply is used as is.
          const text = merged ?? raw;
          const parsed = parseProposalOutput(
            text,
            run.targets,
            run.config.autoCreateWorktree,
            runSlug,
            { specMode: effectiveSpecMode, formal: formalOn },
          );
          return { text: raw, value: { raw, text, merged, changes, parsed } };
        },
        ({ parsed }) => ({
          summary: `Round ${round}: ${planWarning ? "(giữ đề xuất trước) " : ""}${summarizeForForum(parsed.summary)} (${parsed.tasks.length} task(s))`,
          verdict: round === 1 ? "PROPOSAL" : "PLAN_READY",
        }),
      );
      lastDebatePostId = proposalPostId;
      state.latestProposalText = proposalText;
      delete state.planUnseenByProposer;
      latestProposal = parsedProposal;

      this.store.mutate(runId, (r) => {
        const msg = r.debateMessages.find((m) => m.id === proposerMsgId);
        if (msg) {
          msg.agentId = proposerSlot.agent.id;
          msg.provider = proposerSlot.providerModel;
          msg.status = "completed";
          msg.verdict = round === 1 ? "PROPOSAL" : "PLAN_READY";
          msg.summary = latestProposal.summary;
          msg.fullText = proposalRaw;
          if (mergedProposal !== undefined) msg.mergedProposalText = mergedProposal;
          msg.finishedAt = new Date().toISOString();
          addDebateTurn(r, "proposer", msg.createdAt, msg.finishedAt);
        }
      });

      // Critic turn
      const isFirstCriticTurn = !state.criticAgent;
      const criticLaunch = this.effectiveLaunch(runId, launches, "critic");
      if (!state.criticAgent) {
        const extras = this.memoryAgentExtras(runId, "critic", memory);
        state.criticAgent = await debateWs.agents.create({
          config: {
            provider: criticLaunch.providerModel,
            ...(criticLaunch.modeId ? { modeId: criticLaunch.modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title: `[ADE Debate] Critic — ${run.title.slice(0, 32)}`,
          labels: extras.labels,
        });
      }
      const criticSlot = { agent: state.criticAgent!, providerModel: criticLaunch.providerModel };

      const criticMsgId = makeId("msg");
      this.store.mutate(runId, (r) => {
        r.debateMessages.push({
          id: criticMsgId,
          round,
          role: "critic",
          agentId: criticSlot.agent.id,
          provider: criticSlot.providerModel,
          title: `Round ${round} — Critic`,
          status: "running",
          summary: "Reviewing proposal...",
          fullText: "",
          createdAt: new Date().toISOString(),
        });
      });

      const criticPrompt = withFastRules(
        "critic",
        buildCriticPrompt({
          round,
          maxRounds: targetEndRound,
          goal: run.goal,
          contextBrief: isFirstCriticTurn ? run.docsContextSummary : undefined,
          proposalText,
          changes: proposalChanges,
          openMinorConcerns,
          specMode: effectiveSpecMode,
          formal: formalOn,
        }),
      );

      const critiquePostId = makeId("post");
      const { text: criticText, parsed: parsedCritique } = await this.forumTurn(
        runId,
        {
          id: critiquePostId,
          threadId: DEBATE_THREAD_ID,
          parentId: proposalPostId,
          authorRole: "critic",
          agentId: criticSlot.agent.id,
          provider: criticSlot.providerModel,
          kind: "critique",
          summary: `Round ${round}: reviewing proposal…`,
        },
        async () => {
          const { text } = await this.runRoleTurnWithFallback(runId, criticSlot, {
            role: "critic",
            counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "proposer").providerModel),
            workspace: debateWs,
            forumThreadId: DEBATE_THREAD_ID,
            handoffContext: () =>
              [
                `Goal: ${run.goal}`,
                run.spec?.markdown.trim()
                  ? `Specification (${run.spec.title}):\n${capSpecMarkdown(run.spec.markdown, 4000)}`
                  : "",
                `Debate round ${round}; you are the Critic reviewing the Proposer's plan.`,
                "The complete proposal under review is included below.",
                state.latestCriticFeedback
                  ? `Previous agent's last critique:\n${state.latestCriticFeedback.slice(0, 3000)}`
                  : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
            recreate: (providerModel, modeId) => {
              const extras = this.memoryAgentExtras(runId, "critic", memory);
              return debateWs.agents.create({
                config: {
                  provider: providerModel,
                  ...(modeId ? { modeId } : {}),
                  ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                },
                title: `[ADE Debate] Critic — ${run.title.slice(0, 32)}`,
                labels: extras.labels,
              });
            },
            signal,
            prompt: criticPrompt,
            onPermissionPause: () =>
              this.store.appendLog(runId, "warn", "Critic paused awaiting permission in Paseo."),
            onRetry: (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Critic turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
            onAgentChange: (agent, providerModel) => {
              state.criticAgent = agent;
              this.store.updateForumPost(runId, critiquePostId, { agentId: agent.id, provider: providerModel });
              this.store.mutate(runId, (r) => {
                const msg = r.debateMessages.find((m) => m.id === criticMsgId);
                if (msg) {
                  msg.agentId = agent.id;
                  msg.provider = providerModel;
                }
              });
            },
          });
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
          msg.agentId = criticSlot.agent.id;
          msg.provider = criticSlot.providerModel;
          msg.status = "completed";
          msg.verdict = verdictToDebateBadge(parsedCritique.verdict);
          msg.summary = parsedCritique.summary;
          msg.fullText = criticText;
          msg.finishedAt = new Date().toISOString();
          addDebateTurn(r, "critic", msg.createdAt, msg.finishedAt);
        }
        if (parsedCritique.minorConcerns.length > 0) r.minorConcerns = parsedCritique.minorConcerns;
        else delete r.minorConcerns;
      });
      const repeated = new Set(parsedCritique.minorConcerns.map((c) => c.text.trim()));
      const settled = openMinorConcerns.filter((c) => !repeated.has(c.text.trim()));
      if (settled.length > 0) {
        this.store.appendLog(
          runId,
          "info",
          `Vòng ${round}: Critic không nêu lại góp ý nhỏ của lượt trước: ${settled.map((c) => c.text).join("; ")}.`,
        );
      }
      openMinorConcerns = parsedCritique.minorConcerns;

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
      // Only the latest proposal is spelled out in full; earlier turns keep their raw (often patch) replies.
      const latestProposerMsg = updatedRun.debateMessages.findLast(
        (m) => m.role === "proposer" && m.status === "completed",
      );
      const transcript = updatedRun.debateMessages
        .map(
          (m) =>
            `### [Round ${m.round} - ${m.role.toUpperCase()} (${m.provider})]\nVerdict: ${m.verdict ?? "N/A"}\n${m === latestProposerMsg ? (m.mergedProposalText ?? m.fullText) : m.fullText}`,
        )
        .join("\n\n---\n\n");

      const synthLaunch = this.effectiveLaunch(runId, launches, "synthesizer");
      const synthExtras = this.memoryAgentExtras(runId, "synthesizer", memory);
      const synthAgent = await debateWs.agents.create({
        config: {
          provider: synthLaunch.providerModel,
          ...(synthLaunch.modeId ? { modeId: synthLaunch.modeId } : {}),
          ...(synthExtras.mcpServers ? { mcpServers: synthExtras.mcpServers } : {}),
        },
        title: `[ADE Debate] Synthesizer — ${run.title.slice(0, 30)}`,
        labels: synthExtras.labels,
      });
      const synthSlot = { agent: synthAgent, providerModel: synthLaunch.providerModel };

      const synthMsgId = makeId("msg");
      this.store.mutate(runId, (r) => {
        r.debateMessages.push({
          id: synthMsgId,
          round: updatedRun.currentRound,
          role: "synthesizer",
          agentId: synthSlot.agent.id,
          provider: synthSlot.providerModel,
          title: "Moderator Synthesis",
          status: "running",
          summary: "Synthesizing final agreed plan...",
          fullText: "",
          createdAt: new Date().toISOString(),
        });
      });

      const synthPostId = makeId("post");
      const baseProposalText = isReadableProposal(state.latestProposalText) ? state.latestProposalText : "";
      const { text: synthText, merged: mergedPlan, parsed: parsedPlan } = await this.forumTurn(
        runId,
        {
          id: synthPostId,
          threadId: DEBATE_THREAD_ID,
          ...(lastDebatePostId ? { parentId: lastDebatePostId } : {}),
          authorRole: "synthesizer",
          agentId: synthSlot.agent.id,
          provider: synthSlot.providerModel,
          kind: "synthesis",
          summary: "Synthesizing final agreed plan…",
        },
        async () => {
          const synthPrompt = withFastRules(
            "synthesizer",
            buildSynthesizerPrompt({
              goal: run.goal,
              debateTranscript: transcript,
              specMode: effectiveSpecMode,
              formal: formalOn,
            }),
          );
          const { text } = await this.runRoleTurnWithFallback(runId, synthSlot, {
            role: "synthesizer",
            counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "critic").providerModel),
            workspace: debateWs,
            forumThreadId: DEBATE_THREAD_ID,
            handoffContext: () =>
              [
                `Goal: ${run.goal}`,
                run.spec?.markdown.trim()
                  ? `Specification (${run.spec.title}):\n${capSpecMarkdown(run.spec.markdown, 4000)}`
                  : "",
                "You are the Synthesizer locking the final agreed plan after the debate.",
                "The complete debate transcript, with the latest proposal in full, is included below.",
              ]
                .filter(Boolean)
                .join("\n\n"),
            recreate: (providerModel, modeId) => {
              const extras = this.memoryAgentExtras(runId, "synthesizer", memory);
              return debateWs.agents.create({
                config: {
                  provider: providerModel,
                  ...(modeId ? { modeId } : {}),
                  ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                },
                title: `[ADE Debate] Synthesizer — ${run.title.slice(0, 30)}`,
                labels: extras.labels,
              });
            },
            signal,
            prompt: synthPrompt,
            onPermissionPause: () =>
              this.store.appendLog(runId, "warn", "Synthesizer paused awaiting permission."),
            onRetry: (attempt, maxAttempts, err) =>
              this.store.appendLog(
                runId,
                "warn",
                `Synthesizer turn failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
              ),
            onAgentChange: (agent, providerModel) => {
              this.store.updateForumPost(runId, synthPostId, { agentId: agent.id, provider: providerModel });
              this.store.mutate(runId, (r) => {
                const msg = r.debateMessages.find((m) => m.id === synthMsgId);
                if (msg) {
                  msg.agentId = agent.id;
                  msg.provider = providerModel;
                }
              });
            },
          });
          const turn = resolveProposalTurn(text, baseProposalText, proposalOptions);
          let merged: string | undefined;
          if (turn.kind !== "invalid") {
            merged = turn.text;
            this.logRemovedUnits(runId, "Synthesizer", turn.changes);
            state.latestProposalText = merged;
            state.planUnseenByProposer = true;
            planWarning = null;
          } else if (baseProposalText) {
            merged = baseProposalText;
            const synthWarning = `Không dùng được bản tổng hợp của Synthesizer (${turn.errors.join("; ")}). Giữ nguyên đề xuất đã ghép gần nhất; hãy kiểm tra các góp ý còn mở trước khi duyệt.`;
            this.store.appendLog(runId, "warn", synthWarning);
            planWarning = [planWarning, synthWarning].filter(Boolean).join("\n\n");
          } else {
            planWarning = `Bản tổng hợp của Synthesizer có vấn đề (${turn.errors.join("; ")}). Hãy kiểm tra kỹ trước khi duyệt.`;
            this.store.appendLog(runId, "warn", planWarning);
          }
          const parsed = parseProposalOutput(
            merged ?? text,
            run.targets,
            run.config.autoCreateWorktree,
            runSlug,
            { specMode: effectiveSpecMode, formal: formalOn },
          );
          return { text, value: { text, merged, parsed } };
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
          msg.agentId = synthSlot.agent.id;
          msg.provider = synthSlot.providerModel;
          msg.status = "completed";
          msg.verdict = "PLAN_READY";
          msg.summary = parsedPlan.summary;
          msg.fullText = synthText;
          if (mergedPlan !== undefined) msg.mergedProposalText = mergedPlan;
          msg.finishedAt = new Date().toISOString();
          addDebateTurn(r, "synthesizer", msg.createdAt, msg.finishedAt);
        }
      });
    }

    await this.finalizePlan({
      runId,
      launches,
      memory,
      signal,
      specMode: effectiveSpecMode,
      formalOn,
      consensus,
      summary: finalSummary,
      tasks: finalTasks,
      spec: finalParsedSpec,
      formalProperties: finalFormalProperties,
      warnings: finalWarnings,
    });
    return planWarning;
  }

  /** Flow of the next debate pass; drops staged progress a classic pass would leave stale. */
  private choosePlanFlow(runId: string, specMode: "embedded" | "off"): "classic" | "staged" {
    const run = this.store.get(runId);
    if (!run) return "classic";
    if (usesStagedFlow(run, specMode)) return "staged";
    if (run.config.planFlow === "staged") {
      this.store.appendLog(
        runId,
        "warn",
        "Đặc tả đang tắt (specMode off) nên không thể phản biện theo từng phần; lượt chạy này dùng luồng cổ điển (classic).",
      );
    }
    if (run.planStages) {
      this.store.mutate(runId, (r) => {
        delete r.planStages;
      });
    }
    return "classic";
  }

  /** One pass of the staged debate: every unfinished or reopened part, then the shared final step. */
  private async runStagedPass(pass: PlanPassInput): Promise<void> {
    const { runId, signal } = pass;
    this.ensureBaseThreads(runId);
    const run = this.store.get(runId);
    if (!run) return;
    const formalOn = run.config.verification?.mode === "antt";
    // After a restart the request of a revision that had not begun is only in `activeRevision`.
    const note = pass.humanFeedbackNote ?? (run.activeRevision?.kind === "plan" ? run.activeRevision.note : undefined);

    let humanReopen: PlanReopen | undefined;
    if (note !== undefined && run.planStages) {
      humanReopen = humanReopenFromNote(note);
    } else if (note !== undefined) {
      // No saved parts to reopen: debate from scratch, with the note as a human reply for the first draft.
      this.store.appendLog(runId, "warn", "Không còn dữ liệu từng phần của kế hoạch; phản biện lại từ đầu kèm góp ý của bạn.");
      this.store.addForumPost(runId, {
        threadId: DEBATE_THREAD_ID,
        authorRole: "human",
        agentId: null,
        kind: "reply",
        summary: summarizeForForum(note),
        body: note,
      });
    }

    this.store.mutate(runId, (r) => {
      r.status = "debating";
      r.consensusReached = false;
      delete r.minorConcerns;
    });

    const lastPostIds = new Map<PlanPieceId, string>();
    const debate = runStagedDebate(
      {
        getRun: () => {
          const current = this.store.get(runId);
          if (!current) throw new Error("Run was deleted.");
          return current;
        },
        // A stopped engine must not write late: the next instance owns the stored run.
        mutate: (fn) => {
          if (!this.disposing) this.store.mutate(runId, fn);
        },
        log: (level, message) => {
          if (!this.disposing) this.store.appendLog(runId, level, message);
        },
        now: () => new Date().toISOString(),
        takeHumanReplies: () => formatHumanReplies(this.store.takeUnconsumedHumanPosts(runId, DEBATE_THREAD_ID)),
        runTurn: (turn, turnSignal) => this.runStagedTurn(pass, turn, turnSignal, lastPostIds),
      },
      {
        formal: formalOn,
        specSeed: run.spec?.markdown.trim() ? { title: run.spec.title, markdown: run.spec.markdown } : null,
        ...(humanReopen ? { humanReopen } : {}),
        signal,
      },
    );
    // The call above saved the note as `pendingReopen` (or it is a forum reply) before its first
    // await, so a restart from here on must not apply it a second time.
    this.store.mutate(runId, (r) => {
      delete r.activeRevision;
    });
    const result = await debate;
    if (signal.aborted) throw new Error("Run canceled.");

    this.store.mutate(runId, (r) => {
      if (r.planStages) r.planStages.unresolved = result.unresolved;
      if (result.minorConcerns.length > 0) r.minorConcerns = result.minorConcerns;
      else delete r.minorConcerns;
    });
    if (result.unresolved.length > 0) {
      this.store.appendLog(runId, "warn", `Kế hoạch còn ${result.unresolved.length} vấn đề chưa giải quyết: ${result.unresolved.join("; ")}`);
    }

    const parsed = parseProposalOutput(
      result.planText,
      run.targets,
      run.config.autoCreateWorktree,
      run.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 14),
      { specMode: pass.specMode, formal: formalOn },
    );
    await this.finalizePlan({ ...pass, ...parsed, formalOn, consensus: result.consensus });
  }

  /** One agent turn of the staged debate. On any failure the agent is archived, which stops its turn. */
  private async runStagedTurn(
    pass: PlanPassInput,
    turn: StagedTurn,
    signal: AbortSignal,
    lastPostIds: Map<PlanPieceId, string>,
  ): Promise<void> {
    const { runId, launches, memory, state } = pass;
    if (signal.aborted) throw new Error("Run canceled.");
    const run = this.store.get(runId);
    if (!run) throw new Error("Run was deleted.");
    const { role, agentKey, round } = turn;
    const { label, postKind, working } = STAGED_ROLES[role];
    const piece = PIECE_LABELS[turn.piece];
    const heading = `${piece} · Vòng ${round}`;
    const slotKey = `${role}:${agentKey}`;
    const workspace = this.paseo.workspaces.ref(
      run.debateWorkspaceId ??
        run.primaryWorkspaceId ??
        firstExecutionTarget(run.targets)?.workspaceId ??
        run.targets[0]!.workspaceId,
    );

    // The "formal" agents keep their own quota override, so a swap there never moves the main agents.
    const overrideKeyOf = (r: StagedTurn["role"]) => (agentKey === "main" ? r : `${r}:${agentKey}`);
    const launchOf = (r: StagedTurn["role"]) => {
      const own = overrideKeyOf(r);
      // Without a mode picked in this process (restart), follow the role's own launch.
      return this.effectiveLaunch(runId, launches, r, this.overrideLaunches.get(runId)?.has(own) ? own : r);
    };

    /** Agents this turn may have left working. */
    let live = new Set<PaseoAgentHandle>();
    const creating = new Set<Promise<PaseoAgentHandle>>();
    const createAgent = async (providerModel: string, modeId: string | undefined): Promise<PaseoAgentHandle> => {
      // A quota swap can get here after the turn was already stopped.
      if (signal.aborted) throw new Error("Run canceled.");
      const extras = this.memoryAgentExtras(runId, role, memory);
      const pending = workspace.agents.create({
        config: {
          provider: providerModel,
          ...(modeId ? { modeId } : {}),
          ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
        },
        title: `[ADE Debate] ${label} — ${piece} — ${run.title.slice(0, 32)}`,
        labels: extras.labels,
      });
      creating.add(pending);
      try {
        const agent = await pending;
        live.add(agent);
        if (signal.aborted) throw new Error("Run canceled.");
        return agent;
      } finally {
        creating.delete(pending);
      }
    };
    const stopAgents = async () => {
      state.stagedSlots.delete(slotKey);
      // An agent still being created exists as soon as the call returns, so wait for it.
      for (const created of await Promise.allSettled(creating)) {
        if (created.status === "fulfilled") live.add(created.value);
      }
      await Promise.all([...live].map((agent) => this.stopStagedAgent(runId, agent, heading)));
    };

    let slot = state.stagedSlots.get(slotKey);
    if (!slot) {
      const launch = launchOf(role);
      try {
        slot = { agent: await createAgent(launch.providerModel, launch.modeId), providerModel: launch.providerModel, used: false };
      } catch (error) {
        await stopAgents();
        throw error;
      }
      state.stagedSlots.set(slotKey, slot);
    }
    const active = slot;
    live.add(active.agent);

    const messageId = makeId("msg");
    const postId = makeId("post");
    const updateMessage = (fn: (message: DebateMessage, r: AdeRun) => void) => {
      if (this.disposing) return;
      this.store.mutate(runId, (r) => {
        const message = r.debateMessages.find((m) => m.id === messageId);
        if (message) fn(message, r);
      });
    };
    this.store.mutate(runId, (r) => {
      r.debateMessages.push({
        id: messageId,
        round,
        role,
        piece: turn.piece,
        agentId: active.agent.id,
        provider: active.providerModel,
        title: `${heading} — ${label}`,
        status: "running",
        summary: `${piece}: ${working}…`,
        fullText: "",
        createdAt: new Date().toISOString(),
      });
    });

    let stopListening = () => {};
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new Error("Run canceled."));
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    });
    aborted.catch(() => {});
    const ask = async (prompt: string, handoffContext: () => string): Promise<string> => {
      const reply = this.runRoleTurnWithFallback(runId, active, {
        role,
        overrideKey: overrideKeyOf(role),
        counterpartProvider: () => this.providerPart(launchOf(role === "critic" ? "proposer" : "critic").providerModel),
        workspace,
        forumThreadId: DEBATE_THREAD_ID,
        handoffContext,
        recreate: createAgent,
        signal,
        prompt,
        onPermissionPause: () =>
          this.store.appendLog(runId, "warn", `${heading}: ${label} đang chờ cấp quyền trong Paseo.`),
        onRetry: (attempt, maxAttempts, err) =>
          this.store.appendLog(
            runId,
            "warn",
            `${heading}: lượt của ${label} bị lỗi (lần ${attempt}/${maxAttempts}): ${err}. Đang thử lại...`,
          ),
        onAgentChange: (agent, providerModel) => {
          live = new Set([agent]);
          this.store.updateForumPost(runId, postId, { agentId: agent.id, provider: providerModel });
          updateMessage((message) => {
            message.agentId = agent.id;
            message.provider = providerModel;
          });
        },
      });
      const { text } = await Promise.race([reply, aborted]);
      if (signal.aborted) throw new Error("Run canceled.");
      return text;
    };

    const parentId = lastPostIds.get(turn.piece);
    lastPostIds.set(turn.piece, postId);
    try {
      const { raw, outcome } = await this.forumTurn(
        runId,
        {
          id: postId,
          threadId: DEBATE_THREAD_ID,
          ...(parentId ? { parentId } : {}),
          authorRole: role,
          agentId: active.agent.id,
          provider: active.providerModel,
          kind: postKind,
          summary: `${heading}: ${working}…`,
        },
        async () => {
          try {
            let text = await ask(turn.prompt(!active.used), turn.handoff);
            active.used = true;
            let result = turn.interpret(text, 1);
            if (result.retryPrompt !== undefined) {
              const rejected = text;
              text = await ask(result.retryPrompt, () =>
                [turn.handoff(), `The reply you intended (ADE could not use it):\n${rejected}`]
                  .filter((part) => part.trim())
                  .join("\n\n"),
              );
              result = turn.interpret(text, 2);
            }
            return { text, value: { raw: text, outcome: result } };
          } catch (error) {
            await stopAgents();
            throw error;
          }
        },
        ({ outcome: result }) => ({
          summary: `${heading}: ${summarizeForForum(result.summary)}`,
          verdict: result.verdict,
        }),
      );
      updateMessage((message, r) => {
        message.agentId = active.agent.id;
        message.provider = active.providerModel;
        message.status = "completed";
        message.verdict = outcome.verdict;
        message.summary = outcome.summary;
        message.fullText = raw;
        if (outcome.mergedProposalText !== undefined) message.mergedProposalText = outcome.mergedProposalText;
        message.finishedAt = new Date().toISOString();
        addDebateTurn(r, role, message.createdAt, message.finishedAt);
      });
    } catch (error) {
      updateMessage((message) => {
        message.status = "failed";
        message.verdict = "ERROR";
        message.summary = signal.aborted
          ? "Đã dừng lượt này."
          : `Lỗi: ${error instanceof Error ? error.message : String(error)}`;
        message.finishedAt = new Date().toISOString();
      });
      throw error;
    } finally {
      stopListening();
    }
  }

  /** The SDK has no "interrupt": archiving the agent is what ends a running turn. */
  private async stopStagedAgent(runId: string, agent: PaseoAgentHandle, heading: string): Promise<void> {
    const archive = (agent as { archive?: () => Promise<unknown> }).archive;
    if (typeof archive !== "function") return;
    try {
      await archive.call(agent);
    } catch (error) {
      if (this.disposing) return;
      const message = error instanceof Error ? error.message : String(error);
      this.store.appendLog(runId, "warn", `${heading}: không dừng được agent ${agent.id}: ${message}.`);
    }
  }

  /** Last step of both debate flows: spec gate, formal plan, then the agreed plan is written to the run. */
  private async finalizePlan(
    input: Pick<ReturnType<typeof parseProposalOutput>, "summary" | "tasks" | "spec" | "formalProperties" | "warnings"> &
      Pick<PlanPassInput, "runId" | "launches" | "memory" | "signal" | "specMode"> & {
        formalOn: boolean;
        consensus: boolean;
      },
  ): Promise<void> {
    const { runId, launches, memory, signal, formalOn } = input;
    for (const warning of input.warnings) {
      this.store.appendLog(runId, "warn", warning);
    }

    // AnTT spec gate: a read-only formalizer turns the agreed properties into holed
    // `Spec.antt` statements (signatures + requiredModule) before the plan gate locks them.
    let gatedProperties = input.formalProperties;
    if (formalOn && input.formalProperties.length > 0) {
      const gated = await this.runFormalSpecGate({
        runId,
        properties: input.formalProperties,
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

    const formalPlan = formalOn ? await this.planFormal(runId, input.tasks, gatedProperties) : null;

    let persistedSpecInfo: { title: string; version: number; length: number } | null = null;
    this.store.mutate(runId, (r) => {
      r.consensusReached = input.consensus;
      r.agreedPlanSummary = input.summary;
      r.tasksPlan = formalPlan ? formalPlan.tasks : input.tasks;
      r.formal = formalPlan ? formalPlan.state : null;
      if (input.specMode !== "off" && input.spec) {
        const now = new Date().toISOString();
        const hadExistingSpec = Boolean(r.spec);
        r.spec = {
          id: r.spec?.id ?? makeId("spec"),
          title: input.spec.title || r.spec?.title || `${r.title} Spec`,
          markdown: input.spec.markdown,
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
    // Code of a run from before timings existed started at an unknown time: record nothing.
    const codeAlreadyStarted = run.executions.some(
      (ex) => ex.executorAgentId && run.tasksPlan.find((t) => t.id === ex.taskId)?.kind !== "formal",
    );
    if (codeAlreadyStarted && !run.timings?.firstCodeStartedAt) this.unknownFirstCode.add(runId);

    this.store.mutate(runId, (r) => {
      r.status = "executing";
      if (!resume && (r.executions.length === 0 || !revisionNote)) {
        r.executions = r.tasksPlan.map((task) => ({
          taskId: task.id,
          title: task.title,
          description: task.description,
          targetCwd: task.targetCwd,
          sourceWorkspaceId: task.targetWorkspaceId,
          // Fast mode ignores the branch of the plan: the shared worktree sets its own.
          ...(isFast(r) ? {} : { branchName: task.branchName }),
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
    const fast = isFast(run);
    // Agents outlive ADE: one may still be editing the worktree the others are about to use.
    if (fast && resume) await this.stopLeftoverAgents(runId, () => true);
    if (fast && revisionNote) {
      // One executor applies the note in the review phase: finished tasks share a worktree, so
      // sending it to all of them would make them edit the same files at once.
      for (const ex of this.store.get(runId)?.executions ?? []) {
        if (ex.status !== "completed") continue;
        pendingTaskIds.delete(ex.taskId);
        if (ex.lastExecutorOutput) completedOutputs.set(ex.taskId, ex.lastExecutorOutput);
      }
    }
    const codeStartedAt = pendingTaskIds.size > 0 ? new Date().toISOString() : null;

    const planTaskIds = new Set(tasks.map((t) => t.id));
    const isFormalTaskId = (id: string) => id === FORMAL_TASK_ID || tasks.find((t) => t.id === id)?.kind === "formal";

    const markTaskSkipped = (task: WorkspaceTaskPlan, reason: string) => {
      pendingTaskIds.delete(task.id);
      this.store.mutate(runId, (r) => {
        const ex = r.executions.find((e) => e.taskId === task.id);
        if (ex) {
          ex.status = "skipped";
          ex.error = reason;
          ex.updatedAt = new Date().toISOString();
        }
      });
      this.store.appendLog(runId, "warn", `Task "${task.title}" skipped: ${reason}.`);
      const threadId = forumThreadIdForTask(task.id);
      this.store.ensureForumThread(runId, { id: threadId, kind: "task", taskId: task.id, title: task.title });
      this.store.addForumPost(runId, {
        threadId,
        authorRole: "system",
        agentId: null,
        kind: "status",
        summary: `Task skipped: ${reason}`,
        body: `Task "${task.title}" was skipped because ${reason}.`,
      });
    };

    while (pendingTaskIds.size > 0 || inFlightPromises.size > 0) {
      if (signal.aborted) throw new Error("Run canceled.");

      // A task may start only when every dependency completed — or failed as a
      // formal-model task (checklist item 12). Once all of a pending task's
      // dependencies are finished but the rule rejects it, the task is skipped
      // without an agent turn; skipping cascades because a skipped dependency is
      // finished but never "completed". Dependencies outside the plan (e.g. a
      // task deselected at the plan gate) never blocked scheduling and still don't.
      for (;;) {
        const exStatus = new Map(
          (this.store.get(runId)?.executions ?? []).map((e) => [e.taskId, e.status] as const),
        );
        const depFinished = (dep: string) => !pendingTaskIds.has(dep) && !inFlightPromises.has(dep);
        const depState = (dep: string): TaskDependencyState | null =>
          planTaskIds.has(dep) ? { status: exStatus.get(dep) ?? "pending", formal: isFormalTaskId(dep) } : null;
        const skippable = tasks.find((t) => {
          if (!pendingTaskIds.has(t.id) || !t.dependsOn.every(depFinished)) return false;
          return !mayStartTask(t.dependsOn.map(depState).filter((s): s is TaskDependencyState => s !== null));
        });
        if (!skippable) break;
        const unmet = skippable.dependsOn.find((dep) => {
          const st = depState(dep);
          return st !== null && !(st.status === "completed" || (st.status === "failed" && st.formal === true));
        });
        markTaskSkipped(skippable, `dependency ${unmet ?? "?"} did not complete`);
      }

      const readyTasks = tasks.filter(
        (t) =>
          pendingTaskIds.has(t.id) &&
          t.dependsOn.every((dep) => !pendingTaskIds.has(dep) && !inFlightPromises.has(dep)),
      );

      // Nothing can start and nothing is in flight: the remaining tasks are stuck
      // in a dependency cycle. Skip them instead of running them in a broken order.
      if (readyTasks.length === 0 && inFlightPromises.size === 0 && pendingTaskIds.size > 0) {
        for (const t of tasks) {
          if (pendingTaskIds.has(t.id)) markTaskSkipped(t, "dependency cycle or unmet dependency");
        }
        continue;
      }

      const availableSlots = Number.isFinite(concurrencyLimit)
        ? Math.max(0, concurrencyLimit - inFlightPromises.size)
        : readyTasks.length;

      const toStart: WorkspaceTaskPlan[] = [];
      const busy = tasks.filter((t) => inFlightPromises.has(t.id));
      for (const task of readyTasks) {
        if (toStart.length >= availableSlots) break;
        // A shared worktree: a task waits until nobody else may edit its files.
        if (fast && [...busy, ...toStart].some((other) => tasksConflict(task, other))) continue;
        toStart.push(task);
      }

      if (scalingMode === "auto") {
        // Auto-scale: the pool grows to cover every task that can run in parallel, bounded by the cap.
        const startable = fast ? toStart.length : readyTasks.length;
        const poolTarget = Math.min(concurrencyLimit, startable + inFlightPromises.size);
        if (poolTarget !== lastPoolTarget && poolTarget > 0) {
          const message = `Auto-scaled worker pool to ${poolTarget} (ready=${startable}, running=${inFlightPromises.size}, cap=${concurrencyLimit}).`;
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
        const isProof = task.kind === "formal";
        if (isProof) this.store.mutate(runId, (r) => markProof(r, "started", new Date().toISOString()));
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
          if (isProof) this.store.mutate(runId, (r) => markProof(r, "finished", new Date().toISOString()));
          inFlightPromises.delete(task.id);
        });
        inFlightPromises.set(task.id, promise);
      }

      if (inFlightPromises.size > 0) {
        await Promise.race(inFlightPromises.values());
      }
    }
    if (fast) {
      if (signal.aborted) throw new Error("Run canceled.");
      if (codeStartedAt) this.store.mutate(runId, (r) => addFastTime(r, "codeMs", codeStartedAt, new Date().toISOString()));
      // A task that ran out of time failed, but its agent may still be at work.
      await this.stopLeftoverAgents(runId, (ex) => ex.status === "failed");
      if (signal.aborted) throw new Error("Run canceled.");
      await this.runFastReviewPhase({ runId, launches, memory, gateContexts, revisionNote, signal });
    }
  }

  /**
   * The one worktree every task of `target` shares, or null when they work in the target itself.
   * Throws when it cannot be created.
   */
  private async fastWorktree(
    runId: string,
    target: WorkspaceTargetInput,
  ): Promise<Pick<SharedWorktree, "workspace" | "cwd"> | null> {
    const run = this.store.get(runId);
    if (!run || !target.isGit || !run.config.autoCreateWorktree) return null;
    const known = run.executions.find((ex) => ex.targetCwd === target.cwd && ex.isWorktree && ex.executionWorkspaceId && ex.executionCwd);
    if (known) return { workspace: this.paseo.workspaces.ref(known.executionWorkspaceId!), cwd: known.executionCwd! };
    const branchPrefix = `ade/${runShortId(runId)}-`;
    // A queued job usually got a worktree of its own, but falls back to the user's checkout.
    if (run.createdWorkspaceIds?.includes(target.workspaceId) && (await isRunWorktree(target.cwd, branchPrefix))) return null;

    const key = `${runId}\u0000${target.cwd}`;
    const pending = this.fastWorktrees.get(key);
    if (pending) return pending;
    const position = run.targets.findIndex((t) => t.cwd === target.cwd) + 1;
    const created = createSharedWorktree(this.paseo, {
      title: `[ADE] ${run.title.slice(0, 40)}`,
      targetCwd: target.cwd,
      branchName: `${branchPrefix}fast-${position}`,
      onRetry: (message) => this.store.appendLog(runId, "warn", message),
    }).then((shared) => {
      // Saved for every task at once, so a restart finds the worktree again.
      this.store.mutate(runId, (r) => {
        for (const ex of r.executions) {
          if (ex.targetCwd !== target.cwd || ex.executionWorkspaceId || ex.taskId === FORMAL_TASK_ID) continue;
          ex.executionWorkspaceId = shared.workspace.id;
          ex.executionCwd = shared.cwd;
          ex.isWorktree = true;
          ex.branchName = shared.branchName;
        }
      });
      this.store.appendLog(runId, "info", `Đã tạo worktree chung "${shared.branchName}" tại ${shared.cwd} cho các task.`);
      return shared;
    });
    this.fastWorktrees.set(key, created);
    created.catch(() => this.fastWorktrees.delete(key));
    return created;
  }

  /** Fast mode: nobody but the agents started from here on may edit the shared worktrees. */
  private async stopLeftoverAgents(runId: string, applies: (ex: WorkspaceTaskExecution) => boolean): Promise<void> {
    const executions = (this.store.get(runId)?.executions ?? []).filter(applies);
    const ids = new Set(executions.flatMap((ex) => [ex.executorAgentId, ex.reviewerAgentId]).filter((id) => id !== undefined));
    await Promise.all(
      [...ids].map(async (id) => {
        const outcome = await stopLeftoverTurn(this.paseo.agents.ref(id)).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!this.disposing) this.store.appendLog(runId, "warn", `Không dừng được agent cũ ${id}: ${message}. Sẽ dùng agent mới.`);
          return "gone" as const;
        });
        if (outcome === "idle" || this.disposing) return;
        this.store.mutate(runId, (r) => {
          for (const ex of r.executions) {
            // Without an id the next turn creates a new agent.
            if (outcome === "gone" && ex.executorAgentId === id) delete ex.executorAgentId;
            if (outcome === "gone" && ex.reviewerAgentId === id) delete ex.reviewerAgentId;
          }
        });
        this.store.appendLog(runId, "info", `Đã dừng lượt còn chạy dở của agent ${id}.`);
      }),
    );
  }

  /** Fast mode: one review per shared worktree, after every task has finished. */
  private async runFastReviewPhase(input: {
    runId: string;
    launches: RoleLaunches;
    memory: ResolvedMemoryConfig;
    gateContexts: Map<string, TaskGateContext>;
    revisionNote: string | undefined;
    signal: AbortSignal;
  }): Promise<void> {
    const { runId, signal } = input;
    const run = this.store.get(runId);
    if (!run) return;
    const entries = run.tasksPlan
      .filter((plan) => plan.kind !== "formal")
      .map((plan) => ({ plan, ex: run.executions.find((e) => e.taskId === plan.id) }));
    const groups = new Map<string, { workspaceId: string; entries: typeof entries }>();
    for (const entry of entries) {
      const { ex } = entry;
      if (ex?.status !== "completed" || !ex.executionCwd || !ex.executionWorkspaceId) continue;
      if (!groups.has(ex.executionCwd)) groups.set(ex.executionCwd, { workspaceId: ex.executionWorkspaceId, entries: [] });
    }
    if (groups.size === 0) {
      this.store.mutate(runId, (r) => {
        delete r.fastReview;
      });
      return;
    }
    for (const entry of entries) {
      // A task that never got a workspace is reported to the reviewer of its target's worktree.
      const sibling = entries.find((e) => e.plan.targetCwd === entry.plan.targetCwd && e.ex?.executionCwd && groups.has(e.ex.executionCwd));
      const own = entry.ex?.executionCwd ? groups.get(entry.ex.executionCwd) : undefined;
      const group = own ?? groups.get(sibling?.ex?.executionCwd ?? "") ?? [...groups.values()][0]!;
      group.entries.push(entry);
    }

    const states = new Map<string, Pick<FastReviewState, "status" | "issues">>(
      [...groups.keys()].map((cwd) => [cwd, { status: "reviewing", issues: [] }]),
    );
    const publish = () => {
      if (this.disposing) return;
      this.store.mutate(runId, (r) => {
        r.fastReview = { ...mergeFastReviews([...states.values()]), updatedAt: new Date().toISOString() };
      });
    };
    // Verdicts of an earlier pass say nothing about the work as it is now.
    this.store.mutate(runId, (r) => {
      for (const ex of r.executions) if (ex.taskId !== FORMAL_TASK_ID) delete ex.lastReviewVerdict;
    });
    publish();
    this.ensureBaseThreads(runId);

    const startedAt = new Date().toISOString();
    const roots = await Promise.all([...groups.keys()].map((cwd) => treeRoot(cwd)));
    const reviews: Promise<unknown>[] = [];
    const outcomes = await Promise.allSettled(
      [...groups].map(([cwd, group], index) => {
        // Targets of one tree (a repo and its subdirectory) take turns: their fixes could meet.
        const before = reviews.filter((_, earlier) => sameTree(roots[earlier]!, roots[index]!));
        const review = (async () => {
          await Promise.allSettled(before);
          const result = await this.reviewFastWorktree({
            ...input,
            cwd,
            ...group,
            onState: (status, issues) => {
              states.set(cwd, { status, issues });
              publish();
            },
          });
          return { group, result };
        })();
        reviews.push(review);
        return review;
      }),
    );
    if (signal.aborted) throw new Error("Run canceled.");
    const failed = outcomes.find((outcome) => outcome.status === "rejected");
    if (failed) throw failed.reason;
    this.store.mutate(runId, (r) => {
      addFastTime(r, "fastReviewMs", startedAt, new Date().toISOString());
      for (const outcome of outcomes) {
        if (outcome.status !== "fulfilled") continue;
        const { group, result } = outcome.value;
        const shared = result.openIssues.some((issue) => !issue.taskId);
        for (const { plan } of group.entries) {
          const ex = r.executions.find((e) => e.taskId === plan.id);
          if (!ex || ex.status !== "completed") continue;
          const own = result.openIssues.filter((issue) => !issue.taskId || issue.taskId === plan.id);
          ex.openIssues = own.length;
          if (run.config.maxReviewCycles === 0) continue;
          ex.lastReviewVerdict = shared || own.length > 0 ? "CHANGES_REQUESTED" : "APPROVED";
          ex.lastReviewOutput = result.reviewText;
        }
      }
    });
    const summary = fastRunSummary(this.store.get(runId)?.timings);
    if (summary) this.store.appendLog(runId, "info", summary);
  }

  /** What the reviewer of a shared worktree is told about the proved model. */
  private async fastFormalReview(
    runId: string,
    cwd: string,
    linked: readonly { plan: WorkspaceTaskPlan; properties: readonly FormalPropertyState[] }[],
  ): Promise<NonNullable<FastReviewInput["formal"]>> {
    const formal = this.store.get(runId)!.formal!;
    const { formalDir } = await this.anttConfigFor(runId, formal);
    const properties = [...new Map(linked.flatMap((entry) => entry.properties).map((p) => [p.id, p])).values()];
    const section = [
      buildFormalReviewerSection({ formalRoot: formal.root, properties, conformanceMode: formal.conformanceMode }),
      `The other files in ${formal.root} are the locked model of ADE's prover: they need no owner.`,
      ...(formal.conformanceMode === "review"
        ? []
        : [
            "Manifests:",
            ...linked.map(
              ({ plan, properties: own }) =>
                `- ${plan.id} (${own.map((p) => p.id).join(", ")}): \`${conformanceManifestPath(cwd, formalDir, plan.id)}\``,
            ),
          ]),
    ].join("\n");
    return { propertyIds: properties.map((p) => p.id), section };
  }

  /** Connects the review of one shared worktree to its agents, gates and forum. */
  private async reviewFastWorktree(input: {
    runId: string;
    launches: RoleLaunches;
    memory: ResolvedMemoryConfig;
    gateContexts: Map<string, TaskGateContext>;
    revisionNote: string | undefined;
    signal: AbortSignal;
    cwd: string;
    workspaceId: string;
    entries: { plan: WorkspaceTaskPlan; ex: WorkspaceTaskExecution | undefined }[];
    onState: (status: FastReviewState["status"], issues: string[]) => void;
  }): Promise<FastReviewResult> {
    const { runId, launches, memory, gateContexts, revisionNote, signal, cwd, entries } = input;
    const run = this.store.get(runId)!;
    const workspace = this.paseo.workspaces.ref(input.workspaceId);
    const spec =
      (run.config.specMode ?? "embedded") !== "off" && run.spec?.markdown.trim()
        ? { title: run.spec.title, markdown: run.spec.markdown }
        : null;
    // Always the same task, so a later pass replaces the gate results of an earlier one.
    const gateTask = entries[0]!.plan;
    const gateContext = gateContexts.get(gateTask.id);
    const updateExecutions = (taskIds: readonly string[], fn: (ex: WorkspaceTaskExecution) => void) => {
      if (this.disposing) return;
      this.store.mutate(runId, (r) => {
        for (const ex of r.executions) {
          if (!taskIds.includes(ex.taskId)) continue;
          fn(ex);
          ex.updatedAt = new Date().toISOString();
        }
      });
    };
    const completedIds = entries.filter(({ ex }) => ex?.status === "completed").map(({ plan }) => plan.id);
    const context = [
      `Goal: ${run.goal}`,
      spec ? `Specification (${spec.title}):\n${capSpecMarkdown(spec.markdown, 4000)}` : "",
    ].filter(Boolean);
    const createAgent = (role: "executor" | "reviewer", title: string, extraLabels: Record<string, string>) =>
      (providerModel: string, modeId: string | undefined) => {
        const extras = this.memoryAgentExtras(runId, role, memory, extraLabels);
        return workspace.agents.create({
          config: {
            provider: providerModel,
            ...(modeId ? { modeId } : {}),
            ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
          },
          title,
          labels: extras.labels,
        });
      };

    let reviewer: { agent: PaseoAgentHandle; providerModel: string } | undefined;
    const createReviewer = createAgent("reviewer", `[ADE Review] ${run.title.slice(0, 34)}`, {});
    /** Registered on every task: the permission hooks find the run of an agent through its executions. */
    const registerReviewer = (agent: PaseoAgentHandle, providerModel: string) =>
      updateExecutions(completedIds, (ex) => {
        ex.reviewerAgentId = agent.id;
        ex.reviewerProvider = providerModel;
      });
    let reviewPostId: string | undefined;
    const linked = entries
      .filter(({ ex }) => ex?.status === "completed")
      .map(({ plan }) => ({ plan, properties: this.linkedProvedProperties(runId, plan) }))
      .filter(({ properties }) => properties.length > 0);
    const formal = linked.length > 0 ? await this.fastFormalReview(runId, cwd, linked) : undefined;

    const result = await runFastReview(
      {
        log: (level, message) => {
          if (!this.disposing) this.store.appendLog(runId, level, message);
        },
        onState: input.onState,
        review: async (kind, prompt) => {
          if (!reviewer) {
            const launch = this.effectiveLaunch(runId, launches, "reviewer");
            reviewer = { agent: await createReviewer(launch.providerModel, launch.modeId), providerModel: launch.providerModel };
            registerReviewer(reviewer.agent, reviewer.providerModel);
          }
          const slot = reviewer;
          const label = kind === "review" ? "Review chung" : "Xác nhận sau khi sửa";
          const postId = makeId("post");
          const parentId = reviewPostId;
          reviewPostId = postId;
          updateExecutions(completedIds, (ex) => {
            ex.reviewCycles = kind === "review" ? 1 : 2;
          });
          return this.forumTurn(
            runId,
            {
              id: postId,
              threadId: GENERAL_THREAD_ID,
              ...(parentId ? { parentId } : {}),
              authorRole: "reviewer",
              agentId: slot.agent.id,
              provider: slot.providerModel,
              kind: "review",
              summary: `${label}: đang kiểm tra ${completedIds.length} task…`,
            },
            async () => {
              const { text } = await this.runRoleTurnWithFallback(runId, slot, {
                role: "reviewer",
                counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "executor").providerModel),
                workspace,
                forumThreadId: GENERAL_THREAD_ID,
                handoffContext: () => [...context, `You review the whole job in ${cwd}.`].join("\n\n"),
                recreate: createReviewer,
                signal,
                prompt,
                onPermissionPause: () => this.store.appendLog(runId, "warn", `${label}: Reviewer đang chờ cấp quyền trong Paseo.`),
                onRetry: (attempt, maxAttempts, err) =>
                  this.store.appendLog(runId, "warn", `${label}: lượt của Reviewer bị lỗi (lần ${attempt}/${maxAttempts}): ${err}. Đang thử lại...`),
                onAgentChange: (agent, providerModel) => {
                  this.store.updateForumPost(runId, postId, { agentId: agent.id, provider: providerModel });
                  registerReviewer(agent, providerModel);
                },
              });
              return { text, value: text };
            },
            (text) => {
              const { verdict, summary } = parseReviewOutput(text);
              return { summary: `${label}: ${verdict} — ${summarizeForForum(summary, 220)}`, verdict };
            },
          );
        },
        fix: async (taskId, prompt) => {
          const { plan, ex } = entries.find((entry) => entry.plan.id === taskId)!;
          const threadId = forumThreadIdForTask(taskId);
          const current = this.store.get(runId)?.executions.find((e) => e.taskId === taskId) ?? ex!;
          const launch = this.effectiveLaunch(runId, launches, "executor");
          const createExecutor = createAgent("executor", `[ADE Exec] ${plan.title.slice(0, 36)}`, { "ade/task": taskId });
          const registerExecutor = (agent: PaseoAgentHandle, providerModel: string) =>
            updateExecutions([taskId], (e) => {
              e.executorAgentId = agent.id;
              e.executorProvider = providerModel;
            });
          let slot: { agent: PaseoAgentHandle; providerModel: string };
          let fullPrompt = prompt;
          if (current.executorAgentId) {
            slot = { agent: this.paseo.agents.ref(current.executorAgentId), providerModel: current.executorProvider ?? launch.providerModel };
          } else {
            slot = { agent: await createExecutor(launch.providerModel, launch.modeId), providerModel: launch.providerModel };
            registerExecutor(slot.agent, slot.providerModel);
            fullPrompt = [
              `You take over task ${plan.id}: ${plan.title}. Another agent did it; its changes are in ${cwd}.`,
              plan.description,
              plan.acceptanceCriteria.length > 0 ? `Acceptance criteria:\n${plan.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}` : "",
              current.lastExecutorOutput ? `Its last report:\n${current.lastExecutorOutput.slice(0, 4000)}` : "",
              prompt,
            ]
              .filter(Boolean)
              .join("\n\n");
          }
          const humanReplies = formatHumanReplies(this.store.takeUnconsumedHumanPosts(runId, threadId));
          const postId = makeId("post");
          const output = await this.forumTurn(
            runId,
            {
              id: postId,
              threadId,
              authorRole: "executor",
              agentId: slot.agent.id,
              provider: slot.providerModel,
              kind: "fix",
              summary: "Đang sửa theo review chung…",
            },
            async () => {
              const { text } = await this.runRoleTurnWithFallback(runId, slot, {
                role: "executor",
                counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "reviewer").providerModel),
                workspace,
                forumThreadId: threadId,
                executorNote: true,
                handoffContext: () =>
                  [
                    ...context,
                    `Task: ${plan.title} (${plan.id}) — fixing the findings of the whole-job review`,
                    current.lastExecutorOutput ? `Previous agent's last output:\n${current.lastExecutorOutput.slice(0, 4000)}` : "",
                  ]
                    .filter(Boolean)
                    .join("\n\n"),
                recreate: createExecutor,
                signal,
                prompt: humanReplies ? `${fullPrompt}\n\n${humanReplies}` : fullPrompt,
                onPermissionPause: () => this.store.appendLog(runId, "warn", `Executor của "${plan.title}" đang chờ cấp quyền khi sửa.`),
                onRetry: (attempt, maxAttempts, err) =>
                  this.store.appendLog(runId, "warn", `Lượt sửa của "${plan.title}" bị lỗi (lần ${attempt}/${maxAttempts}): ${err}. Đang thử lại...`),
                onAgentChange: (agent, providerModel) => {
                  this.store.updateForumPost(runId, postId, { agentId: agent.id, provider: providerModel });
                  registerExecutor(agent, providerModel);
                },
              });
              return { text, value: text };
            },
            (text) => ({ summary: summarizeForForum(text, 260) }),
          ).catch(async (error: unknown) => {
            // It may only have run out of time: the next turns must have the worktree to themselves.
            if (!signal.aborted) await this.stopLeftoverAgents(runId, (e) => e.taskId === taskId);
            throw error;
          });
          const diff = ownedDiff(await collectGitDiff(cwd, true), plan);
          updateExecutions([taskId], (e) => {
            if (output.trim()) e.lastExecutorOutput = output;
            e.diffStat = diff.diffStat;
            e.diffFiles = diff.diffFiles;
          });
          return output;
        },
        runGates: async () => {
          if (!gateContext) return [];
          const { issues } = await runTaskQualityGates(this.store, { runId, task: gateTask, executionCwd: cwd, gateContext, signal });
          return issues;
        },
        checkConformance: async (verdicts) => {
          const found: FastReviewIssue[] = [];
          // One after another: the test commands share the worktree.
          for (const { plan, properties } of linked) {
            const issues = await this.checkTaskConformance({
              runId,
              task: plan,
              executionCwd: cwd,
              properties,
              ...(verdicts ? { reviewerConformance: verdicts } : {}),
              reviewerApproved: verdicts !== null,
              threadId: forumThreadIdForTask(plan.id),
              signal,
            });
            found.push(...issues.map((issue) => ({ text: `Độ khớp mã: ${issue}`, taskId: plan.id })));
          }
          return found;
        },
        diff: () => collectGitDiff(cwd, true),
      },
      {
        goal: run.goal,
        planSummary: run.agreedPlanSummary,
        spec,
        cwd,
        tasks: entries.map(({ plan, ex }) => ({
          plan,
          completed: ex?.status === "completed",
          output: ex?.lastExecutorOutput ?? ex?.error ?? "",
        })),
        minorConcerns: run.minorConcerns ?? [],
        gateRunsTests: Boolean(gateContext?.e2e),
        reviewEnabled: run.config.maxReviewCycles > 0,
        ...(formal ? { formal } : {}),
        ...(revisionNote ? { revisionNote, earlierNotes: earlierRevisionNotes(run) } : {}),
        signal,
      },
    );
    // Fixes cross file borders, and other runs look for conflicts in these lists.
    const diff = await collectGitDiff(cwd, true);
    if (diff.diffFiles.length > 0) {
      const plans = entries.map(({ plan }) => plan);
      const extra = diff.diffFiles.filter((line) => unownedFiles([line], plans).length > 0);
      for (const id of completedIds) {
        const own = ownedDiff(diff, entries.find(({ plan }) => plan.id === id)!.plan);
        // The last task also lists the files nobody owns.
        const files = id === completedIds.at(-1) ? [...new Set([...own.diffFiles, ...extra])] : own.diffFiles;
        updateExecutions([id], (e) => {
          e.diffStat = own.diffStat;
          e.diffFiles = files;
        });
      }
    }
    return result;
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
    const fast = isFast(run);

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
      } else if (fast) {
        updateTask((ex) => {
          ex.status = "creating_worktree";
        });
        const shared = await this.fastWorktree(runId, target);
        if (shared) {
          execWorkspace = shared.workspace;
          executionCwd = shared.cwd;
          isWorktree = true;
        }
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
      });

      const execLaunch = this.effectiveLaunch(runId, launches, "executor");
      let executorAgent: PaseoAgentHandle;
      // A resumed executor keeps the provider it was actually created with; the run-level
      // override may name a different model than this task's agent.
      let executorProviderModel: string;
      if (existingExec?.executorAgentId) {
        executorAgent = this.paseo.agents.ref(existingExec.executorAgentId);
        executorProviderModel = existingExec.executorProvider ?? execLaunch.providerModel;
      } else {
        const execExtras = this.memoryAgentExtras(runId, "executor", memory, {
          "ade/task": task.id,
        });
        executorAgent = await execWorkspace.agents.create({
          config: {
            provider: execLaunch.providerModel,
            ...(execLaunch.modeId ? { modeId: execLaunch.modeId } : {}),
            ...(execExtras.mcpServers ? { mcpServers: execExtras.mcpServers } : {}),
          },
          title: `[ADE Exec] ${task.title.slice(0, 36)}`,
          labels: execExtras.labels,
        });
        executorProviderModel = execLaunch.providerModel;
      }

      updateTask((ex) => {
        ex.executorAgentId = executorAgent.id;
        ex.executorProvider = executorProviderModel;
      });
      const executorSlot = { agent: executorAgent, providerModel: executorProviderModel };
      const reviewerLaunch = this.effectiveLaunch(runId, launches, "reviewer");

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
        if (fast && formalState.conformanceMode !== "review") {
          formalExecSection += `\nPut the property tests in a test file you own. If you own none that fits, create one with \`${task.id}\` in its name and mention it in your report.`;
        }
      }
      const formalReviewSection = formalState
        ? buildFormalReviewerSection({
            formalRoot: formalState.root,
            properties: formalProps,
            conformanceMode: formalState.conformanceMode,
          })
        : "";

      // A final-gate revision also reaches tasks that never finished (failed, or skipped behind a
      // failed one). They need their whole assignment, not only the reviewer's note.
      const revisingFinishedTask = Boolean(revisionNote) && existingExec?.status === "completed";
      const neverStarted = !existingExec?.executorAgentId;
      const corePrompt = revisingFinishedTask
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
            // In fast mode the gate runs once for the whole job, and its tests belong to one task.
            e2eGate: Boolean(gateContext?.e2e) && !fast,
          }) + (resumeNote ? `\n\n## Resumed After A Restart\n${resumeNote}` : "") +
          (revisionNote
            ? `\n\n## Human Reviewer Note\n${revisionNote}${
                neverStarted
                  ? ""
                  : "\n\nAn earlier attempt at this task may not have finished. Inspect `git status` / `git diff` first, keep work that is correct, and complete everything that is still missing."
              }`
            : "");
      const minorSection = minorConcernsPromptSection(run.minorConcerns, task, run.tasksPlan);
      const fastSection = fast ? fastExecutorSection(task, run.tasksPlan.filter((t) => t.id !== task.id)) : "";
      const basePrompt = [corePrompt, minorSection, formalExecSection, fastSection].filter(Boolean).join("\n\n");

      // Revisions of started tasks run as a single part; otherwise execute the planned parts in order.
      const parts = revisionNote && !neverStarted
        ? [{ id: "revision", title: "Revision", description: revisionNote }]
        : resolveTaskParts(fast ? { title: task.title, description: task.description } : task);
      // Fast mode reviews the whole job once, after the last task (runFastReviewPhase).
      const reviewsEnabled = !fast && run.config.maxReviewCycles > 0;
      const openIssues: string[] = [];
      const partReviews: Promise<void>[] = [];
      let reviewChain: Promise<void> = Promise.resolve();
      let reviewerAgent: PaseoAgentHandle | undefined = existingExec?.reviewerAgentId
        ? this.paseo.agents.ref(existingExec.reviewerAgentId)
        : undefined;
      // The reviewer slot must name the model the agent was actually created with —
      // a resumed reviewer or a post-swap agent can differ from the run-level override.
      let reviewerProviderModel =
        existingExec?.reviewerAgentId !== undefined
          ? (existingExec.reviewerProvider ?? reviewerLaunch.providerModel)
          : reviewerLaunch.providerModel;
      let lastTaskPostId: string | undefined;

      const ensureReviewer = async (): Promise<PaseoAgentHandle> => {
        if (reviewerAgent) return reviewerAgent;
        // Resolve fresh: a quota swap on another role may have updated the override.
        const revLaunch = this.effectiveLaunch(runId, launches, "reviewer");
        const revExtras = this.memoryAgentExtras(runId, "reviewer", memory, {
          "ade/task": task.id,
        });
        const created = await execWorkspace!.agents.create({
          config: {
            provider: revLaunch.providerModel,
            ...(revLaunch.modeId ? { modeId: revLaunch.modeId } : {}),
            ...(revExtras.mcpServers ? { mcpServers: revExtras.mcpServers } : {}),
          },
          title: `[ADE Review] ${task.title.slice(0, 34)}`,
          labels: revExtras.labels,
        });
        reviewerAgent = created;
        reviewerProviderModel = revLaunch.providerModel;
        updateTask((ex) => {
          ex.reviewerAgentId = created.id;
          ex.reviewerProvider = revLaunch.providerModel;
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
          // The first part already carries the section through basePrompt.
          if (i > 0 && minorSection) partPrompt = `${partPrompt}\n\n${minorSection}`;
        }

        if (i === 0 && !this.unknownFirstCode.has(runId)) {
          let firstCodeLine: string | null = null;
          this.store.mutate(runId, (r) => {
            firstCodeLine = markFirstCode(r, new Date().toISOString());
          });
          if (firstCodeLine) this.store.appendLog(runId, "info", firstCodeLine);
        }

        const partPostId = makeId("post");
        const partOutput = await this.forumTurn(
          runId,
          {
            id: partPostId,
            threadId,
            ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
            authorRole: "executor",
            agentId: executorSlot.agent.id,
            provider: executorSlot.providerModel,
            kind: issuesForPart.length > 0 ? "fix" : "progress",
            partId: part.id,
            summary: `Part ${i + 1}/${parts.length}: ${part.title} — working…`,
          },
          async () => {
            const { text } = await this.runRoleTurnWithFallback(runId, executorSlot, {
              role: "executor",
              counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "reviewer").providerModel),
              workspace: execWorkspace!,
              forumThreadId: threadId,
              executorNote: true,
              handoffContext: () =>
                [
                  `Goal: ${run.goal}`,
                  `Task: ${task.title} (${task.id}) — part ${i + 1}/${parts.length}: ${part.title}`,
                  activeSpec
                    ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                    : "",
                  latestExecOutput
                    ? `Previous agent's last output:\n${latestExecOutput.slice(0, 4000)}`
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              recreate: (providerModel, modeId) => {
                const extras = this.memoryAgentExtras(runId, "executor", memory, {
                  "ade/task": task.id,
                });
                return execWorkspace!.agents.create({
                  config: {
                    provider: providerModel,
                    ...(modeId ? { modeId } : {}),
                    ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                  },
                  title: `[ADE Exec] ${task.title.slice(0, 36)}`,
                  labels: extras.labels,
                });
              },
              signal,
              prompt: partPrompt,
              onPermissionPause: () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor for "${task.title}" paused awaiting permission in Paseo.`,
                ),
              onRetry: (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
              onAgentChange: (agent, providerModel) => {
                executorAgent = agent;
                this.store.updateForumPost(runId, partPostId, { agentId: agent.id, provider: providerModel });
                updateTask((ex) => {
                  ex.executorAgentId = agent.id;
                  ex.executorProvider = providerModel;
                });
              },
            });
            executorAgent = executorSlot.agent;
            const output = text || "Executor finished without text output.";
            diff = target.isGit ? await collectGitDiff(executionCwd, fast) : { diffStat: "", diffFiles: [] };
            if (fast) diff = ownedDiff(diff, task);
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
              const reviewerSlot = {
                agent: reviewer,
                providerModel: reviewerProviderModel,
              };
              const partReviewPostId = makeId("post");
              const parsed = await this.forumTurn(
                runId,
                {
                  id: partReviewPostId,
                  threadId,
                  parentId: partPostId,
                  authorRole: "reviewer",
                  agentId: reviewerSlot.agent.id,
                  provider: reviewerSlot.providerModel,
                  kind: "review",
                  partId: part.id,
                  summary: `Reviewing part ${i + 1}/${parts.length}: ${part.title}…`,
                },
                async () => {
                  const basePartReviewPrompt = buildPartReviewerPrompt({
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
                  });
                  const partReviewPrompt = [basePartReviewPrompt, minorSection].filter(Boolean).join("\n\n");
                  const { text } = await this.runRoleTurnWithFallback(runId, reviewerSlot, {
                    role: "reviewer",
                    counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "executor").providerModel),
                    workspace: execWorkspace!,
                    forumThreadId: threadId,
                    handoffContext: () =>
                      [
                        `Goal: ${run.goal}`,
                        `Task: ${task.title} (${task.id}) — reviewing part ${i + 1}/${parts.length}: ${part.title}`,
                        activeSpec
                          ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                          : "",
                        `Executor output under review:\n${snapshotOutput.slice(0, 4000)}`,
                      ]
                        .filter(Boolean)
                        .join("\n\n"),
                    recreate: (providerModel, modeId) => {
                      const extras = this.memoryAgentExtras(runId, "reviewer", memory, {
                        "ade/task": task.id,
                      });
                      return execWorkspace!.agents.create({
                        config: {
                          provider: providerModel,
                          ...(modeId ? { modeId } : {}),
                          ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                        },
                        title: `[ADE Review] ${task.title.slice(0, 34)}`,
                        labels: extras.labels,
                      });
                    },
                    signal,
                    prompt: partReviewPrompt,
                    onPermissionPause: () =>
                      this.store.appendLog(
                        runId,
                        "warn",
                        `Reviewer for "${task.title}" paused awaiting permission.`,
                      ),
                    onRetry: (attempt, maxAttempts, err) =>
                      this.store.appendLog(
                        runId,
                        "warn",
                        `Part reviewer turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                      ),
                    onAgentChange: (agent, providerModel) => {
                      reviewerAgent = agent;
                      reviewerProviderModel = providerModel;
                      this.store.updateForumPost(runId, partReviewPostId, {
                        agentId: agent.id,
                        provider: providerModel,
                      });
                      updateTask((ex) => {
                        ex.reviewerAgentId = agent.id;
                        ex.reviewerProvider = providerModel;
                      });
                    },
                  });
                  reviewerAgent = reviewerSlot.agent;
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
            agentId: executorSlot.agent.id,
            provider: executorSlot.providerModel,
            kind: "fix",
            summary: `Addressing ${lateIssues.length} outstanding part review issue(s)…`,
          },
          async () => {
            updateTask((ex) => {
              ex.status = "fixing";
              ex.openIssues = 0;
            });
            const fixPrompt = [
              "## Outstanding Reviewer Feedback From Part Reviews",
              lateIssues.map((issue) => `- ${issue}`).join("\n"),
              "",
              "Please fix these issues, rerun checks, and report the updated result.",
            ].join("\n");
            const { text } = await this.runRoleTurnWithFallback(runId, executorSlot, {
              role: "executor",
              counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "reviewer").providerModel),
              workspace: execWorkspace!,
              forumThreadId: threadId,
              executorNote: true,
              handoffContext: () =>
                [
                  `Goal: ${run.goal}`,
                  `Task: ${task.title} (${task.id}) — fixing outstanding part-review feedback`,
                  activeSpec
                    ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                    : "",
                  minorSection,
                  `Outstanding issues:\n${lateIssues.map((issue) => `- ${issue}`).join("\n")}`,
                  latestExecOutput
                    ? `Previous agent's last output:\n${latestExecOutput.slice(0, 4000)}`
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              recreate: (providerModel, modeId) => {
                const extras = this.memoryAgentExtras(runId, "executor", memory, {
                  "ade/task": task.id,
                });
                return execWorkspace!.agents.create({
                  config: {
                    provider: providerModel,
                    ...(modeId ? { modeId } : {}),
                    ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                  },
                  title: `[ADE Exec] ${task.title.slice(0, 36)}`,
                  labels: extras.labels,
                });
              },
              signal,
              prompt: fixPrompt,
              onPermissionPause: () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor for "${task.title}" paused awaiting permission during fix.`,
                ),
              onRetry: (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Executor fix turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
              onAgentChange: (agent, providerModel) => {
                executorAgent = agent;
                this.store.updateForumPost(runId, fixPostId, { agentId: agent.id, provider: providerModel });
                updateTask((ex) => {
                  ex.executorAgentId = agent.id;
                  ex.executorProvider = providerModel;
                });
              },
            });
            executorAgent = executorSlot.agent;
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

      // In fast mode others still edit this worktree: runFastReviewPhase checks it at the end.
      if (!fast && formalProps.length > 0 && run.config.maxReviewCycles === 0) {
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
      if (!fast && run.config.maxReviewCycles === 0 && gateContext) {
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
      let reviewBound = fast ? 0 : run.config.maxReviewCycles;
      let extraGateCycles = 0;
      for (let cycle = 1; cycle <= reviewBound; cycle++) {
        if (signal.aborted) throw new Error("Run canceled.");

        updateTask((ex) => {
          ex.status = "reviewing";
          ex.reviewCycles = cycle;
          ex.reviewerProvider = reviewerProviderModel;
        });

        const reviewer = await ensureReviewer();
        const reviewerSlot = {
          agent: reviewer,
          providerModel: reviewerProviderModel,
        };
        const baseReviewPrompt = buildReviewerPrompt({
          goal: run.goal,
          taskTitle: task.title,
          taskDescription: task.description,
          acceptanceCriteria: task.acceptanceCriteria,
          executorOutput: latestExecOutput,
          diffStat: diff.diffStat,
          spec: activeSpec,
        });
        const reviewPrompt = [baseReviewPrompt, minorSection, formalReviewSection].filter(Boolean).join("\n\n");

        const reviewPostId = makeId("post");
        const { text: reviewText, parsed: reviewerVerdict } = await this.forumTurn(
          runId,
          {
            id: reviewPostId,
            threadId,
            ...(lastTaskPostId ? { parentId: lastTaskPostId } : {}),
            authorRole: "reviewer",
            agentId: reviewerSlot.agent.id,
            provider: reviewerSlot.providerModel,
            kind: "review",
            summary: `Final review cycle ${cycle}…`,
          },
          async () => {
            const { text } = await this.runRoleTurnWithFallback(runId, reviewerSlot, {
              role: "reviewer",
              counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "executor").providerModel),
              workspace: execWorkspace!,
              forumThreadId: threadId,
              handoffContext: () =>
                [
                  `Goal: ${run.goal}`,
                  `Task: ${task.title} (${task.id}) — final review cycle ${cycle}`,
                  activeSpec
                    ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                    : "",
                  `Executor output under review:\n${latestExecOutput.slice(0, 4000)}`,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              recreate: (providerModel, modeId) => {
                const extras = this.memoryAgentExtras(runId, "reviewer", memory, {
                  "ade/task": task.id,
                });
                return execWorkspace!.agents.create({
                  config: {
                    provider: providerModel,
                    ...(modeId ? { modeId } : {}),
                    ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                  },
                  title: `[ADE Review] ${task.title.slice(0, 34)}`,
                  labels: extras.labels,
                });
              },
              signal,
              prompt: reviewPrompt,
              onPermissionPause: () =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Reviewer for "${task.title}" paused awaiting permission.`,
                ),
              onRetry: (attempt, maxAttempts, err) =>
                this.store.appendLog(
                  runId,
                  "warn",
                  `Reviewer turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                ),
              onAgentChange: (agent, providerModel) => {
                reviewerAgent = agent;
                reviewerProviderModel = providerModel;
                this.store.updateForumPost(runId, reviewPostId, { agentId: agent.id, provider: providerModel });
                updateTask((ex) => {
                  ex.reviewerAgentId = agent.id;
                  ex.reviewerProvider = providerModel;
                });
              },
            });
            reviewerAgent = reviewerSlot.agent;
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
              agentId: executorSlot.agent.id,
              provider: executorSlot.providerModel,
              kind: "fix",
              summary: `Fixing review cycle ${cycle} feedback…`,
            },
            async () => {
              const { text: fixedOutput } = await this.runRoleTurnWithFallback(runId, executorSlot, {
                role: "executor",
                counterpartProvider: () => this.providerPart(this.effectiveLaunch(runId, launches, "reviewer").providerModel),
                workspace: execWorkspace!,
                forumThreadId: threadId,
                executorNote: true,
                handoffContext: () =>
                  [
                    `Goal: ${run.goal}`,
                    `Task: ${task.title} (${task.id}) — fixing review cycle ${cycle} feedback`,
                    activeSpec
                      ? `Specification (${activeSpec.title}):\n${capSpecMarkdown(activeSpec.markdown, 4000)}`
                      : "",
                    minorSection,
                    `Reviewer feedback:\n${fixPrompt.slice(0, 4000)}`,
                    latestExecOutput
                      ? `Previous agent's last output:\n${latestExecOutput.slice(0, 4000)}`
                      : "",
                  ]
                    .filter(Boolean)
                    .join("\n\n"),
                recreate: (providerModel, modeId) => {
                  const extras = this.memoryAgentExtras(runId, "executor", memory, {
                    "ade/task": task.id,
                  });
                  return execWorkspace!.agents.create({
                    config: {
                      provider: providerModel,
                      ...(modeId ? { modeId } : {}),
                      ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
                    },
                    title: `[ADE Exec] ${task.title.slice(0, 36)}`,
                    labels: extras.labels,
                  });
                },
                signal,
                prompt: fixPrompt,
                onPermissionPause: () =>
                  this.store.appendLog(
                    runId,
                    "warn",
                    `Executor for "${task.title}" paused awaiting permission during fix.`,
                  ),
                onRetry: (attempt, maxAttempts, err) =>
                  this.store.appendLog(
                    runId,
                    "warn",
                    `Executor fix turn for "${task.title}" failed (attempt ${attempt}/${maxAttempts}): ${err}. Retrying...`,
                  ),
                onAgentChange: (agent, providerModel) => {
                  executorAgent = agent;
                  this.store.updateForumPost(runId, fixPostId, { agentId: agent.id, provider: providerModel });
                  updateTask((ex) => {
                    ex.executorAgentId = agent.id;
                    ex.executorProvider = providerModel;
                  });
                },
              });
              executorAgent = executorSlot.agent;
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
