import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PaseoAgentHandle, PaseoAgentRunResult, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import {
  type AdeRun,
  type ApprovalGate,
  type DebateMessage,
  firstExecutionTarget,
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
import type { adeSettingsSchema } from "../shared/settings";
import {
  buildCriticPrompt,
  buildExecutorPrompt,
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
import { mergeUniqueStrings, scanDocumentation } from "./docs-reader";
import {
  buildAgentMcpServers,
  recallMemory,
  resolveMemoryConfig,
  retainMemory,
  type AgentMemoryRole,
  type AdeMcpServers,
  type ResolvedMemoryConfig,
} from "./memory";
import { resolveRoleLaunches, type ResolvedRoleLaunch } from "./provider-selector";
import type { ProjectPrefsStore } from "./project-prefs";
import type { AdeRunStore } from "./store";
import type { WorkspaceProfileStore } from "./workspace-profiles";

const execFileAsync = promisify(execFile);
const AGENT_TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_TURN_ATTEMPTS = 3;
const TURN_RETRY_DELAY_MS = 2_000;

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

export class AdeDebateEngine {
  private readonly paseo: PaseoApi;
  private readonly store: AdeRunStore;
  private readonly settings: PluginSettings<typeof adeSettingsSchema>;
  private readonly notifications: PluginNotifications;
  private readonly workspaceProfiles: WorkspaceProfileStore | null;
  private readonly projectPrefs: ProjectPrefsStore | null;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly resolveTimeoutMs: (minutes: number) => number;

  constructor(deps: {
    paseo: PaseoApi;
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    notifications: PluginNotifications;
    workspaceProfiles?: WorkspaceProfileStore | null;
    projectPrefs?: ProjectPrefsStore | null;
    resolveTimeoutMs?: (minutes: number) => number;
  }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
    this.settings = deps.settings;
    this.notifications = deps.notifications;
    this.workspaceProfiles = deps.workspaceProfiles ?? null;
    this.projectPrefs = deps.projectPrefs ?? null;
    this.resolveTimeoutMs = deps.resolveTimeoutMs ?? ((minutes) => minutes * 60_000);
  }

  dispose(): void {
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
  }): Promise<AdeRun> {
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

      // Persist document paths/URLs per primary project for future runs
      if (this.projectPrefs) {
        this.projectPrefs.save({
          projectId: primaryProject.projectId,
          projectName: primaryProject.projectName,
          rootPath: primaryProject.rootPath,
          knowledgePaths: perRunKnowledge,
          referenceUrls: perRunUrls,
        });
      }

      const createdTargets: WorkspaceTargetInput[] = [];
      let mappedPrimaryWsId: string | undefined;

      for (const pt of input.projectTargets) {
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
        const branchName = `ade/${runId.slice(-6)}-${sanitizeBranchSlug(pt.projectName)}`;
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
            bootstrapLogs.push({
              id: makeId("log"),
              timestamp: new Date().toISOString(),
              level: "info",
              message: `Created new worktree workspace "${ws.name ?? ws.id}" (branch: ${branchName}) for project "${pt.projectName}".`,
            });
          } catch (err) {
            bootstrapLogs.push({
              id: makeId("log"),
              timestamp: new Date().toISOString(),
              level: "warn",
              message: `Worktree workspace creation failed for "${pt.projectName}" (${err instanceof Error ? err.message : String(err)}); falling back to directory workspace.`,
            });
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
          bootstrapLogs.push({
            id: makeId("log"),
            timestamp: new Date().toISOString(),
            level: "info",
            message: `Created new workspace "${ws.name ?? ws.id}" for project "${pt.projectName}".`,
          });
        }

        const target: WorkspaceTargetInput = {
          workspaceId: ws.id,
          cwd: ws.directory ?? pt.rootPath,
          name: ws.name ?? `${pt.projectName} (${runId.slice(-6)})`,
          projectName: pt.projectName,
          isGit: pt.isGit,
          targetRole: "full",
        };
        createdTargets.push(target);
        if (pt.projectId === primaryProject.projectId) {
          mappedPrimaryWsId = ws.id;
        }
      }

      resolvedTargets = createdTargets;
      resolvedPrimaryWorkspaceId = mappedPrimaryWsId;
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
      logs: [
        ...bootstrapLogs,
        {
          id: makeId("log"),
          timestamp: now,
          level: "info",
          message: `Created run "${derivedTitle}" targeting ${resolvedTargets.length} workspace(s).`,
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
    targets?: WorkspaceTargetInput[];
    knowledgePaths?: string[];
    referenceUrls?: string[];
    primaryWorkspaceId?: string | null;
    spec?: SpecDocument | null;
    configOverrides?: Partial<RunConfig>;
  }): Promise<AdeRun> {
    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;

    const updated = this.store.mutate(input.runId, (run) => {
      if (run.status !== "completed" && run.status !== "failed" && run.status !== "canceled") {
        throw new Error(
          `Cannot update run ${run.id} while status is "${run.status}". Only completed, failed, or canceled runs can be edited.`,
        );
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
    return updated;
  }

  resolveApproval(input: {
    runId: string;
    decision: "approve" | "revise" | "cancel";
    note?: string;
    selectedTaskIds?: string[];
  }): AdeRun {
    const run = this.store.get(input.runId);
    if (!run) {
      throw new Error(`Run not found: ${input.runId}`);
    }

    const pending = this.pendingApprovals.get(input.runId);
    if (!pending) {
      throw new Error(`Run ${input.runId} is not waiting for approval.`);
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

  cancelRun(runId: string): AdeRun | null {
    const controller = this.activeAbortControllers.get(runId);
    controller?.abort();
    const pending = this.pendingApprovals.get(runId);
    if (pending) {
      pending.cleanup();
      pending.resolve({ decision: "cancel", note: "Canceled by user." });
      this.pendingApprovals.delete(runId);
    }
    return this.store.mutate(runId, (run) => {
      if (run.status !== "completed" && run.status !== "failed") {
        run.status = "canceled";
        run.pendingGate = null;
      }
    });
  }

  async cleanupWorktrees(
    runId: string,
    force = false,
  ): Promise<{ archivedWorkspaceIds: string[]; errors: string[] }> {
    const run = this.store.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    const archivedWorkspaceIds: string[] = [];
    const errors: string[] = [];

    const uniqueWorktreeIds = Array.from(
      new Set(
        run.executions
          .filter((ex) => ex.isWorktree && ex.executionWorkspaceId)
          .map((ex) => ex.executionWorkspaceId!),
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

  private waitForGate(
    runId: string,
    kind: "plan" | "final",
    summary: string,
    signal: AbortSignal,
  ): Promise<{
    decision: "approve" | "revise" | "cancel";
    note?: string;
    selectedTaskIds?: string[];
  }> {
    const existingRun = this.store.get(runId);
    const timeoutMinutes = existingRun?.config.approvalTimeoutMinutes ?? 5;
    const timeoutAction =
      kind === "plan"
        ? (existingRun?.config.onPlanTimeout ?? "auto_approve")
        : (existingRun?.config.onFinalTimeout ?? "auto_approve");
    const timeoutMs =
      timeoutMinutes > 0 && timeoutAction !== "keep_waiting"
        ? this.resolveTimeoutMs(timeoutMinutes)
        : 0;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = timeoutMs > 0 ? new Date(nowMs + timeoutMs).toISOString() : undefined;

    const gate: ApprovalGate = {
      kind,
      requestedAt: now,
      ...(expiresAt ? { expiresAt, timeoutAction } : {}),
      summary,
    };

    this.store.mutate(runId, (run) => {
      run.status = kind === "plan" ? "awaiting_plan_approval" : "awaiting_final_approval";
      run.pendingGate = gate;
      run.logs.push({
        id: makeId("log"),
        timestamp: now,
        level: "info",
        message:
          kind === "plan"
            ? `Paused at Semi-auto Gate 1: awaiting plan approval${timeoutMs > 0 ? ` (${timeoutMinutes}m timeout -> ${timeoutAction})` : ""}.`
            : `Paused at Semi-auto Gate 2: awaiting final approval${timeoutMs > 0 ? ` (${timeoutMinutes}m timeout -> ${timeoutAction})` : ""}.`,
      });
    });

    const run = this.store.get(runId);
    void this.notifications
      .send({
        title: kind === "plan" ? "ADE Plan Ready for Approval" : "ADE Execution Ready for Review",
        body: `${run?.title ?? runId}: ${summary.slice(0, 120)}${timeoutMs > 0 ? ` (auto-${timeoutAction === "auto_approve" ? "proceeds" : "cancels"} in ${timeoutMinutes}m)` : ""}`,
        key: `ade-gate-${runId}-${kind}`,
      })
      .catch((err) => console.error("[ADE] Notification error:", err));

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

      const finish = (
        result: {
          decision: "approve" | "revise" | "cancel";
          note?: string;
          selectedTaskIds?: string[];
        },
        recordedDecision: ApprovalGate["decision"],
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pendingApprovals.delete(runId);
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
          const note = isAutoApprove
            ? `Auto-approved after ${timeoutMinutes}m without user response.`
            : `Canceled after ${timeoutMinutes}m without user response.`;
          this.store.appendLog(runId, "warn", note);
          void this.notifications
            .send({
              title: isAutoApprove
                ? `ADE Auto-Approved (${timeoutMinutes}m timeout)`
                : `ADE Timed Out (${timeoutMinutes}m)`,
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

      this.pendingApprovals.set(runId, {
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
      });
    });
  }

  private async executeRunLifecycle(runId: string, signal: AbortSignal): Promise<void> {
    try {
      const initialRun = this.store.get(runId);
      if (!initialRun) return;

      // 1. Read Documentation
      this.store.mutate(runId, (r) => {
        r.status = "reading_docs";
      });
      this.store.appendLog(runId, "info", "Scanning workspace docs, knowledge paths, and URLs...");

      const settingsState = await this.settings.read();
      const s = settingsState.status === "ready" ? settingsState.values : null;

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

      const effectiveSpecMode = initialRun.config.specMode ?? s?.specMode ?? "embedded";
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

      // Resolve memory integration (hindsight + graphify)
      const memoryCfg = resolveMemoryConfig(s, initialRun.config.memory);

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
        const memorySection = await recallMemory(memoryCfg, recallQuery, { signal });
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

      // Resolve providers & models
      const permissionMode =
        initialRun.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
      const launches = await resolveRoleLaunches(
        this.paseo,
        {
          proposer: initialRun.config.proposerProvider,
          critic: initialRun.config.criticProvider,
          synthesizer: initialRun.config.synthesizerProvider,
          executor: initialRun.config.executorProvider,
          reviewer: initialRun.config.reviewerProvider,
        },
        { permissionMode },
      );
      this.store.appendLog(
        runId,
        "info",
        `Debate panel: Proposer=${launches.proposer.providerModel}, Critic=${launches.critic.providerModel}, Executor=${launches.executor.providerModel}, Reviewer=${launches.reviewer.providerModel}`,
      );

      // 2. Debate Loop (supports human revision loop at Gate 1!)
      let debateLoopActive = true;
      let humanFeedbackNote: string | undefined;
      let debateState: {
        proposerAgent?: PaseoAgentHandle;
        criticAgent?: PaseoAgentHandle;
        latestProposalText: string;
        latestCriticFeedback: string;
      } = {
        latestProposalText: "",
        latestCriticFeedback: "",
      };

      while (debateLoopActive) {
        await this.runDebateLoop(
          runId,
          launches,
          memoryCfg,
          debateState,
          humanFeedbackNote,
          signal,
          effectiveSpecMode,
        );
        if (signal.aborted) throw new Error("Run canceled.");

        const currentRun = this.store.get(runId);
        if (!currentRun) return;

        if (!currentRun.config.requirePlanApproval) {
          debateLoopActive = false;
          break;
        }

        const planBaseSummary =
          currentRun.agreedPlanSummary || `Plan with ${currentRun.tasksPlan.length} task(s) ready.`;
        const planGateSummary =
          effectiveSpecMode !== "off" && currentRun.spec?.markdown.trim()
            ? `${planBaseSummary}\n\n## Specification: ${currentRun.spec.title}\n${capSpecMarkdown(currentRun.spec.markdown, MAX_PROMPT_SPEC_CHARS)}`
            : planBaseSummary;

        const gateDecision = await this.waitForGate(
          runId,
          "plan",
          planGateSummary,
          signal,
        );

        if (gateDecision.decision === "cancel") {
          this.store.mutate(runId, (r) => {
            r.status = "canceled";
          });
          return;
        }

        if (gateDecision.decision === "revise") {
          humanFeedbackNote = gateDecision.note || "Please revise the plan based on user review.";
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
        debateLoopActive = false;
      }

      // 3. Execution + Review Loop across workspaces
      let executionActive = true;
      let finalRevisionNote: string | undefined;

      while (executionActive) {
        await this.runWorkspaceExecutions(runId, launches, memoryCfg, finalRevisionNote, signal);
        if (signal.aborted) throw new Error("Run canceled.");

        const postExecRun = this.store.get(runId);
        if (!postExecRun) return;

        const failedCount = postExecRun.executions.filter((e) => e.status === "failed").length;
        const completedCount = postExecRun.executions.filter((e) => e.status === "completed").length;

        if (!postExecRun.config.requireFinalApproval) {
          this.store.mutate(runId, (r) => {
            r.status = failedCount > 0 && completedCount === 0 ? "failed" : "completed";
          });
          if (postExecRun.executions.some((e) => e.status === "completed")) {
            await this.maybeRetainMemory(runId, memoryCfg);
          }
          executionActive = false;
          break;
        }

        const finalGate = await this.waitForGate(
          runId,
          "final",
          `${completedCount}/${postExecRun.executions.length} task(s) completed${failedCount > 0 ? `, ${failedCount} failed` : ""}. Review diffs before finalizing.`,
          signal,
        );

        if (finalGate.decision === "cancel") {
          this.store.mutate(runId, (r) => {
            r.status = "canceled";
          });
          return;
        }

        if (finalGate.decision === "revise") {
          finalRevisionNote = finalGate.note || "Please address the user's final review notes.";
          this.store.appendLog(runId, "info", `User requested execution revision: ${finalRevisionNote}`);
          continue;
        }

        this.store.mutate(runId, (r) => {
          r.status = "completed";
        });
        this.store.appendLog(runId, "info", "Run approved and completed.");
        await this.maybeRetainMemory(runId, memoryCfg);
        executionActive = false;
      }
    } catch (error) {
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
    }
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
      { specMode: effectiveSpecMode },
    );

    for (let round = startRound; round <= targetEndRound; round++) {
      if (signal.aborted) throw new Error("Run canceled.");
      this.store.mutate(runId, (r) => {
        r.currentRound = round;
      });
      this.store.appendLog(runId, "info", `Starting Debate Round ${round}...`);

      // Proposer turn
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
            })
          : buildProposerRevisionPrompt({
              round,
              criticFeedback: state.latestCriticFeedback || "Refine the plan.",
              userNote: round === startRound ? humanFeedbackNote : undefined,
              specMode: effectiveSpecMode,
            });
      const proposerPrompt = debateReplies
        ? `${baseProposerPrompt}\n\n${debateReplies}`
        : baseProposerPrompt;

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
            { specMode: effectiveSpecMode },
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
            { specMode: effectiveSpecMode },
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

    let persistedSpecInfo: { title: string; version: number; length: number } | null = null;
    this.store.mutate(runId, (r) => {
      r.consensusReached = consensus;
      r.agreedPlanSummary = finalSummary;
      r.tasksPlan = finalTasks;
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
  ): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return;

    this.store.mutate(runId, (r) => {
      r.status = "executing";
      if (r.executions.length === 0 || !revisionNote) {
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
        const promise = this.executeSingleTask({
          runId,
          task,
          launches,
          memory,
          completedOutputs,
          revisionNote,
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
        const branchName = task.branchName ?? `ade/${runId.slice(-6)}-${task.id}`;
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

      const basePrompt = revisionNote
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
          });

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

      // Holistic verification loop (Reviewer vs Executor) over the whole task.
      for (let cycle = 1; cycle <= run.config.maxReviewCycles; cycle++) {
        if (signal.aborted) throw new Error("Run canceled.");

        updateTask((ex) => {
          ex.status = "reviewing";
          ex.reviewCycles = cycle;
          ex.reviewerProvider = launches.reviewer.providerModel;
        });

        const reviewer = await ensureReviewer();
        const reviewPrompt = buildReviewerPrompt({
          goal: run.goal,
          taskTitle: task.title,
          taskDescription: task.description,
          acceptanceCriteria: task.acceptanceCriteria,
          executorOutput: latestExecOutput,
          diffStat: diff.diffStat,
          spec: activeSpec,
        });

        const reviewPostId = makeId("post");
        const { text: reviewText, parsed: parsedReview } = await this.forumTurn(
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

        if (cycle < run.config.maxReviewCycles) {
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
