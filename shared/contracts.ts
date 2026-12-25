import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  ForumPostSchema,
  ForumStateSchema,
  ScalingModeSchema,
  TaskPartSchema,
} from "./forum";
import {
  ConformanceModeSchema,
  FormalStateSchema,
  VerificationModeSchema,
} from "./formal";
import {
  ProjectPrefsSaveInputSchema,
  ProjectPrefsSchema,
} from "./project-config";

export const DocSourceItemSchema = z.object({
  id: z.string(),
  sourceType: z.enum(["workspace", "knowledge", "url"]),
  label: z.string(),
  pathOrUrl: z.string(),
  workspaceId: z.string().optional(),
  projectName: z.string().optional(),
  sizeChars: z.number().int().nonnegative(),
  excerpt: z.string(),
  truncated: z.boolean(),
  error: z.string().optional(),
});

export type DocSourceItem = z.infer<typeof DocSourceItemSchema>;

export const DebateRoleSchema = z.enum(["proposer", "critic", "synthesizer"]);
export type DebateRole = z.infer<typeof DebateRoleSchema>;

export const DebateVerdictSchema = z.enum([
  "PROPOSAL",
  "CONCERNS",
  "CONSENSUS",
  "PLAN_READY",
  "ERROR",
]);
export type DebateVerdict = z.infer<typeof DebateVerdictSchema>;

/** Parts of a plan debated separately when `planFlow` is `staged`. */
export const PlanPieceIdSchema = z.enum(["requirements", "formal", "tasks", "cross_check"]);
export type PlanPieceId = z.infer<typeof PlanPieceIdSchema>;

/** `fast`: one plan round, tasks in parallel in one shared worktree, one review of the whole job. */
export const SpeedModeSchema = z.enum(["standard", "fast"]);
export type SpeedMode = z.infer<typeof SpeedModeSchema>;

export const PlanFlowSchema = z.enum(["classic", "staged"]);
export type PlanFlow = z.infer<typeof PlanFlowSchema>;

export const DebateMessageSchema = z.object({
  id: z.string(),
  round: z.number().int().positive(),
  role: DebateRoleSchema,
  /** Plan part this turn belongs to (staged flow only). */
  piece: PlanPieceIdSchema.optional(),
  agentId: z.string().nullable(),
  provider: z.string(),
  title: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  verdict: DebateVerdictSchema.optional(),
  summary: z.string(),
  /** The agent's raw reply; a proposer reply may hold only an `<ade_patch>` delta. */
  fullText: z.string(),
  /** Complete proposal after merging (proposer/synthesizer); prefer it over `fullText`. */
  mergedProposalText: z.string().optional(),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
});

export type DebateMessage = z.infer<typeof DebateMessageSchema>;

export const WorkspaceTaskPlanSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  targetCwd: z.string(),
  targetWorkspaceId: z.string().optional(),
  useWorktree: z.boolean(),
  branchName: z.string().optional(),
  acceptanceCriteria: z.array(z.string()),
  dependsOn: z.array(z.string()),
  parts: z.array(TaskPartSchema).max(6).optional(),
  /** "formal": AnTT model + proofs task (prover); default "code". */
  kind: z.enum(["code", "formal"]).optional(),
  /** Spec requirement ids this task implements (used to link formal properties). */
  requirementIds: z.array(z.string()).optional(),
  /** Fast mode: files, `dir/` prefixes or globs only this task may edit, relative to `targetCwd`. */
  files: z.array(z.string()).optional(),
});

export type WorkspaceTaskPlan = z.infer<typeof WorkspaceTaskPlanSchema>;

export const ExecutionTaskStatusSchema = z.enum([
  "pending",
  "creating_worktree",
  "executing",
  "reviewing",
  "fixing",
  "completed",
  "failed",
  "skipped",
]);
export type ExecutionTaskStatus = z.infer<typeof ExecutionTaskStatusSchema>;

export const WorkspaceTaskExecutionSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  description: z.string(),
  targetCwd: z.string(),
  sourceWorkspaceId: z.string().optional(),
  executionWorkspaceId: z.string().optional(),
  executionCwd: z.string().optional(),
  branchName: z.string().optional(),
  isWorktree: z.boolean(),
  status: ExecutionTaskStatusSchema,
  executorAgentId: z.string().optional(),
  executorProvider: z.string().optional(),
  reviewerAgentId: z.string().optional(),
  reviewerProvider: z.string().optional(),
  reviewCycles: z.number().int().nonnegative(),
  lastExecutorOutput: z.string().optional(),
  lastReviewVerdict: z.enum(["APPROVED", "CHANGES_REQUESTED", "ERROR"]).optional(),
  lastReviewOutput: z.string().optional(),
  diffStat: z.string().optional(),
  diffFiles: z.array(z.string()).optional(),
  partsTotal: z.number().int().nonnegative().optional(),
  partsCompleted: z.number().int().nonnegative().optional(),
  currentPartId: z.string().optional(),
  openIssues: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  updatedAt: z.string(),
});

export type WorkspaceTaskExecution = z.infer<typeof WorkspaceTaskExecutionSchema>;

export const RunStatusSchema = z.enum([
  "queued",
  "reading_docs",
  "debating",
  "awaiting_plan_approval",
  "executing",
  "awaiting_final_approval",
  "completed",
  "failed",
  "canceled",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ApprovalGateSchema = z.object({
  kind: z.enum(["plan", "final"]),
  requestedAt: z.string(),
  expiresAt: z.string().optional(),
  timeoutAction: z.enum(["auto_approve", "cancel", "keep_waiting"]).optional(),
  summary: z.string(),
  resolvedAt: z.string().optional(),
  decision: z
    .enum(["approved", "auto_approved", "revise", "canceled", "timed_out"])
    .optional(),
  note: z.string().optional(),
});
export type ApprovalGate = z.infer<typeof ApprovalGateSchema>;

/** One lint finding attributed by a deslop gate run, keyed by (lint, key). */
export const GateIssueSchema = z.object({
  lint: z.string(),
  key: z.string(),
});
export type GateIssue = z.infer<typeof GateIssueSchema>;

/** Output-testing gates (ade-config v9): deslop, e2e and the AnTT spec gate. */
export const QualityGateKindSchema = z.enum(["deslop", "e2e", "spec"]);
export type QualityGateKind = z.infer<typeof QualityGateKindSchema>;

export const GateResultStatusSchema = z.enum(["running", "passed", "failed", "error", "skipped"]);
export type GateResultStatus = z.infer<typeof GateResultStatusSchema>;

/**
 * One quality-gate evaluation for one task in one cwd. `counted` holds the findings this
 * run is responsible for (new relative to the baseline and not inherited from an earlier
 * finished result in the same cwd); `inherited` holds findings already attributed before.
 */
export const GateResultSchema = z.object({
  gate: QualityGateKindSchema,
  taskId: z.string(),
  cwd: z.string(),
  status: GateResultStatusSchema,
  attempts: z.number().int().nonnegative(),
  counted: z.array(GateIssueSchema).default([]),
  inherited: z.array(GateIssueSchema).default([]),
  exitCode: z.number().int().optional(),
  outputTail: z.string().optional(),
  at: z.string(),
  finished: z.boolean(),
});
export type GateResult = z.infer<typeof GateResultSchema>;

export const RunLogEntrySchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  level: z.enum(["info", "warn", "error"]),
  message: z.string(),
});
export type RunLogEntry = z.infer<typeof RunLogEntrySchema>;

