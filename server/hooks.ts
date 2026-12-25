import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  defineAgentTool,
  type PluginHookEvents,
  type PluginNotifications,
  type PluginServerContext,
  type PluginSettings,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type { PaseoApi } from "@getpaseo/client";
import {
  type AdeRun,
  FORMAL_TASK_ID,
  GatePolicySchema,
  isExecutionTarget,
  normalizeCommitType,
  type QueueState,
  RUN_PRIORITY_MAX,
  RUN_PRIORITY_MIN,
  SpeedModeSchema,
  type SubmitJobInput,
} from "../shared/contracts";
import type { adeSettingsSchema } from "../shared/settings";
import { isWithinRoot, readDocSafe, resolveUserPath } from "./docs-reader";
import {
  anttConfigFromSettings,
  anttEnv,
  ensureSpecProject,
  FORMAL_LIBRARY_NAME,
  runAnttForAgent,
  specProjectDirForRun,
  writeSpecSource,
} from "./formal";
import { runProcess } from "./process-runner";
import { applySetupReport, verifySetupPaths } from "./gates/gate-setup";
import {
  classifySetupPermission,
  DESTRUCTIVE_COMMAND_PATTERNS,
  tokenizeShell,
  type SetupPermissionVerdict,
} from "./gates/quality-gates";
import type { AdeRunStore } from "./store";

type PermissionRequest = PluginHookEvents["agent.permission.before"]["request"];

const FILE_MUTATING_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "write_to_file",
  "create_file",
  "save_file",
  "append_file",
  "edit",
  "edit_file",
  "multi_edit",
  "multiedit",
  "str_replace",
  "str_replace_editor",
  "str_replace_based_edit_tool",
  "replace_file_content",
  "multi_replace_file_content",
  "patch",
  "apply_patch",
  "notebook_edit",
  "notebookedit",
  "delete_file",
  "remove_file",
  "unlink",
  "rename_file",
  "move_file",
  "copy_file",
  "mkdir",
  "make_directory",
  "create_directory",
  "touch",
]);

const PATH_INPUT_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "notebook_path",
  "notebookpath",
  "target_file",
  "targetfile",
  "destination",
  "dest",
  "source",
  "src",
  "to",
  "from",
  "file",
  "dir",
  "directory",
  "cwd",
  "worktreepath",
  "paths",
  "files",
]);

/**
 * ADE agents run without a person watching. A plan-mode exit (e.g. Claude's ExitPlanMode) or a
 * question to the user would wait forever, so ADE declines it with an instruction to continue.
 * Returns the deny message, or null when the request is not one of those.
 */
export function unattendedPermissionReply(request: Pick<PermissionRequest, "kind" | "name">): string | null {
  if (request.kind === "plan" || request.name === "ExitPlanMode") {
    return "ADE runs this agent unattended and read-only (plan mode). Do not leave plan mode: write your complete answer, including the full plan, as your normal reply text.";
  }
  if (request.kind === "question" || request.name === "AskUserQuestion") {
    return "No human is available during this ADE run. Pick the most reasonable option, state the assumption in your reply, and continue.";
  }
  return null;
}

export function extractShellCommands(request: PermissionRequest): string[] {
  const commands: string[] = [];
  const input = request.input as Record<string, unknown> | undefined;
  if (input) {
    for (const key of ["command", "cmd", "script"]) {
      const val = input[key];
      if (typeof val === "string" && val.trim()) {
        commands.push(val.trim());
      }
    }
  }

  const detail = request.detail;
  if (detail) {
    if (detail.type === "shell" && typeof detail.command === "string" && detail.command.trim()) {
      commands.push(detail.command.trim());
    } else if (detail.type === "worktree_setup" && Array.isArray(detail.commands)) {
      for (const entry of detail.commands) {
        if (typeof entry.command === "string" && entry.command.trim()) {
          commands.push(entry.command.trim());
        }
      }
    }
  }

  return commands;
}

export function findDestructiveCommand(request: PermissionRequest): string | null {
  for (const cmd of extractShellCommands(request)) {
    if (DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(cmd))) {
      return cmd;
    }
  }
  return null;
}

function normalizeToolLeaf(name: string): string {
  let leaf = name.trim();
  const dunderIdx = leaf.lastIndexOf("__");
  if (dunderIdx !== -1) leaf = leaf.slice(dunderIdx + 2);
  for (const sep of [":", "/", "."]) {
    const idx = leaf.lastIndexOf(sep);
    if (idx !== -1) leaf = leaf.slice(idx + 1);
  }
  return leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}

export function isFileMutatingTool(request: PermissionRequest): boolean {
  if (request.detail?.type === "edit" || request.detail?.type === "write") {
    return true;
  }
  if (
    request.detail?.type === "read" ||
    request.detail?.type === "search" ||
    request.detail?.type === "fetch" ||
    request.detail?.type === "plan"
  ) {
    return false;
  }
  return FILE_MUTATING_TOOL_NAMES.has(normalizeToolLeaf(request.name));
}

function collectPatchPaths(patchText: string, out: string[]): void {
  const regex = /^(?:\*\*\* (?:Update|Add|Delete) File:|\*\*\* Move to:|\+\+\+ b\/|--- a\/)\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(patchText)) !== null) {
    const candidate = match[1]?.trim();
    if (candidate && candidate !== "/dev/null") {
      out.push(candidate);
    }
  }
}

