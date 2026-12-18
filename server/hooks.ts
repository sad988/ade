import path from "node:path";
import {
  defineAgentTool,
  type PluginHookEvents,
  type PluginServerContext,
  type PluginSettings,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { isExecutionTarget } from "../shared/contracts";
import type { adeSettingsSchema } from "../shared/settings";
import { isWithinRoot, readDocSafe, resolveUserPath } from "./docs-reader";
import type { AdeRunStore } from "./store";

type PermissionRequest = PluginHookEvents["agent.permission.before"]["request"];

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm(?=(?:[^\n;&|]*\s)(?:-[a-zA-Z]*r[a-zA-Z]*(?=\s|$)|--recursive(?=\s|$)))(?=(?:[^\n;&|]*\s)(?:-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)|--force(?=\s|$)))\s+[^\n;&|]+/i,
  /\bgit\s+push\b[^\n;&|]*(?:--force|-f)(?:\s|$)/i,
  /\bgit\s+reset\b[^\n;&|]*--hard(?:\s|$)/i,
  /\bgit\s+clean\b[^\n;&|]*(?:-(?:[a-zA-Z]*f[a-zA-Z]*d|[a-zA-Z]*d[a-zA-Z]*f)[a-zA-Z]*|-f\b[^\n;&|]*-d\b|-d\b[^\n;&|]*-f\b|--force\b[^\n;&|]*(?:-d\b|--dir\b)|(?:-d\b|--dir\b)[^\n;&|]*--force\b)/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
];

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

export function registerAdeHooks(
  server: PluginServerContext,
  deps: {
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
  },
): () => void {
  const { store, settings } = deps;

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

  const stopOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose === "history") return;
    if (request.labels["ade/tools"] !== "true") return;

    const role = request.labels["ade/role"] ?? "worker";
    const runId = request.labels["ade/run"] ?? "unknown";
    const hasMemory = request.labels["ade/memory"] === "true";

    const memoryHint = hasMemory
      ? " Memory tools are attached: call hindsight recall before starting if prior context would help, prefer graphify query/path/explain tools for code-structure questions when a graphify-out graph exists, and retain key outcomes/decisions to hindsight when you finish."
      : "";

    const roleHint =
      role === "proposer" || role === "critic" || role === "synthesizer"
        ? `You are acting as ADE ${role.toUpperCase()} for run ${runId}. Do not edit files during the debate phase; ground all reasoning in documentation.${memoryHint}`
        : `You are acting as ADE ${role.toUpperCase()} for run ${runId}. Stay within your assigned workspace and follow the agreed plan and documentation.${memoryHint}`;

    const canAppendPrompt = request.capabilities.appendSystemPrompt;
    const canAttachTool =
      request.capabilities.tools &&
      !request.capabilities.disabledTools.includes(adeReadDocTool.name) &&
      !request.tools.some((t) => t.name === adeReadDocTool.name);

    return {
      ...request,
      ...(canAppendPrompt
        ? {
            appendSystemPrompt: [...(request.appendSystemPrompt ?? []), roleHint],
          }
        : {}),
      ...(canAttachTool ? { tools: [...request.tools, adeReadDocTool] } : {}),
    };
  });

  const stopPermissionHook = server.addHook(
    "agent.permission.before",
    async (event, context) => {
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

      // 2. Scoped auto-approval only applies to kind === "tool"
      if (event.request.kind !== "tool") return;

      const permissionMode =
        run.config.agentPermissionMode ?? s?.agentPermissionMode ?? "autonomous";
      const autoApproveEnabled = s ? s.autoApprovePermissions !== false : true;
      if (permissionMode === "provider_default" || !autoApproveEnabled) return;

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

  return () => {
    stopOpenHook();
    stopPermissionHook();
  };
}