export const WorkspaceTargetRoleSchema = z.enum(["full", "docs_only"]);
export type WorkspaceTargetRole = z.infer<typeof WorkspaceTargetRoleSchema>;

export const WorkspaceTargetInputSchema = z.object({
  workspaceId: z.string(),
  cwd: z.string(),
  name: z.string(),
  projectName: z.string(),
  isGit: z.boolean(),
  targetRole: WorkspaceTargetRoleSchema.optional(),
});
export type WorkspaceTargetInput = z.infer<typeof WorkspaceTargetInputSchema>;

export const ProjectTargetInputSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  rootPath: z.string(),
  isGit: z.boolean(),
  targetRole: WorkspaceTargetRoleSchema.optional(),
});
export type ProjectTargetInput = z.infer<typeof ProjectTargetInputSchema>;

// Per-project configuration lives in shared/project-config.ts (Phase 2: six
// config groups, partial-update save). Re-exported here for existing callers.
export {
  ADE_ROLE_NAMES,
  ProjectDebateConfigSchema,
  ProjectDocScanConfigSchema,
  ProjectExecutionConfigSchema,
  ProjectMemoryConfigPatchSchema,
  ProjectMemoryConfigSchema,
  ProjectPrefsSaveInputSchema,
  ProjectPrefsSchema,
  ProjectRoleModelsSchema,
  RoleProviderSelectionSchema,
} from "./project-config";
export type {
  AdeRoleName,
  ProjectDebateConfig,
  ProjectDocScanConfig,
  ProjectExecutionConfig,
  ProjectMemoryConfig,
  ProjectMemoryConfigPatch,
  ProjectPrefs,
  ProjectPrefsSaveInput,
  ProjectRoleModels,
  RoleProviderSelection,
} from "./project-config";

export const RoleSuggestionRoleSchema = z.enum([
  "proposer",
  "critic",
  "synthesizer",
  "executor",
  "reviewer",
]);
export type RoleSuggestionRole = z.infer<typeof RoleSuggestionRoleSchema>;

export const RoleSuggestionSchema = z.object({
  role: RoleSuggestionRoleSchema,
  providerId: z.string(),
  provider: z.string(),
  model: z.string(),
  label: z.string(),
  reason: z.string(),
});
export type RoleSuggestion = z.infer<typeof RoleSuggestionSchema>;

/** Returns true when a workspace target is eligible for debate execution and code writes. */
export function isExecutionTarget(target: Pick<WorkspaceTargetInput, "targetRole">): boolean {
  return target.targetRole !== "docs_only";
}

/** Returns the first execution-eligible workspace target, if any. */
export function firstExecutionTarget<T extends Pick<WorkspaceTargetInput, "targetRole">>(
  targets: readonly T[],
): T | undefined {
  return targets.find(isExecutionTarget);
}

export const SpecDocumentSchema = z.object({
  id: z.string(),
  title: z.string(),
  markdown: z.string(),
  status: z.enum(["draft", "ready"]),
  version: z.number().int().positive(),
  updatedAt: z.string(),
  source: z.enum(["generated", "user", "revised"]),
});
export type SpecDocument = z.infer<typeof SpecDocumentSchema>;

export const SpecSeedSchema = z.object({
  title: z.string().default(""),
  markdown: z.string(),
});
export type SpecSeed = z.infer<typeof SpecSeedSchema>;

export const AgentPermissionModeSchema = z.enum(["autonomous", "guarded", "provider_default"]);
export type AgentPermissionMode = z.infer<typeof AgentPermissionModeSchema>;

export const SpecModeSchema = z.enum(["embedded", "off"]);
export type SpecMode = z.infer<typeof SpecModeSchema>;

export const MemoryRunConfigSchema = z.object({
  enabled: z.boolean().optional(),
  hindsightEnabled: z.boolean().optional(),
  hindsightUrl: z.string().optional(),
  /**
   * Explicit per-project bank URL; wins over every other bank source when set
   * (and different from hindsightUrl). May create a new bank on first retain.
   */
  hindsightBankUrl: z.string().optional(),
  /**
   * Bank selection: "per_project" (default) uses each Paseo project's own bank
   * derived from the project root; "shared" keeps every project on
   * hindsightUrl isolated by project:<id> tags only.
   */
  hindsightBankMode: z.enum(["per_project", "shared"]).optional(),
  /** Explicit opt-in: allow non-destructive update_bank on a confirmed-empty bank. */
  hindsightAllowBankInit: z.boolean().optional(),
  graphifyEnabled: z.boolean().optional(),
  graphifyUrl: z.string().optional(),
  scope: z.enum(["all_roles", "debate_only", "execution_only"]).optional(),
});
export type MemoryRunConfig = z.infer<typeof MemoryRunConfigSchema>;

/**
 * Gate policy presets for queued jobs (Continuous Mode):
 * - manual: both gates wait for a human, no timeout.
 * - review_plan: plan gate waits for a human; final gate auto-approves only when every task is green.
 * - auto_if_green: no plan gate; final gate auto-approves only when every task is green.
 * - full_auto: no gates.
 */
export const GatePolicySchema = z.enum(["manual", "review_plan", "auto_if_green", "full_auto"]);
export type GatePolicy = z.infer<typeof GatePolicySchema>;

export const IntakeSourceSchema = z.enum(["ui", "agent_tool", "inbox_folder", "file_import", "rpc"]);
export type IntakeSource = z.infer<typeof IntakeSourceSchema>;

/**
 * Conventional Commits type ADE uses for the local commit of a finished job ("fix: …").
 * Aliases: bug/bugs/bugfix/hotfix → fix, feature → feat, doc → docs, tests → test.
 */