function collectInputPaths(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectInputPaths(item, out, depth + 1);
    }
    return;
  }

  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const lowerKey = key.toLowerCase();
    if (PATH_INPUT_KEYS.has(lowerKey)) {
      if (typeof raw === "string" && raw.trim()) {
        out.push(raw.trim());
      } else if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === "string" && item.trim()) {
            out.push(item.trim());
          } else if (item && typeof item === "object") {
            collectInputPaths(item, out, depth + 1);
          }
        }
      }
      continue;
    }

    if ((lowerKey === "patch" || lowerKey === "patchtext" || lowerKey === "diff") && typeof raw === "string") {
      collectPatchPaths(raw, out);
      continue;
    }

    if (raw && typeof raw === "object") {
      collectInputPaths(raw, out, depth + 1);
    }
  }
}

export function extractPathCandidates(request: PermissionRequest): string[] {
  const paths: string[] = [];

  if (request.input) {
    collectInputPaths(request.input, paths);
  }

  const detail = request.detail;
  if (detail) {
    if ((detail.type === "edit" || detail.type === "write") && typeof detail.filePath === "string" && detail.filePath.trim()) {
      paths.push(detail.filePath.trim());
    } else if (detail.type === "shell" && typeof detail.cwd === "string" && detail.cwd.trim()) {
      paths.push(detail.cwd.trim());
    } else if (detail.type === "worktree_setup") {
      if (typeof detail.worktreePath === "string" && detail.worktreePath.trim()) {
        paths.push(detail.worktreePath.trim());
      }
      for (const entry of detail.commands) {
        if (typeof entry.cwd === "string" && entry.cwd.trim()) {
          paths.push(entry.cwd.trim());
        }
      }
    }
  }

  return Array.from(new Set(paths));
}

function resolveCandidateAgainstBase(candidate: string, baseCwd: string): string {
  const trimmed = candidate.trim();
  if (path.isAbsolute(trimmed) || trimmed === "~" || trimmed.startsWith("~/")) {
    return resolveUserPath(trimmed);
  }
  return path.resolve(resolveUserPath(baseCwd), trimmed);
}

function arePathsWithinRoots(candidates: string[], allowedRoots: string[], baseCwd: string): boolean {
  const resolvedRoots = allowedRoots.map(resolveUserPath);
  return candidates.every((candidate) => {
    const resolved = resolveCandidateAgainstBase(candidate, baseCwd);
    return resolvedRoots.some((root) => isWithinRoot(resolved, root));
  });
}

const MAX_SKILL_PROMPT_CHARS = 30_000;

/** The agent writing the run's formal model (owner of the formal-model task), if any. */
export function formalProverAgentId(run: Pick<AdeRun, "executions">): string | undefined {
  return run.executions.find((e) => e.taskId === FORMAL_TASK_ID)?.executorAgentId;
}

/**
 * Decide whether a file-mutating request touches the run's locked formal model.
 * - Nobody edits `antt-project.json` (ADE owns it: axioms, extensions, mounts).
 * - Only the prover edits files inside the formal folder.
 */
export function formalWriteViolation(
  run: Pick<AdeRun, "formal" | "executions">,
  agentId: string,
  candidates: readonly string[],
  baseCwd: string,
): string | null {
  const root = run.formal?.root;
  if (!root) return null;
  const projectFile = path.join(root, "antt-project.json");
  const isProver = formalProverAgentId(run) === agentId;
  for (const candidate of candidates) {
    const resolved = resolveCandidateAgainstBase(candidate, baseCwd);
    if (resolved === projectFile) {
      return "antt-project.json is managed by ADE (approved axioms and extensions); edits are blocked.";
    }
    if (!isProver && isWithinRoot(resolved, root) && !isWithinRoot(resolved, path.join(root, "conformance"))) {
      return `The formal model in ${root} is proved and locked; only the ADE prover may change it.`;
    }
  }
  return null;
}

/** Continuous Mode intake reachable from agent tools (wired by index.server.ts). */
export interface AdeIntakeBridge {
  /** A Paseo connection became available (hooks run even with no app connected). */
  onPaseo(paseo: PaseoApi): void;
  submitJob(
    input: SubmitJobInput & { source: "agent_tool" },
    paseo: PaseoApi,
  ): Promise<{ run: AdeRun; deduplicated: boolean }>;
  /** Queue every job of a JSON / CSV / Markdown job file on this host. */
  importJobs(
    input: { path: string; projectPath?: string; submittedBy?: string; sequential?: boolean },
    paseo: PaseoApi,
  ): Promise<{ runs: AdeRun[]; deduplicated: number }>;
  queueState(): QueueState | null;
}

/** Dependency ids worth reporting as "waiting": a recorded wait, or the declared deps of a still-queued run. */
function displayedDependencyIds(run: AdeRun): string[] {
  return run.dependencyWait?.runIds ?? (run.status === "queued" ? (run.intake?.dependsOnRunIds ?? []) : []);
}

