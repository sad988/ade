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

export const DebateMessageSchema = z.object({
  id: z.string(),
  round: z.number().int().positive(),
  role: DebateRoleSchema,
  agentId: z.string().nullable(),
  provider: z.string(),
  title: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  verdict: DebateVerdictSchema.optional(),
  summary: z.string(),
  fullText: z.string(),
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

export const ProjectPrefsSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  rootPath: z.string(),
  knowledgePaths: z.array(z.string()).default([]),
  referenceUrls: z.array(z.string()).default([]),
  updatedAt: z.string(),
});
export type ProjectPrefs = z.infer<typeof ProjectPrefsSchema>;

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
  graphifyEnabled: z.boolean().optional(),
  graphifyUrl: z.string().optional(),
  scope: z.enum(["all_roles", "debate_only", "execution_only"]).optional(),
});
export type MemoryRunConfig = z.infer<typeof MemoryRunConfigSchema>;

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
  agentPermissionMode: AgentPermissionModeSchema.optional(),
  memory: MemoryRunConfigSchema.optional(),
  verification: z
    .object({
      mode: VerificationModeSchema,
      maxProofAttempts: z.number().int().min(1).max(6).optional(),
      conformanceMode: ConformanceModeSchema.optional(),
    })
    .optional(),
});
export type RunConfig = z.infer<typeof RunConfigSchema>;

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
  agreedPlanSummary: z.string(),
  tasksPlan: z.array(WorkspaceTaskPlanSchema),
  executions: z.array(WorkspaceTaskExecutionSchema),
  pendingGate: ApprovalGateSchema.nullable(),
  gateHistory: z.array(ApprovalGateSchema),
  logs: z.array(RunLogEntrySchema),
  forum: ForumStateSchema.default({ threads: [], posts: [] }),
  /** Formal verification state (AnTT model proofs); null when verification is off. */
  formal: FormalStateSchema.nullable().optional(),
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
  input: z.object({
    projectId: z.string().min(1),
    projectName: z.string().min(1),
    rootPath: z.string().min(1),
    knowledgePaths: z.array(z.string()).default([]),
    referenceUrls: z.array(z.string()).default([]),
  }),
  output: z.object({
    pref: ProjectPrefsSchema,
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
  }),
  output: z.object({
    run: AdeRunSchema,
  }),
});

export const cancelRunRpc = defineRpc({
  name: "ade.runs.cancel",
  input: z.object({
    runId: z.string(),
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

export const AdeEventSchema = z.discriminatedUnion("type", [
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

export const adeEventsSub = defineSubscription({
  name: "ade.events",
  input: z.object({
    runId: z.string().optional(),
  }),
  event: AdeEventSchema,
});