export const COMMIT_TYPES = ["feat", "fix", "chore", "docs", "refactor", "test", "perf", "style", "build", "ci"] as const;
export type CommitType = (typeof COMMIT_TYPES)[number];
const COMMIT_TYPE_ALIASES: Record<string, CommitType> = {
  bug: "fix",
  bugs: "fix",
  bugfix: "fix",
  hotfix: "fix",
  feature: "feat",
  features: "feat",
  doc: "docs",
  tests: "test",
};
/** Every word that names a commit type (types and aliases), longest first so regex alternation never stops at a prefix. */
export const COMMIT_TYPE_WORDS: readonly string[] = [...COMMIT_TYPES, ...Object.keys(COMMIT_TYPE_ALIASES)].sort(
  (a, b) => b.length - a.length || a.localeCompare(b),
);
/** Normalize a user-given commit type (case, aliases); null when it is not a known type. */
export function normalizeCommitType(value: unknown): CommitType | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if ((COMMIT_TYPES as readonly string[]).includes(v)) return v as CommitType;
  return COMMIT_TYPE_ALIASES[v] ?? null;
}
export const CommitTypeSchema = z.preprocess(
  (v) => (typeof v === "string" ? (normalizeCommitType(v) ?? v) : v),
  z.enum(COMMIT_TYPES),
);

export const RUN_PRIORITY_MIN = 0;
export const RUN_PRIORITY_MAX = 9;
export const RUN_PRIORITY_DEFAULT = 5;

/** How a run entered the queue. Absent on runs created before Continuous Mode. */
export const RunIntakeSchema = z.object({
  source: IntakeSourceSchema,
  submittedBy: z.string().optional(),
  /** 0–9, higher starts sooner. */
  priority: z.number().int().min(RUN_PRIORITY_MIN).max(RUN_PRIORITY_MAX).default(RUN_PRIORITY_DEFAULT),
  gatePolicy: GatePolicySchema.optional(),
  queuedAt: z.string(),
  /** Inbox file the job came from (inbox_folder source). */
  inboxFile: z.string().optional(),
  /** Submissions with the same key are not queued twice while a run with that key is active. */
  dedupeKey: z.string().optional(),
  /** Job template applied at submission (id). */
  templateId: z.string().optional(),
  templateName: z.string().optional(),
  /** Reference of the imported item (id or link from the source file); shown as "Refs:" in the commit. */
  externalUrl: z.string().optional(),
  /** Conventional Commits type for the local commit; inferred from the job when absent. */
  commitType: CommitTypeSchema.optional(),
  /** Manual drag-and-drop ordering among equal-score waiters (0 = unset, 1..k = compact rank). */
  queueOrder: z.number().int().positive().optional(),
  /** Ordered linked jobs: run ids this job waits for (resolved from dependsOn at intake). */
  dependsOnRunIds: z.array(z.string()).optional(),
});
export type RunIntake = z.infer<typeof RunIntakeSchema>;

export const RunConfigSchema = z.object({
  maxDebateRounds: z.number().int().min(1).max(6),
  maxReviewCycles: z.number().int().min(0).max(4),
  requirePlanApproval: z.boolean(),
  requireFinalApproval: z.boolean(),
  approvalTimeoutMinutes: z.number().int().min(0).max(120).default(5),
  onPlanTimeout: z.enum(["auto_approve", "cancel"]).default("auto_approve"),
  onFinalTimeout: z.enum(["auto_approve", "keep_waiting"]).default("auto_approve"),
  autoCreateWorktree: z.boolean(),
  proposerProvider: z.string(),
  criticProvider: z.string(),
  synthesizerProvider: z.string(),
  executorProvider: z.string(),
  reviewerProvider: z.string(),
  docMaxFiles: z.number().int().min(5).max(100).optional(),
  docMaxCharsPerFile: z.number().int().min(1000).max(40000).optional(),
  docTotalMaxChars: z.number().int().min(5000).max(150000).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(8).optional(),
  scalingMode: ScalingModeSchema.optional(),
  maxAutoConcurrency: z.number().int().min(1).max(16).optional(),
  specMode: SpecModeSchema.optional(),
  /** Absent means `classic`. */
  planFlow: PlanFlowSchema.optional(),
  /** Absent means `standard`. */
  speedMode: SpeedModeSchema.optional(),
  agentPermissionMode: AgentPermissionModeSchema.optional(),
  memory: MemoryRunConfigSchema.optional(),
  /** Final gate auto-approves when every task completed with an APPROVED review (otherwise waits, no timeout). */
  finalAutoApproveIfGreen: z.boolean().optional(),
  verification: z
    .object({
      mode: VerificationModeSchema,
      maxProofAttempts: z.number().int().min(1).max(6).optional(),
      conformanceMode: ConformanceModeSchema.optional(),
    })
    .optional(),
});
export type RunConfig = z.infer<typeof RunConfigSchema>;

/** Non-blocking plan-review remark still open at consensus; carried to executor and reviewer. */
export const MinorConcernSchema = z.object({
  text: z.string(),
  taskIds: z.array(z.string()).optional(),
  requirementIds: z.array(z.string()).optional(),
});
export type MinorConcern = z.infer<typeof MinorConcernSchema>;

export const PlanPieceSchema = z.object({
  id: PlanPieceIdSchema,
  status: z.enum(["pending", "drafting", "reviewing", "revising", "locked", "needs_reopen"]),
  /** Rounds used since the part was last opened. */
  round: z.number().int().nonnegative(),
  /** Incremented each time the part is locked. */
  version: z.number().int().nonnegative(),
  lockedBy: z.enum(["consensus", "synthesizer"]).optional(),
  openConcerns: z.array(z.string()),
  minorConcerns: z.array(MinorConcernSchema),
  /** While reopened: the only existing task/property ids that may change. Absent = all of them. */
  reopenedIds: z.array(z.string()).optional(),
});
export type PlanPiece = z.infer<typeof PlanPieceSchema>;

/** Why locked requirements are opened again. No requirement ids = could not tell which, open everything. */
export const PlanReopenSchema = z.object({
  by: z.enum(["formal", "tasks", "cross_check", "human"]),
  requirementIds: z.array(z.string()),
  reason: z.string(),
});
export type PlanReopen = z.infer<typeof PlanReopenSchema>;

/** Progress of a staged plan debate; enough to resume only the unfinished parts after a restart. */
export const PlanStagesSchema = z.object({
  pieces: z.array(PlanPieceSchema),
  /** Whole plan so far as `<ade_proposal>` text; parts not drafted yet are empty. */
  draftText: z.string(),
  /** A reopening that is not finished yet. */
  pendingReopen: PlanReopenSchema.optional(),
  /** Accepted requests of the later parts that have not been acted on yet. */
  requestedReopens: z.array(PlanReopenSchema).optional(),
  /** Automatic requirement reopenings used (limit 1 per run; human ones do not count). */
  autoReopens: z.number().int().nonnegative(),
  /** Automatic repairs of tasks/properties after a failed cross-check (limit 1 per run). */
  crossRepairs: z.number().int().nonnegative(),
  /** Problems left for the person at the plan gate. */
  unresolved: z.array(z.string()),
});
export type PlanStages = z.infer<typeof PlanStagesSchema>;