/** One-line status of a run for agent tool output. */
export function describeRunForAgent(
  run: AdeRun,
  queue: QueueState | null,
  resolveTitle: (runId: string) => string | undefined = () => undefined,
): string {
  const position = queue?.waitingRunIds.indexOf(run.id) ?? -1;
  const depIds = displayedDependencyIds(run);
  const depNames = depIds.map((id) => resolveTitle(id) ?? id);
  const lines = [
    `Run ${run.id} — "${run.title}"`,
    `Status: ${run.status}${position >= 0 ? ` (position ${position + 1} in queue)` : ""}${run.pendingGate ? ` — waiting for ${run.pendingGate.kind} approval in the ADE screen` : ""}`,
  ];
  if (depNames.length > 0) {
    lines.push(`Waiting on: ${depNames.join(", ")}`);
  }
  if (run.intake) lines.push(`Priority ${run.intake.priority}, gate policy ${run.intake.gatePolicy ?? "run config"}`);
  if (run.executions.length > 0) {
    lines.push("Tasks:");
    for (const ex of run.executions) {
      lines.push(
        `- ${ex.title}: ${ex.status}${ex.lastReviewVerdict ? ` (review ${ex.lastReviewVerdict})` : ""}${ex.branchName ? ` — branch ${ex.branchName}` : ""}${ex.executionCwd ? ` — ${ex.executionCwd}` : ""}`,
      );
    }
  } else if (run.tasksPlan.length > 0) {
    lines.push(`Planned tasks: ${run.tasksPlan.map((t) => t.title).join("; ")}`);
  }
  const targets = run.targets.filter(isExecutionTarget).filter((t) => !t.workspaceId.startsWith("proj:"));
  if (targets.length > 0) lines.push(`Workspaces: ${targets.map((t) => `${t.name} (${t.cwd})`).join(", ")}`);
  if (run.error) lines.push(`Error: ${run.error}`);
  return lines.join("\n");
}

/**
 * MEM-1: agent-facing memory hint appended to ADE agent system prompts. Names
 * the Hindsight bank the run actually resolved to and, only when a graphify
 * graph was detected under the project root, the Graphify-server `project_path` to
 * pass to the graphify tools plus the base-branch caveat — the graph does not
 * see this run's uncommitted worktree changes. Runs without a persisted
 * memoryContext (older runs, memory resolved differently) get the generic hint.
 */
export function memoryHintForRun(memory: AdeRun["memoryContext"] | undefined): string {
  if (!memory) {
    return " Memory tools are attached: call hindsight recall before starting if prior context would help, prefer graphify query/path/explain tools for code-structure questions when a graphify-out graph exists. Hindsight is read-only here: do not try to store anything in it.";
  }
  let hint = memory.bankUrl
    ? ` Memory tools are attached. This run uses the hindsight bank ${memory.bankUrl}: call hindsight recall before starting if prior context would help. Hindsight is read-only here: do not try to store anything in it.`
    : " This project has no hindsight bank.";
  const graphPath = memory.graphifyProjectPath?.trim();
  if (memory.graphPresent && graphPath) {
    hint += ` A graphify knowledge graph exists for this project; pass project_path="${graphPath}" to the graphify query/path/explain tools for code-structure questions. The graph reflects the project base branch, not this worktree's changes.`;
  } else {
    hint += " No graphify knowledge graph is available for this project; do not pass project_path.";
  }
  return hint;
}