/** Fast mode: progress of the one review that covers the whole job. */
export const FastReviewStateSchema = z.object({
  status: z.enum(["reviewing", "fixing", "confirming", "approved", "changes_requested"]),
  /** Problems not known to be solved yet. */
  issues: z.array(z.string()),
  updatedAt: z.string(),
});
export type FastReviewState = z.infer<typeof FastReviewStateSchema>;

/** Phase timings of a run. Timestamps are ISO strings, durations are milliseconds. */
export const RunTimingsSchema = z.object({
  debateStartedAt: z.string().optional(),
  debateFinishedAt: z.string().optional(),
  /** Accumulated wall time of every debate pass (a plan revision adds a pass). */
  debateMs: z.number().optional(),
  proposerMs: z.number().optional(),
  criticMs: z.number().optional(),
  synthesizerMs: z.number().optional(),
  planGateRequestedAt: z.string().optional(),
  planGateResolvedAt: z.string().optional(),
  planGateWaitMs: z.number().optional(),
  proofStartedAt: z.string().optional(),
  proofFinishedAt: z.string().optional(),
  /** Time code tasks could not start because the AnTT proof task was running. */
  proofWaitMs: z.number().optional(),
  firstCodeStartedAt: z.string().optional(),
  startToFirstCodeMs: z.number().optional(),
  /** Fast mode: accumulated wall time of the parallel code phase and of the whole-job review. */
  codeMs: z.number().optional(),
  fastReviewMs: z.number().optional(),
  /** Wall time per plan part (staged flow). `formal` and `tasks` overlap, so never add these up. */
  pieceMs: z.partialRecord(PlanPieceIdSchema, z.number()).optional(),
});
export type RunTimings = z.infer<typeof RunTimingsSchema>;

export const AdeRunSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  status: RunStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  targets: z.array(WorkspaceTargetInputSchema),
  primaryWorkspaceId: z.string().optional(),
  sourceRunId: z.string().optional(),
  knowledgePaths: z.array(z.string()),
  referenceUrls: z.array(z.string()),
  config: RunConfigSchema,
  debateWorkspaceId: z.string().optional(),
  spec: SpecDocumentSchema.nullable().default(null),
  inputsUpdatedAt: z.string().optional(),
  docs: z.array(DocSourceItemSchema),
  docsContextSummary: z.string(),
  currentRound: z.number().int().nonnegative(),
  consensusReached: z.boolean(),
  debateMessages: z.array(DebateMessageSchema),
  minorConcerns: z.array(MinorConcernSchema).optional(),
  planStages: PlanStagesSchema.optional(),
  timings: RunTimingsSchema.optional(),
  agreedPlanSummary: z.string(),
  tasksPlan: z.array(WorkspaceTaskPlanSchema),
  executions: z.array(WorkspaceTaskExecutionSchema),
  pendingGate: ApprovalGateSchema.nullable(),
  gateHistory: z.array(ApprovalGateSchema),
  logs: z.array(RunLogEntrySchema),
  forum: ForumStateSchema.default({ threads: [], posts: [] }),
  /** Formal verification state (AnTT model proofs); null when verification is off. */
  formal: FormalStateSchema.nullable().optional(),
  /** AnTT spec gate (formalSpecGate): the formalizer's read-only pass that turns the approved
   *  natural-language properties into holed `Spec.antt` statements before the plan gate. */
  specGate: z
    .object({
      status: z.enum(["running", "ready", "failed", "skipped"]).optional(),
      agentId: z.string().optional(),
      attempts: z.number().int().nonnegative().default(0),
      notice: z.string().optional(),
      /** sha256 of the accepted Spec.antt source (tamper evidence for the plan gate). */
      specHash: z.string().optional(),
      /** The accepted Spec.antt source, shown in the plan gate as the 'AnTT statements'. */
      specSource: z.string().optional(),
    })
    .optional(),
  /** Continuous Mode: where the job came from and its queue priority. */
  intake: RunIntakeSchema.optional(),
  /** Queue jobs: projects whose worktree workspaces are created when the run gets a slot. */
  deferredProjects: z
    .object({
      projectTargets: z.array(ProjectTargetInputSchema),
      primaryProjectId: z.string(),
    })
    .optional(),
  /** Workspaces ADE created for this run's projects (archived by the retention sweep). */
  createdWorkspaceIds: z.array(z.string()).optional(),
  /** Set once the retention sweep archived this run's ADE worktrees. */
  worktreesArchivedAt: z.string().optional(),
  /** When the run got a scheduler slot (left "queued"). */
  startedAt: z.string().optional(),
  /** Set when a daemon/plugin restart interrupted the run; cleared once it resumes. */
  interruptedAt: z.string().optional(),
  /**
   * A gate decision (approve/revise) recorded but not yet acted on (e.g. waiting for a slot).
   * Re-applied on resume instead of re-opening the gate.
   */
  decidedGate: z
    .object({
      kind: z.enum(["plan", "final"]),
      decision: z.enum(["approve", "revise"]),
      note: z.string().optional(),
      selectedTaskIds: z.array(z.string()).optional(),
    })
    .optional(),
  /** A revision pass in progress (plan debate or execution); re-applied if a restart interrupts it. */
  activeRevision: z.object({ kind: z.enum(["plan", "final"]), note: z.string() }).optional(),
  /** Local commit of the result (deliveryMode commit), one entry per ADE worktree. ADE never pushes. */
  delivery: z
    .array(
      z.object({
        cwd: z.string(),
        branch: z.string().optional(),
        commit: z.string().optional(),
        /** The commit's subject line ("fix: login crash"). */
        message: z.string().optional(),
        skipped: z.string().optional(),
        error: z.string().optional(),
        /** Changed files left out of the commit (secrets such as `.env` or keys, or too large). */
        excluded: z.array(z.string()).optional(),
        /** Full commit sha of the delivered worktree (HEAD after delivery, ADE commit or agent's own). */
        commitSha: z.string().optional(),
      }),
    )
    .optional(),
  fastReview: FastReviewStateSchema.optional(),
  /** Fast mode: the configured values its fixed settings replaced, for running the job again. */
  configBeforeFast: RunConfigSchema.partial().optional(),
  /** Quality gate results (deslop / e2e / spec), one entry per evaluation. */
  gates: z.array(GateResultSchema).optional(),
  /** Stamped once the delivery step ran for a completed run (every deliveryMode); dependents may start. */
  deliverySettledAt: z.string().optional(),
  /** Ordered linked jobs: predecessors still being waited on (status stays "queued"). */
  dependencyWait: z
    .object({
      runIds: z.array(z.string()),
      since: z.string(),
    })
    .optional(),
  /** How many times the run was resumed after a restart. */
  resumeCount: z.number().int().nonnegative().optional(),
  /** Provider/model each role was switched to by quota fallback (role → providerModel id). */
  roleOverrides: z.record(z.string(), z.string()).optional(),
  /**
   * MEM-1: the memory wiring resolved for this run — the Paseo project root
   * (never a worktree), the Hindsight bank actually used and its source, the
   * bank slug, the Graphify server-side path and whether a graph exists there.
   */
  memoryContext: z
    .object({
      bankUrl: z.string(),
      bankSource: z.enum(["user", "project", "shared"]),
      projectSlug: z.string().optional(),
      projectRootPath: z.string().optional(),
      graphifyProjectPath: z.string().optional(),
      graphPresent: z.boolean(),
    })
    .optional(),
  /** Outcome of the run-summary retain on runs from before it was removed; no longer written. */
  memoryRetain: z
    .object({
      status: z.enum(["accepted", "failed"]),
      operationId: z.string().optional(),
      reason: z.string().optional(),
      at: z.string(),
    })
    .optional(),
  error: z.string().optional(),
});
export type AdeRun = z.infer<typeof AdeRunSchema>;

export const AdeRunSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  status: RunStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  targetCount: z.number().int().nonnegative(),
  targetNames: z.array(z.string()),
  currentRound: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  consensusReached: z.boolean(),
  taskCount: z.number().int().nonnegative(),
  completedTaskCount: z.number().int().nonnegative(),
  hasPendingGate: z.boolean(),
  sourceRunId: z.string().optional(),
  spec: SpecDocumentSchema.nullable().optional(),
  inputsUpdatedAt: z.string().optional(),
  formalProved: z.number().int().nonnegative().optional(),
  formalTotal: z.number().int().nonnegative().optional(),
  priority: z.number().int().optional(),
  intakeSource: IntakeSourceSchema.optional(),
  gatePolicy: GatePolicySchema.optional(),
  queuedAt: z.string().optional(),
  startedAt: z.string().optional(),
  resumeCount: z.number().int().nonnegative().optional(),
  /** Manual drag-and-drop ordering among equal-score waiters (0 = unset, 1..k = compact rank). */
  queueOrder: z.number().int().positive().optional(),
  error: z.string().optional(),
});
export type AdeRunSummary = z.infer<typeof AdeRunSummarySchema>;

export const ProviderOptionSchema = z.object({
  id: z.string(), // e.g. "antigravity/gemini-4-hydrogen"
  provider: z.string(),
  model: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
});
export type ProviderOption = z.infer<typeof ProviderOptionSchema>;

export const WorkspaceProfileSchema = z.object({
  workspaceId: z.string(),
  cwd: z.string(),
  projectName: z.string(),
  name: z.string().optional(),
  isGit: z.boolean(),
  instructionFiles: z.array(z.string()),
  hasGraphifyGraph: z.boolean(),
  graphifyGraphPath: z.string().optional(),
  memoryEndpoints: z.object({
    hindsight: z.boolean(),
    graphify: z.boolean(),
  }),
  runCount: z.number().int().nonnegative(),
  lastRunAt: z.string().optional(),
});
export type WorkspaceProfile = z.infer<typeof WorkspaceProfileSchema>;

export const listWorkspaceProfilesRpc = defineRpc({
  name: "ade.workspaces.profiles.list",
  input: z.object({}),
  output: z.object({
    profiles: z.array(WorkspaceProfileSchema),
  }),
});

export const listProvidersRpc = defineRpc({
  name: "ade.providers.list",
  input: z.object({}),
  output: z.object({
    providers: z.array(ProviderOptionSchema),
    suggestions: z.array(RoleSuggestionSchema).default([]),
  }),
});

export const listProjectPrefsRpc = defineRpc({
  name: "ade.projects.prefs.list",
  input: z.object({}),
  output: z.object({
    prefs: z.array(ProjectPrefsSchema),
  }),
});

export const saveProjectPrefsRpc = defineRpc({
  name: "ade.projects.prefs.save",
  // Partial update: omitted fields keep their saved values (ProjectPrefsStore.save
  // merges), so callers that only send document paths never wipe the other groups.
  input: ProjectPrefsSaveInputSchema,
  output: z.object({
    pref: ProjectPrefsSchema,
  }),
});