export function registerAdeHooks(
  server: PluginServerContext,
  deps: {
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    intake?: AdeIntakeBridge;
    notifications?: PluginNotifications;
  },
): () => void {
  const { store, settings, intake, notifications } = deps;

  /**
   * Pending needs_bypass timeouts for installer permission requests (requestId → timer).
   * In-memory only: a request still pending across a daemon restart is never denied by
   * ADE — it stays on the Paseo prompt for a person (fail-safe: nothing is auto-approved).
   */
  const setupPermissionTimers = new Map<string, NodeJS.Timeout>();
  const SETUP_SESSION_ACTIVE = new Set(["launching", "running", "reported"]);

  /**
   * REQ-6: the installer runs in an asking mode, so ADE only answers the requests it can
   * prove safe. `auto` → allow; `deny` → deny; `needs_bypass` → leave the request for the
   * Paseo prompt, notify the user, audit it, and deny when nobody answers within
   * `setupPermissionTimeoutMinutes`.
   */
  const handleSetupPermission = async (
    event: PluginHookEvents["agent.permission.before"],
    context: { paseo: PaseoApi },
    session: NonNullable<ReturnType<AdeRunStore["findSetupSessionByAgentId"]>>,
  ): Promise<void> => {
    const agentRef = context.paseo.agents.ref(event.agent.id);
    const requestId = event.request.id;
    const settingsState = await settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;
    const timeoutMinutes = s?.setupPermissionTimeoutMinutes ?? 15;

    const audit = (verdict: SetupPermissionVerdict, summary: string) =>
      store.appendSetupAudit(session.id, { kind: "permission", verdict, requestId, summary });

    const isTool = event.request.kind === "tool";
    // Extract commands for every kind: a destructive payload is denied even on a
    // non-tool request (the classifier checks destructive before the isTool gate).
    const commands = extractShellCommands(event.request);
    let verdict: SetupPermissionVerdict;
    if (commands.length === 0) {
      // Only shell commands are provably safe; every other request (edits, plan
      // exits, questions, MCP calls) goes to the person.
      verdict = "needs_bypass";
    } else {
      const cwd = event.agent.cwd?.trim() || session.projectPath;
      const roots = [...(s?.setupAllowedRoots ?? []), session.projectPath];
      // `~` expands against the session's sandbox HOME, not the daemon's real home.
      const tokens = commands.flatMap((cmd) =>
        tokenizeShell(cmd, { cwd, roots, ...(session.sandboxHome ? { home: session.sandboxHome } : {}) }),
      );
      verdict = classifySetupPermission(tokens, isTool);
    }

    const label = `${event.request.name || event.request.kind}${commands[0] ? `: ${commands[0].slice(0, 120)}` : ""}`;

    if (verdict === "deny") {
      // Audit first: a throwing respondToPermission must not lose the decision record.
      await audit("deny", `denied ${label}`);
      await agentRef.respondToPermission({
        requestId,
        response: { behavior: "deny", message: "Blocked by ADE setup guard: destructive command." },
      });
      return;
    }
    if (verdict === "auto") {
      await audit("auto", `auto-approved ${label}`);
      await agentRef.respondToPermission({ requestId, response: { behavior: "allow" } });
      return;
    }

    // needs_bypass: Paseo shows its own prompt; ADE audits, notifies and arms the timeout.
    await audit("needs_bypass", `needs approval ${label}`);
    await notifications
      ?.send({
        title: "ADE setup needs approval",
        body: `${event.agent.title ?? event.agent.id}: ${label}`.slice(0, 300),
        key: `ade-setup-perm-${requestId}`,
        open: { type: "agent", agentId: event.agent.id },
      })
      .catch(() => {});

    // A repeated hook fire for the same requestId replaces the pending timeout.
    const previous = setupPermissionTimers.get(requestId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      setupPermissionTimers.delete(requestId);
      void (async () => {
        try {
          // A person may have answered while the timer ran; only deny a request
          // that is still pending, or the audit would record a deny that never
          // happened (and the response could race a late approval).
          await agentRef.refresh();
          const stillPending = (agentRef.pendingPermissions ?? []).some((p) => p.id === requestId);
          if (!stillPending) return;
          await agentRef.respondToPermission({
            requestId,
            response: {
              behavior: "deny",
              message: `Blocked by ADE setup guard: no approval within ${timeoutMinutes} minute(s).`,
            },
          });
          store.appendSetupAudit(session.id, {
            kind: "permission",
            verdict: "deny",
            requestId,
            summary: `denied after ${timeoutMinutes} min without approval: ${label}`,
          });
        } catch {
          // The request was already resolved (approved/denied/canceled) — nothing to do.
        }
      })();
    }, timeoutMinutes * 60_000);
    timer.unref?.();
    setupPermissionTimers.set(requestId, timer);
  };

  const adeSubmitJobTool = defineAgentTool({
    name: "ade_submit_job",
    title: "Queue an ADE job",
    description:
      "Hand a piece of work to ADE (Autonomous Debate). ADE queues it and later runs its own full flow in a new worktree: read docs, debate a plan, wait for plan approval (depending on the gate policy), execute with review, and report. Use when the user asks to give/queue/delegate work to ADE. Returns the run id; check progress with ade_job_status.",
    input: z.object({
      goal: z.string().min(1).max(20_000).describe("What ADE should achieve, with all context the user gave."),
      title: z.string().max(120).optional().describe("Short title for the job."),
      projectPath: z
        .string()
        .optional()
        .describe("A path inside the Paseo project to work on. Default: this agent's working directory."),
      priority: z
        .number()
        .int()
        .min(RUN_PRIORITY_MIN)
        .max(RUN_PRIORITY_MAX)
        .optional()
        .describe("0–9, higher starts sooner. Default 5."),
      gatePolicy: GatePolicySchema.optional().describe(
        "manual (human approves plan and result), review_plan (human approves plan; result auto-approved when all reviews pass), auto_if_green (no plan approval; result auto-approved when green), full_auto (no gates). Default: ADE setting. Jobs from agents are capped by the ADE setting intakeMaxGatePolicy (default review_plan); a higher request is lowered.",
      ),
      referenceUrls: z.array(z.string().url()).max(10).optional().describe("HTTP(S) references ADE should read."),
      template: z
        .string()
        .max(80)
        .optional()
        .describe('Job template name or id, e.g. "Quick fix", "Feature", "Chore", "Formal proof", or a project template.'),
      speedMode: SpeedModeSchema.optional().describe(
        "fast: small, low-risk job in about 15 minutes (one plan round, parallel tasks, one review of the whole job; AnTT proofs as configured). Default: from the template, project or ADE setting.",
      ),
      commitType: z.string().max(20).optional().describe(
        "Conventional Commits type for ADE's local commit: feat, fix (a bug), chore, docs, refactor, test, perf, style, build, ci. Default: from the template, else inferred.",
      ),
      dependsOn: z
        .array(z.string().min(1).max(200))
        .max(50)
        .optional()
        .describe(
          "Run ids (or external job ids / dedupe keys) this job must wait for: ordered linked jobs run one after another even when run slots are free.",
        ),
    }),
    async execute(input, { agent, paseo }) {
      if (!intake) return { text: "ADE intake is not available in this plugin build.", isError: true };
      const commitType = input.commitType ? normalizeCommitType(input.commitType) : null;
      if (input.commitType && !commitType) {
        return { text: `Unknown commit type "${input.commitType}". Use feat, fix (bug), chore, docs, refactor, test, perf, style, build or ci.`, isError: true };
      }
      try {
        const { run, deduplicated } = await intake.submitJob(
          {
            goal: input.goal,
            ...(input.title ? { title: input.title } : {}),
            projectPath: input.projectPath ?? agent.cwd,
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.gatePolicy ? { gatePolicy: input.gatePolicy } : {}),
            ...(input.template ? { template: input.template } : {}),
            ...(input.speedMode ? { configOverrides: { speedMode: input.speedMode } } : {}),
            ...(commitType ? { commitType } : {}),
            ...(input.dependsOn?.length ? { dependsOn: input.dependsOn } : {}),
            knowledgePaths: [],
            referenceUrls: input.referenceUrls ?? [],
            submittedBy: `agent ${agent.title ?? agent.id}`,
            source: "agent_tool",
          },
          paseo,
        );
        return {
          text: `${deduplicated ? "An identical job is already queued.\n" : "Queued for ADE.\n"}${describeRunForAgent(run, intake.queueState())}`,
        };
      } catch (error) {
        return { text: `ADE could not queue the job: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  });

  const adeImportJobsTool = defineAgentTool({
    name: "ade_import_jobs",
    title: "Import jobs into ADE",
    description:
      "Queue every job listed in a JSON, CSV or Markdown file (one job per array item / row / `## ` section; fields title, goal or description, type such as feat/fix/chore, priority, gate). All rows are validated first; if any is invalid nothing is queued. Use when the user gives ADE a file of issues or tasks.",
    input: z.object({
      path: z.string().min(1).describe("Path of the job file on this machine (absolute, or relative to this agent's working directory)."),
      projectPath: z
        .string()
        .optional()
        .describe("Paseo project for rows without their own project. Default: the project containing the file."),
      sequential: z
        .boolean()
        .optional()
        .describe("True: queue the jobs strictly one after another (each waits for the previous row)."),
    }),
    async execute(input, { agent, paseo }) {
      if (!intake) return { text: "ADE intake is not available in this plugin build.", isError: true };
      try {
        const file = path.isAbsolute(input.path) ? input.path : path.resolve(agent.cwd, input.path);
        const { runs, deduplicated } = await intake.importJobs(
          {
            path: file,
            ...(input.projectPath ? { projectPath: input.projectPath } : {}),
            ...(input.sequential ? { sequential: true } : {}),
            submittedBy: `agent ${agent.title ?? agent.id}`,
          },
          paseo,
        );
        const queue = intake.queueState();
        return {
          text: [
            `Queued ${runs.length - deduplicated} job(s) from ${file}${deduplicated ? ` (${deduplicated} already queued)` : ""}:`,
            ...runs.map((r) => `- ${describeRunForAgent(r, queue)}`),
          ].join("\n"),
        };
      } catch (error) {
        return { text: `ADE did not import the file: ${error instanceof Error ? error.message : String(error)}`, isError: true };
      }
    },
  });

  const adeJobStatusTool = defineAgentTool({
    name: "ade_job_status",
    title: "ADE job status",
    description:
      "Status of an ADE job (by run id), or of the ADE queue when no run id is given: running, waiting, and gate-paused jobs.",
    input: z.object({
      runId: z.string().optional().describe("Run id returned by ade_submit_job."),
    }),
    async execute({ runId }, { paseo }) {
      intake?.onPaseo(paseo);
      const queue = intake?.queueState() ?? null;
      const resolveTitle = (id: string) => store.get(id)?.title;
      if (runId) {
        const run = store.get(runId);
        return { text: run ? describeRunForAgent(run, queue, resolveTitle) : `No ADE run ${runId}.` };
      }
      const unfinished = store.listUnfinished();
      if (unfinished.length === 0) return { text: "The ADE queue is empty: no unfinished runs." };
      const header = queue
        ? `Queue ${queue.paused ? `PAUSED (${queue.pausedReason ?? "by user"})` : "running"}: ${queue.activeRunIds.length}/${queue.maxActiveRuns} working, ${queue.waitingRunIds.length} waiting, ${queue.gateRunIds.length} at approval gates.`
        : "ADE engine not started yet.";
      return {
        text: [
          header,
          ...unfinished.map((r) => {
            const depIds = displayedDependencyIds(r);
            const depText =
              depIds.length > 0 ? ` — waiting on ${depIds.map((id) => resolveTitle(id) ?? id).join(", ")}` : "";
            return `- ${r.id} "${r.title}": ${r.status}${r.intake ? ` (priority ${r.intake.priority})` : ""}${depText}`;
          }),
        ].join("\n"),
      };
    },
  });

  const adeReadDocTool = defineAgentTool({
    name: "ade_read_doc",
    title: "Read ADE Documentation",
    description:
      "Read a documentation file from the run's target workspaces or configured central knowledge paths.",
    input: z.object({
      path: z.string().min(1).describe("Absolute path to the documentation file to read."),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(40000)
        .optional()
        .describe("Maximum number of characters to return (default 15000)."),
    }),
    async execute({ path: docPath, maxChars }, { agent, signal }) {
      const settingsState = await settings.read();
      const configuredKnowledge =
        settingsState.status === "ready" ? settingsState.values.knowledgePaths : [];
      const run = store.findRunByAgentId(agent.id);
      const allowedRoots = Array.from(
        new Set([
          agent.cwd,
          ...configuredKnowledge,
          ...(run ? run.knowledgePaths : []),
          ...(run ? run.targets.map((t) => t.cwd) : []),
        ]),
      );

      const res = await readDocSafe(docPath, allowedRoots, maxChars ?? 15000, signal);
      return {
        text: `# ${res.path}\n\n${res.content}`,
        structuredContent: res,
      };
    },
  });

  const adeAnttCheckTool = defineAgentTool({
    name: "ade_antt_check",
    title: "AnTT Model Check",
    description:
      "Run the AnTT proof checker on this run's formal model folder. Commands: check (with holes allowed: goals and errors), info (FILE:LINE:COL: goal of a hole or type of a name), type / nf / print (of a NAME in FILE), fmt (prover only).",
    input: z.object({
      command: z.enum(["check", "info", "type", "nf", "print", "fmt"]),
      file: z
        .string()
        .optional()
        .describe("Path inside the formal folder (relative or absolute); default `src`. For info: FILE:LINE:COL."),
      target: z.string().optional().describe("Fully qualified name for type/nf/print, e.g. model.Pipeline.lag-bound."),
    }),
    async execute({ command, file, target }, { agent, signal }) {
      const run = store.findRunByAgentId(agent.id);
      const isSpecAgent = run?.specGate?.agentId === agent.id;
      const root = isSpecAgent ? specProjectDirForRun(run.id) : run?.formal?.root;
      if (!run || !root) {
        return { text: "This ADE run has no formal model (formal verification is off)." };
      }
      if (command === "fmt") {
        if (isSpecAgent) {
          return { text: "Refused: the spec project is written only via ade_spec_write." };
        }
        if (formalProverAgentId(run) !== agent.id) {
          return { text: "Refused: only the ADE prover may format (modify) the locked model." };
        }
      }
      const settingsState = await settings.read();
      const values = settingsState.status === "ready" ? settingsState.values : null;
      const cfg = isSpecAgent
        ? { ...anttConfigFromSettings(values, run.id, null), cacheDir: path.join(root, "cache") }
        : anttConfigFromSettings(values, run.id, run.formal);
      const res = await runAnttForAgent({
        cfg,
        root,
        command,
        ...(file ? { file } : {}),
        ...(target ? { target } : {}),
        ...(signal ? { signal } : {}),
      });
      // Text only: some providers (Claude Code) show the model structuredContent in place of
      // text when both are present, which hid the checker's goals and errors from the prover.
      return { text: res.text };
    },
  });

  const adeSpecWriteTool = defineAgentTool({
    name: "ade_spec_write",
    title: "Write AnTT Spec Module",
    description:
      "Write the run's AnTT spec module (src/Spec.antt in the spec-gate project) and return the checker's report. Only the ADE formalizer may use this tool while the spec gate runs.",
    input: z.object({
      content: z
        .string()
        .min(1)
        .max(200_000)
        .describe("Full content of Spec.antt (module Spec): pub declarations plus holed theorems."),
    }),
    async execute({ content }, { agent, signal }) {
      const run = store.findRunByAgentId(agent.id);
      // Only while the gate is actually running: the formalizer agent outlives it, and a
      // late write must not change the Spec.antt whose hash the plan gate approved.
      if (!run || run.specGate?.agentId !== agent.id || run.specGate.status !== "running") {
        return {
          text: "Refused: ade_spec_write is only available to the ADE formalizer while the spec gate runs.",
        };
      }
      const settingsState = await settings.read();
      const values = settingsState.status === "ready" ? settingsState.values : null;
      const specRoot = specProjectDirForRun(run.id);
      const cfg = {
        ...anttConfigFromSettings(values, run.id, null),
        cacheDir: path.join(specRoot, "cache"),
      };
      await ensureSpecProject(specRoot, FORMAL_LIBRARY_NAME, cfg);
      await writeSpecSource(specRoot, content);
      const report = await runProcess(cfg.binary, ["report", "src", "--declared", "--allow-holes"], {
        cwd: specRoot,
        env: anttEnv(cfg.cacheDir),
        timeoutMs: cfg.timeoutMs,
        ...(signal ? { signal } : {}),
      });
      const body = [report.stdout, report.stderr].filter(Boolean).join("\n").trim();
      return {
        text: `$ antt report src --declared --allow-holes (exit ${report.exitCode ?? report.outcome})\n\n${body || "(no output)"}`,
      };
    },
  });

  const adeGateSetupReportTool = defineAgentTool({
    name: "ade_gate_setup_report",
    title: "Report Gate Tool Setup",
    description:
      "Report the absolute paths of the quality-gate tools you found or installed for this ADE setup session. ADE verifies every path (inside the allowed roots and passing its own check) and writes the matching ade-config setting only after the user confirms — or immediately when setupAutoApply is on. Call once when done.",
    input: z.object({
      paths: z
        .array(
          z.object({
            setting: z
              .string()
              .min(1)
              .max(120)
              .describe("ade-config key, e.g. anttBinaryPath, anttCoreBinaryPath, anttLibPath, anttSkillPath, qualityGates.deslop.binaryPath."),
            path: z.string().min(1).max(2000).describe("Absolute path of the artifact."),
            detail: z.string().max(500).optional().describe("Version or extra context."),
          }),
        )
        .min(1)
        .max(20),
      notes: z.string().max(4000).optional().describe("Anything the user should know (e.g. the e2e command file you wrote)."),
    }),
    async execute({ paths, notes }, { agent }) {
      const session = store.findSetupSessionByAgentId(agent.id);
      if (!session) {
        return { text: "Refused: ade_gate_setup_report is only available to an ADE gate-setup installer agent." };
      }
      if (session.status !== "launching" && session.status !== "running" && session.status !== "reported") {
        return {
          text: `Refused: setup session ${session.id} is ${session.status}; the report window is closed.`,
        };
      }
      const settingsState = await settings.read();
      const values = settingsState.status === "ready" ? settingsState.values : null;
      const checks = await verifySetupPaths({
        paths,
        projectPath: session.projectPath,
        allowedRoots: values?.setupAllowedRoots ?? [],
      });
      const now = new Date().toISOString();
      store.upsertSetupSession({
        ...session,
        status: "reported",
        report: {
          paths: checks.map((c) => ({
            setting: c.setting,
            path: c.path,
            verified: c.verified,
            inRoots: c.inRoots,
            ...(c.detail ? { detail: c.detail } : {}),
          })),
          ...(notes ? { notes } : {}),
        },
        updatedAt: now,
      });
      store.appendSetupAudit(session.id, {
        kind: "report",
        summary: `reported ${paths.length} path(s)`,
      });

      const lines = checks.map(
        (c) =>
          `- ${c.setting} → ${c.path}: ${c.inRoots && c.verified ? "verified" : `not writable (${c.inRoots ? "check failed" : "outside allowed roots"})`}${c.detail ? ` — ${c.detail}` : ""}`,
      );
      let applyNote = "";
      if (values?.setupAutoApply) {
        const res = await applySetupReport({
          store,
          sessionId: session.id,
          confirmed: false,
          settingsValues: values,
        });
        applyNote = res.applied
          ? " Settings applied automatically (setupAutoApply)."
          : ` Settings not applied: ${res.reason ?? "verification failed"}.`;
      } else {
        applyNote = " Settings will be written after the user confirms (ade.gates.setup.apply).";
      }
      return { text: `Report recorded for setup session ${session.id}.\n${lines.join("\n")}${applyNote}` };
    },
  });

  const readSkill = async (): Promise<string> => {
    const state = await settings.read();
    const skillPath = state.status === "ready" ? state.values.anttSkillPath.trim() : "";
    if (!skillPath) return "";
    try {
      const text = await readFile(resolveUserPath(skillPath), "utf8");
      return text.length > MAX_SKILL_PROMPT_CHARS ? `${text.slice(0, MAX_SKILL_PROMPT_CHARS)}\n…[truncated]` : text;
    } catch {
      return "";
    }
  };

  const stopOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.purpose === "history") return;
    intake?.onPaseo(context.paseo);
    if (request.labels["ade/tools"] !== "true") {
      // Any other interactive agent can hand work to ADE (Continuous Mode intake).
      if (!intake) return;
      const state = await settings.read();
      const scope = state.status === "ready" ? state.values.submitToolScope : "all_agents";
      if (scope === "off" || !request.capabilities.tools) return;
      const intakeTools = [adeSubmitJobTool, adeImportJobsTool, adeJobStatusTool].filter(
        (t) => !request.capabilities.disabledTools.includes(t.name) && !request.tools.some((x) => x.name === t.name),
      );
      if (intakeTools.length === 0) return;
      return { ...request, tools: [...request.tools, ...intakeTools] };
    }

    const role = request.labels["ade/role"] ?? "worker";
    const runId = request.labels["ade/run"] ?? "unknown";
    const hasMemory = request.labels["ade/memory"] === "true";
    const setupSessionId = request.labels["ade/setup"];
    const runForAgent = runId !== "unknown" ? store.get(runId) : null;
    const formalRoot = runForAgent?.formal?.root;

    const memoryHint = hasMemory ? memoryHintForRun(runForAgent?.memoryContext) : "";

    const isFormalizer = role === "formalizer";
    const isInstaller = role === "installer" || setupSessionId !== undefined;
    const roleHint =
      isInstaller
        ? `You are the ADE gate-tools installer (setup session ${setupSessionId ?? "unknown"}). Install or locate the quality-gate tools inside the project and the allowed roots, never use sudo or system package managers, and finish by calling ade_gate_setup_report ONCE with absolute paths. ADE verifies every path and writes settings only after the user confirms.`
        : role === "proposer" || role === "critic" || role === "synthesizer"
        ? `You are acting as ADE ${role.toUpperCase()} for run ${runId}. Do not edit files during the debate phase; ground all reasoning in documentation.${memoryHint}`
        : isFormalizer
          ? `You are acting as ADE FORMALIZER for run ${runId}. You are READ-ONLY: never edit files. Write the AnTT spec module ONLY via the ade_spec_write tool and check it with ade_antt_check.${memoryHint}`
          : role === "prover"
            ? `You are acting as ADE PROVER for run ${runId}. Work only inside the formal model folder${formalRoot ? ` ${formalRoot}` : ""}; never edit antt-project.json; use the ade_antt_check tool to check your work.${memoryHint}`
            : `You are acting as ADE ${role.toUpperCase()} for run ${runId}. Stay within your assigned workspace and follow the agreed plan and documentation.${formalRoot ? ` The proved formal model in ${formalRoot} is read-only for you.` : ""}${memoryHint}`;
    const skill = role === "prover" || isFormalizer ? await readSkill() : "";
    const promptAdditions = [roleHint, ...(skill ? [`# AnTT skill reference\n\n${skill}`] : [])];

    const canAppendPrompt = request.capabilities.appendSystemPrompt;
    const canAttach = (name: string) =>
      request.capabilities.tools &&
      !request.capabilities.disabledTools.includes(name) &&
      !request.tools.some((t) => t.name === name);
    const extraTools = [
      ...(canAttach(adeReadDocTool.name) ? [adeReadDocTool] : []),
      ...(canAttach(adeAnttCheckTool.name) &&
      (isFormalizer ||
        (formalRoot && role !== "proposer" && role !== "critic" && role !== "synthesizer"))
        ? [adeAnttCheckTool]
        : []),
      ...(isFormalizer && canAttach(adeSpecWriteTool.name) ? [adeSpecWriteTool] : []),
      ...(isInstaller && canAttach(adeGateSetupReportTool.name) ? [adeGateSetupReportTool] : []),
    ];

    return {
      ...request,
      ...(canAppendPrompt
        ? {
            appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...promptAdditions],
          }
        : {}),
      ...(extraTools.length > 0 ? { tools: [...request.tools, ...extraTools] } : {}),
    };
  });

  const stopPermissionHook = server.addHook(
    "agent.permission.before",
    async (event, context) => {
      intake?.onPaseo(context.paseo);
      // Setup-session lookup first: an installer agent is not part of any run, so the
      // run-scoped guard below would never see it.
      const setupSession = store.findSetupSessionByAgentId(event.agent.id);
      if (setupSession && SETUP_SESSION_ACTIVE.has(setupSession.status)) {
        await handleSetupPermission(event, context, setupSession);
        return;
      }
      const run = store.findRunByAgentId(event.agent.id);
      if (!run) return;

      const settingsState = await settings.read();
      const s = settingsState.status === "ready" ? settingsState.values : null;
      const guardEnabled = s ? s.autoGuardPermissions !== false : true;

      // 1. Destructive command guard always denies matched patterns when enabled
      const destructiveCmd = findDestructiveCommand(event.request);
      if (destructiveCmd) {
        if (guardEnabled) {
          await context.paseo.agents.ref(event.agent.id).respondToPermission({
            requestId: event.request.id,
            response: {
              behavior: "deny",
              message:
                "Blocked by ADE Semi-Auto Safety Guard: destructive command requires manual user action.",
            },
          });
          store.appendLog(
            run.id,
            "warn",
            `Blocked destructive command on agent ${event.agent.title ?? event.agent.id}: ${destructiveCmd}`,
          );
        }
        return;
      }

      // 2. The spec-gate formalizer is read-only: deny file-mutating tools outright (plan
      // mode should already prevent them; this does not rely on the provider).
      if (run.specGate?.agentId === event.agent.id && isFileMutatingTool(event.request)) {
        if (guardEnabled) {
          await context.paseo.agents.ref(event.agent.id).respondToPermission({
            requestId: event.request.id,
            response: {
              behavior: "deny",
              message: "Blocked by ADE spec gate: the formalizer may only write via ade_spec_write.",
            },
          });
          store.appendLog(
            run.id,
            "warn",
            `Blocked file-mutating tool for spec-gate formalizer ${event.agent.title ?? event.agent.id}: ${event.request.name}`,
          );
        }
        return;
      }

      // 3. Locked formal model: block edits by anyone but the prover, and to the project file.
      if (run.formal && isFileMutatingTool(event.request)) {
        const violation = formalWriteViolation(
          run,
          event.agent.id,
          extractPathCandidates(event.request),
          event.agent.cwd,
        );
        if (violation) {
          if (guardEnabled) {
            await context.paseo.agents.ref(event.agent.id).respondToPermission({
              requestId: event.request.id,
              response: { behavior: "deny", message: `Blocked by ADE formal guard: ${violation}` },
            });
            store.appendLog(run.id, "warn", `Blocked formal-model edit by ${event.agent.title ?? event.agent.id}: ${violation}`);
          }
          return;
        }
      }

      const permissionMode =
        run.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
      const autoApproveEnabled = s ? s.autoApprovePermissions !== false : true;
      if (permissionMode === "provider_default" || !autoApproveEnabled) return;

      // 3. Unattended runs: nobody answers a plan-exit or a question, so the turn would stall
      // forever. Deny with an instruction to carry on (read-only roles stay in plan mode).
      const unattendedReply = unattendedPermissionReply(event.request);
      if (unattendedReply) {
        await context.paseo.agents.ref(event.agent.id).respondToPermission({
          requestId: event.request.id,
          response: { behavior: "deny", message: unattendedReply },
        });
        store.appendLog(
          run.id,
          "info",
          `Answered ${event.request.name || event.request.kind} for ${event.agent.title ?? event.agent.id}: no human in the loop, continue in text.`,
        );
        return;
      }

      // 4. Scoped auto-approval only applies to kind === "tool"
      if (event.request.kind !== "tool") return;

      const taskExecutionCwds = run.executions
        .filter(
          (ex) =>
            (ex.executorAgentId === event.agent.id || ex.reviewerAgentId === event.agent.id) &&
            typeof ex.executionCwd === "string" &&
            ex.executionCwd.trim().length > 0,
        )
        .map((ex) => ex.executionCwd!);

      const allowedRoots = Array.from(
        new Set([
          event.agent.cwd,
          ...run.targets.filter(isExecutionTarget).map((t) => t.cwd),
          ...taskExecutionCwds,
          ...(run.formal && formalProverAgentId(run) === event.agent.id ? [run.formal.root] : []),
        ]),
      );
      const baseCwd = taskExecutionCwds[0] ?? event.agent.cwd;

      if (isFileMutatingTool(event.request)) {
        const candidates = extractPathCandidates(event.request);
        if (candidates.length === 0 || !arePathsWithinRoots(candidates, allowedRoots, baseCwd)) {
          return;
        }
      } else {
        // For shell requests with an explicit cwd, also ensure the cwd stays inside allowed roots.
        const shellCwds: string[] = [];
        if (event.request.detail?.type === "shell" && event.request.detail.cwd?.trim()) {
          shellCwds.push(event.request.detail.cwd.trim());
        }
        const inputCwd = (event.request.input as Record<string, unknown> | undefined)?.cwd;
        if (typeof inputCwd === "string" && inputCwd.trim()) {
          shellCwds.push(inputCwd.trim());
        }
        if (shellCwds.length > 0 && !arePathsWithinRoots(shellCwds, allowedRoots, baseCwd)) {
          return;
        }
      }

      await context.paseo.agents.ref(event.agent.id).respondToPermission({
        requestId: event.request.id,
        response: {
          behavior: "allow",
        },
      });
    },
  );

  // Hooks run even with no app connected: use them to start the engine (and resume interrupted
  // runs) after a daemon restart without waiting for someone to open the ADE screen.
  const bootstrapHooks = intake
    ? [
        server.addHook("agent.create.after", async (_event, context) => {
          intake.onPaseo(context.paseo);
        }),
        server.addHook("agent.turn.after", async (_event, context) => {
          intake.onPaseo(context.paseo);
        }),
        server.addHook("workspace.create.after", async (_event, context) => {
          intake.onPaseo(context.paseo);
        }),
      ]
    : [];

  return () => {
    stopOpenHook();
    stopPermissionHook();
    for (const timer of setupPermissionTimers.values()) clearTimeout(timer);
    setupPermissionTimers.clear();
    for (const stop of bootstrapHooks) stop();
  };
}