export const deleteProjectPrefsRpc = defineRpc({
  name: "ade.projects.prefs.delete",
  input: z.object({
    projectId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

/**
 * The stored per-project configuration (all six groups) for the ProjectConfigPanel.
 * Look up by Paseo projectId, or by rootPath (project root or any path inside it).
 */
export const getProjectConfigRpc = defineRpc({
  name: "ade.projects.config.get",
  input: z
    .object({
      projectId: z.string().min(1).optional(),
      rootPath: z.string().min(1).optional(),
    })
    .refine((v) => Boolean(v.projectId?.trim()) !== Boolean(v.rootPath?.trim()), {
      message: "Give either projectId or rootPath.",
    }),
  output: z.object({
    config: ProjectPrefsSchema.nullable(),
  }),
});

// ---------------------------------------------------------------------------
// Per-project memory status & ensure (Hindsight + Graphify)
// ---------------------------------------------------------------------------

export const HindsightBankCheckSchema = z.enum([
  "okWithMission",
  "okEmpty",
  "error",
  "unknownShape",
]);
export type HindsightBankCheck = z.infer<typeof HindsightBankCheckSchema>;

export const GraphifyMemoryStatusSchema = z.enum(["ready", "missing", "unavailable"]);
export type GraphifyMemoryStatus = z.infer<typeof GraphifyMemoryStatusSchema>;

/** Runtime probe/init status persisted in ~/.paseo/ade-project-memory-status.json. */
export const ProjectMemoryStatusSchema = z.object({
  projectId: z.string(),
  hindsight: z
    .object({
      bankUrl: z.string().optional(),
      sharedBank: z.boolean().optional(),
      bankCheck: HindsightBankCheckSchema.optional(),
      init: z.enum(["none", "updated", "skipped", "failed"]).optional(),
      checkedAt: z.string().optional(),
      note: z.string().optional(),
    })
    .optional(),
  graphify: z
    .object({
      status: GraphifyMemoryStatusSchema,
      checkedAt: z.string().optional(),
      hint: z.string().optional(),
      graphPath: z.string().optional(),
    })
    .optional(),
  updatedAt: z.string(),
});
export type ProjectMemoryStatus = z.infer<typeof ProjectMemoryStatusSchema>;

/** Effective memory config echoed to the ProjectConfigPanel. */
export const ProjectMemoryConfigEchoSchema = z.object({
  enabled: z.boolean(),
  hindsightEnabled: z.boolean(),
  hindsightUrl: z.string(),
  /** Effective bank endpoint: shared hindsightUrl unless hindsightBankUrl opted in. */
  bankUrl: z.string(),
  sharedBank: z.boolean(),
  hindsightAllowBankInit: z.boolean(),
  graphifyEnabled: z.boolean(),
  graphifyUrl: z.string(),
  scope: z.enum(["all_roles", "debate_only", "execution_only"]),
});
export type ProjectMemoryConfigEcho = z.infer<typeof ProjectMemoryConfigEchoSchema>;

const projectMemoryLookupShape = {
  projectId: z.string().min(1).optional(),
  rootPath: z.string().min(1).optional(),
};
const projectMemoryLookupRefine = (v: { projectId?: string; rootPath?: string }) =>
  Boolean(v.projectId?.trim()) || Boolean(v.rootPath?.trim());

/** Last recorded memory probe/init status for a project (no live probing). */
export const projectMemoryStatusRpc = defineRpc({
  name: "ade.projects.memory.status",
  input: z
    .object(projectMemoryLookupShape)
    .refine(projectMemoryLookupRefine, { message: "Give projectId or rootPath." }),
  output: z.object({
    status: ProjectMemoryStatusSchema.nullable(),
    memory: ProjectMemoryConfigEchoSchema,
  }),
});

/**
 * "Kiểm tra bộ nhớ": probe Hindsight (get_bank → guarded update_bank) and
 * Graphify for a project, persist the outcome, and return the fresh status.
 * Never fails the caller: unreachable endpoints degrade to recorded statuses.
 */
export const projectMemoryEnsureRpc = defineRpc({
  name: "ade.projects.memory.ensure",
  input: z
    .object({
      ...projectMemoryLookupShape,
      /** Extra workspace roots to probe for a local graphify graph. */
      rootDirs: z.array(z.string()).optional(),
    })
    .refine(projectMemoryLookupRefine, { message: "Give projectId or rootPath." }),
  output: z.object({
    status: ProjectMemoryStatusSchema,
    memory: ProjectMemoryConfigEchoSchema,
    hindsight: z
      .object({
        bankUrl: z.string(),
        sharedBank: z.boolean(),
        bankCheck: HindsightBankCheckSchema.optional(),
        updateBank: z.boolean(),
        retain: z.boolean(),
        deleteBank: z.literal(false),
        clearMemories: z.literal(false),
        ticketFailed: z.literal(false),
        status: z.enum(["ready", "registered", "skipped", "unavailable"]),
        detail: z.string().optional(),
      })
      .nullable(),
    graphify: z.object({
      status: GraphifyMemoryStatusSchema,
      hint: z.string(),
      graphPath: z.string().optional(),
    }),
  }),
});

export const scanDocsRpc = defineRpc({
  name: "ade.docs.scan",
  input: z.object({
    targets: z.array(WorkspaceTargetInputSchema),
    knowledgePaths: z.array(z.string()),
    referenceUrls: z.array(z.string()),
    docMaxFiles: z.number().int().min(5).max(100).optional(),
    docMaxCharsPerFile: z.number().int().min(1000).max(40000).optional(),
    docTotalMaxChars: z.number().int().min(5000).max(150000).optional(),
  }),
  output: z.object({
    docs: z.array(DocSourceItemSchema),
    totalChars: z.number().int().nonnegative(),
  }),
});

export const listRunsRpc = defineRpc({
  name: "ade.runs.list",
  input: z.object({}),
  output: z.object({
    runs: z.array(AdeRunSummarySchema),
  }),
});

export const getRunRpc = defineRpc({
  name: "ade.runs.get",
  input: z.object({
    runId: z.string(),
  }),
  output: z.object({
    run: AdeRunSchema.nullable(),
  }),
});

export const createRunRpc = defineRpc({
  name: "ade.runs.create",
  input: z.object({
    title: z.string().optional(),
    goal: z.string().min(1),
    targets: z.array(WorkspaceTargetInputSchema).default([]),
    projectTargets: z.array(ProjectTargetInputSchema).optional(),
    knowledgePaths: z.array(z.string()).default([]),
    referenceUrls: z.array(z.string()).default([]),
    primaryWorkspaceId: z.string().optional(),
    primaryProjectId: z.string().optional(),
    sourceRunId: z.string().optional(),
    specSeed: SpecSeedSchema.optional(),
    configOverrides: RunConfigSchema.partial().optional(),
  }),
  output: z.object({
    run: AdeRunSchema,
  }),
});

export const updateRunRpc = defineRpc({
  name: "ade.runs.update",
  input: z.object({
    runId: z.string(),
    title: z.string().optional(),
    goal: z.string().min(1).optional(),
    /** Kanban TODO cards: change queue priority (0–9). Only honored on unstarted queued runs. */
    priority: z.number().int().min(RUN_PRIORITY_MIN).max(RUN_PRIORITY_MAX).optional(),
    targets: z.array(WorkspaceTargetInputSchema).min(1).optional(),
    knowledgePaths: z.array(z.string()).optional(),
    referenceUrls: z.array(z.string()).optional(),
    primaryWorkspaceId: z.string().nullable().optional(),
    spec: SpecDocumentSchema.nullable().optional(),
    configOverrides: RunConfigSchema.partial().optional(),
  }),
  output: z.object({
    run: AdeRunSchema,
  }),
});

export const approveRunRpc = defineRpc({
  name: "ade.runs.approve",
  input: z.object({
    runId: z.string(),
    decision: z.enum(["approve", "revise", "cancel"]),
    note: z.string().optional(),
    selectedTaskIds: z.array(z.string()).optional(),
    /** Stale-card guard: reject if pendingGate.kind does not match (e.g., plan vs final). */
    expectedGateKind: z.enum(["plan", "final"]).optional(),
  }),
  output: z.object({
    run: AdeRunSchema,
  }),
});

export const cancelRunRpc = defineRpc({
  name: "ade.runs.cancel",
  input: z.object({
    runId: z.string(),
    /** Stale-card guard: reject if run.status does not match (e.g., card moved while dragging). */
    expectedStatus: RunStatusSchema.optional(),
  }),
  output: z.object({
    run: AdeRunSchema.nullable(),
  }),
});

export const deleteRunRpc = defineRpc({
  name: "ade.runs.delete",
  input: z.object({
    runId: z.string(),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const cleanupWorktreesRpc = defineRpc({
  name: "ade.runs.cleanup_worktrees",
  input: z.object({
    runId: z.string(),
    force: z.boolean().default(false),
  }),
  output: z.object({
    archivedWorkspaceIds: z.array(z.string()),
    errors: z.array(z.string()),
  }),
});

export const forumPostRpc = defineRpc({
  name: "ade.forum.post",
  input: z.object({
    runId: z.string(),
    threadId: z.string(),
    parentId: z.string().optional(),
    body: z.string().trim().min(1).max(4000),
  }),
  output: z.object({
    post: ForumPostSchema,
  }),
});

export const QueueStateSchema = z.object({
  paused: z.boolean(),
  pausedReason: z.string().optional(),
  pausedAt: z.string().optional(),
  consecutiveFailures: z.number().int().nonnegative(),
  maxActiveRuns: z.number().int().positive(),
  /** Runs holding a scheduler slot (working: docs, debate, execution). */
  activeRunIds: z.array(z.string()),
  /** Runs waiting for a slot, in start order. */
  waitingRunIds: z.array(z.string()),
  /** Queued runs held back by ordered linked jobs: run id → the run ids it waits for. */
  waitingOnDependencyRunIds: z
    .array(z.object({ runId: z.string(), waitingOnRunIds: z.array(z.string()) }))
    .default([]),
  /** Runs paused at an approval gate (they hold no slot). */
  gateRunIds: z.array(z.string()),
  /** False until the engine has a Paseo connection and has recovered interrupted runs. */
  engineReady: z.boolean(),
});
export type QueueState = z.infer<typeof QueueStateSchema>;

export const getQueueRpc = defineRpc({
  name: "ade.queue.get",
  input: z.object({}),
  output: z.object({ queue: QueueStateSchema }),
});

export const setQueuePausedRpc = defineRpc({
  name: "ade.queue.set_paused",
  input: z.object({ paused: z.boolean(), reason: z.string().max(200).optional() }),
  output: z.object({ queue: QueueStateSchema }),
});

export const setRunPriorityRpc = defineRpc({
  name: "ade.queue.set_priority",
  input: z.object({
    runId: z.string(),
    priority: z.number().int().min(RUN_PRIORITY_MIN).max(RUN_PRIORITY_MAX),
  }),
  output: z.object({ run: AdeRunSchema }),
});

export const reorderQueueRpc = defineRpc({
  name: "ade.queue.reorder",
  input: z.object({
    runId: z.string(),
    targetRunId: z.string(),
    position: z.enum(["before", "after"]),
  }),
  output: z.object({
    run: AdeRunSchema,
    queue: QueueStateSchema,
    /** Actual resulting order (may differ from request due to aging). */
    waitingRunIds: z.array(z.string()),
  }),
});

/** Reusable job presets (per project or for all projects). */
export const JobTemplateSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(60),
  description: z.string().max(300).default(""),
  /** null/absent: offered for every project. */
  projectId: z.string().nullable().optional(),
  priority: z.number().int().min(RUN_PRIORITY_MIN).max(RUN_PRIORITY_MAX).optional(),
  gatePolicy: GatePolicySchema.optional(),
  /** Prepended to the job goal as standing instructions. */
  instructions: z.string().max(4000).default(""),
  knowledgePaths: z.array(z.string()).default([]),
  referenceUrls: z.array(z.string()).default([]),
  configOverrides: RunConfigSchema.partial().default({}),
  builtIn: z.boolean().optional(),
  /** Default Conventional Commits type for jobs using this template. */
  commitType: CommitTypeSchema.optional(),
});
export type JobTemplate = z.infer<typeof JobTemplateSchema>;

export const listJobTemplatesRpc = defineRpc({
  name: "ade.templates.list",
  input: z.object({ projectId: z.string().optional() }),
  output: z.object({ templates: z.array(JobTemplateSchema) }),
});

export const saveJobTemplateRpc = defineRpc({
  name: "ade.templates.save",
  input: JobTemplateSchema.omit({ id: true, builtIn: true }).extend({ id: z.string().optional() }),
  output: z.object({ template: JobTemplateSchema }),
});

export const deleteJobTemplateRpc = defineRpc({
  name: "ade.templates.delete",
  input: z.object({ id: z.string() }),
  output: z.object({ deleted: z.boolean() }),
});

export const SubmitJobInputSchema = z.object({
  /** Job template id or name (see ade.templates.list). */
  template: z.string().max(80).optional(),
  title: z.string().max(120).optional(),
  goal: z.string().trim().min(1).max(20_000),
  /** Paseo project id; or give projectPath (project root or any path inside it). */
  projectId: z.string().optional(),
  projectPath: z.string().optional(),
  priority: z.number().int().min(RUN_PRIORITY_MIN).max(RUN_PRIORITY_MAX).optional(),
  gatePolicy: GatePolicySchema.optional(),
  specSeed: SpecSeedSchema.optional(),
  knowledgePaths: z.array(z.string()).default([]),
  referenceUrls: z.array(z.string()).default([]),
  submittedBy: z.string().max(120).optional(),
  dedupeKey: z.string().max(200).optional(),
  configOverrides: RunConfigSchema.partial().optional(),
  /** Conventional Commits type for ADE's local commit (feat, fix, chore, docs, …; "bug" = fix). */
  commitType: CommitTypeSchema.optional(),
  /** Ordered linked jobs: run ids this job waits for before it may start (resolved at intake). */
  dependsOn: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
});
export type SubmitJobInput = z.infer<typeof SubmitJobInputSchema>;

export const submitJobRpc = defineRpc({
  name: "ade.jobs.submit",
  // Callers that do not say where a job comes from are treated as "rpc" (capped by
  // intakeMaxGatePolicy); the Queue view sends "ui" explicitly.
  input: SubmitJobInputSchema.extend({ source: IntakeSourceSchema.default("rpc") }),
  output: z.object({
    run: AdeRunSchema,
    /** True when an active run with the same dedupeKey already existed and was returned instead. */
    deduplicated: z.boolean(),
  }),
});

/** Formats ADE reads job lists from (inbox folder files and ade.jobs.import). */
export const JobFileFormatSchema = z.enum(["json", "csv", "md"]);
export type JobFileFormat = z.infer<typeof JobFileFormatSchema>;

/**
 * Queue every job in a JSON, CSV or Markdown job list (see docs/continuous-mode.md, "Job files").
 * All rows are validated first: if any row is invalid nothing is queued and the error lists the rows.
 */
export const importJobsRpc = defineRpc({
  name: "ade.jobs.import",
  input: z
    .object({
      /** Path of the job file on the daemon host; or give `content`. */
      path: z.string().optional(),
      content: z.string().max(500_000).optional(),
      /** Default: from the file extension, else guessed from the content. */
      format: JobFileFormatSchema.optional(),
      /** Project for rows without their own `project`; default: the project containing `path`. */
      projectId: z.string().optional(),
      projectPath: z.string().optional(),
      submittedBy: z.string().max(120).optional(),
      /** True: every row after the first waits for the previous row (ordered linked jobs). */
      sequential: z.boolean().optional(),
    })
    .refine((v) => Boolean(v.path?.trim()) !== Boolean(v.content?.trim()), {
      message: "Give either path or content.",
    }),
  output: z.object({
    runs: z.array(AdeRunSchema),
    /** Rows matching a still-active run with the same id; not queued again. */
    deduplicated: z.number().int().nonnegative(),
  }),
});

// ---------------------------------------------------------------------------
// Quality-gate setup (ade-config v9): tool preflight and installer sessions.
// ---------------------------------------------------------------------------

export const SetupSessionStatusSchema = z.enum([
  "launching",
  "running",
  "reported",
  "applied",
  "failed",
  "refused",
]);
export type SetupSessionStatus = z.infer<typeof SetupSessionStatusSchema>;

/** One audited event of a setup session (launch, permission decision, report, apply). */
export const SetupAuditEntrySchema = z.object({
  at: z.string(),
  kind: z.enum(["launch", "permission", "report", "apply", "note"]),
  summary: z.string(),
  /** Permission verdict when kind === "permission". */
  verdict: z.enum(["auto", "needs_bypass", "deny"]).optional(),
  requestId: z.string().optional(),
});
export type SetupAuditEntry = z.infer<typeof SetupAuditEntrySchema>;

/** A path the installer reported, with ADE's verification result. */
export const SetupReportPathSchema = z.object({
  /** Settings key the path belongs to (e.g. "qualityGates.deslop.binaryPath"). */
  setting: z.string(),
  /** Absolute path the installer found or installed. */
  path: z.string(),
  verified: z.boolean(),
  /** Whether the path resolved inside setupAllowedRoots ∪ projectPath ∪ PATH (recomputed at apply). */
  inRoots: z.boolean().optional(),
  detail: z.string().optional(),
});
export type SetupReportPath = z.infer<typeof SetupReportPathSchema>;

/**
 * One installer session: an agent that detects/configures the quality-gate tools on the
 * user's machine and reports candidate paths. ADE verifies the report and only then —
 * after `ade.gates.setup.apply` or with `setupAutoApply` — writes the settings.
 */
export const SetupSessionSchema = z.object({
  id: z.string(),
  projectPath: z.string(),
  tools: z.array(z.string()),
  sandboxHome: z.string().optional(),
  agentId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  status: SetupSessionStatusSchema,
  report: z
    .object({
      paths: z.array(SetupReportPathSchema),
      notes: z.string().optional(),
    })
    .optional(),
  appliedAt: z.string().optional(),
  error: z.string().optional(),
  audit: z.array(SetupAuditEntrySchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SetupSession = z.infer<typeof SetupSessionSchema>;

/** Result of one tool probe in `ade.gates.preflight`. */
export const GatePreflightCheckSchema = z.object({
  id: z.enum(["deslop", "antt", "antt-core", "e2e"]),
  label: z.string(),
  status: z.enum(["ok", "missing", "error", "skipped"]),
  detail: z.string(),
  command: z.array(z.string()).optional(),
});
export type GatePreflightCheck = z.infer<typeof GatePreflightCheckSchema>;

export const gatesPreflightRpc = defineRpc({
  name: "ade.gates.preflight",
  input: z.object({}),
  output: z.object({
    checks: z.array(GatePreflightCheckSchema),
    at: z.string(),
  }),
});

export const gatesSessionsListRpc = defineRpc({
  name: "ade.gates.sessions.list",
  input: z.object({}),
  output: z.object({
    sessions: z.array(SetupSessionSchema),
  }),
});

/** Launch the gate-tools installer agent (asking mode only). */
export const gatesSetupRpc = defineRpc({
  name: "ade.gates.setup",
  input: z.object({
    projectPath: z.string().min(1),
    tools: z.array(z.string().min(1)).min(1).max(12),
    sandboxHome: z.string().optional(),
  }),
  output: z.object({
    session: SetupSessionSchema,
  }),
});

/**
 * Apply a reported setup: ADE re-verifies every path (absolute, inside the allowed roots,
 * ADE's own check passes) and writes the settings only then — immediately on `confirmed`,
 * or without asking when `setupAutoApply` is on.
 */
export const gatesSetupApplyRpc = defineRpc({
  name: "ade.gates.setup.apply",
  input: z.object({
    sessionId: z.string().min(1),
  }),
  output: z.object({
    session: SetupSessionSchema,
    applied: z.boolean(),
    reason: z.string().optional(),
  }),
});
/**
 * Lightweight liveness probe for the UI header and local scripts: starts the
 * engine (same bootstrap path as `ade.queue.get`) and reports the live queue /
 * circuit-breaker state. The 24/7 restart wake goes through a Paseo scheduled
 * agent calling `ade_job_status`, not this RPC.
 */
export const loopPingRpc = defineRpc({
  name: "ade.loop.ping",
  input: z.object({}),
  output: z.object({
    /** True once the engine finished bootstrap (settings read, interrupted runs resumed). */
    engineStarted: z.boolean(),
    paused: z.boolean(),
    /** Consecutive failed runs since the last completed one (circuit breaker counter). */
    failureStreak: z.number().int().nonnegative(),
    /** Consecutive failures that auto-pause the queue (0 disables the breaker). */
    pauseQueueAfterFailures: z.number().int().nonnegative(),
    activeCount: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    waitingCount: z.number().int().nonnegative(),
  }),
});
export type LoopPingResult = z.infer<typeof loopPingRpc.output>;

export const AdeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("queue_updated"),
    queue: QueueStateSchema,
  }),
  z.object({
    type: z.literal("runs_updated"),
    runs: z.array(AdeRunSummarySchema),
  }),
  z.object({
    type: z.literal("run_updated"),
    run: AdeRunSchema,
  }),
]);
export type AdeEvent = z.infer<typeof AdeEventSchema>;

export * from "./forum";
export * from "./formal";
export * from "./kanban";

export const adeEventsSub = defineSubscription({
  name: "ade.events",
  input: z.object({
    runId: z.string().optional(),
  }),
  event: AdeEventSchema,
});
