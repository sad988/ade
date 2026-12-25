import {
  type AdeRunSummary,
  firstExecutionTarget,
  isExecutionTarget,
  type ProjectTargetInput,
  type RunStatus,
  type SpecDocument,
  type SpecSeed,
  type WorkspaceTargetInput,
} from "../../shared/contracts";

/** Returns true when a run is in a terminal state eligible for edit/rerun. */
export function isTerminalRunStatus(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export type SourceRunResolution =
  | { kind: "none" }
  | { kind: "loading"; runId: string }
  | { kind: "available"; runId: string; title: string }
  | { kind: "missing"; runId: string };

/** Resolves sourceRunId lineage against currently known runs so missing/evicted runs degrade gracefully. */
export function resolveSourceRunLink(
  sourceRunId: string | undefined,
  runs: readonly Pick<AdeRunSummary, "id" | "title">[] | undefined,
): SourceRunResolution {
  const trimmed = sourceRunId?.trim();
  if (!trimmed) {
    return { kind: "none" };
  }
  if (!runs) {
    return { kind: "loading", runId: trimmed };
  }
  const match = runs.find((r) => r.id === trimmed);
  if (match) {
    return { kind: "available", runId: match.id, title: match.title };
  }
  return { kind: "missing", runId: trimmed };
}

/** One host→server path mapping for the Graphify `project_path` hint. */
export interface GraphifyPathMappingDraft {
  hostPath: string;
  serverPath: string;
}

/** Serialize mappings for the settings text field: `host=server` pairs, comma-separated. */
export function graphifyPathMappingsToText(
  mappings: readonly GraphifyPathMappingDraft[],
): string {
  return mappings.map((m) => `${m.hostPath}=${m.serverPath}`).join(", ");
}

/**
 * Parse the settings text field back into mappings. Entries are separated by
 * commas or newlines; each entry is `hostPath=serverPath` split on the FIRST
 * `=`. Entries without a separator or with an empty side are reported in
 * `invalid` and skipped.
 */
export function parseGraphifyPathMappingsText(text: string): {
  mappings: GraphifyPathMappingDraft[];
  invalid: string[];
} {
  const mappings: GraphifyPathMappingDraft[] = [];
  const invalid: string[] = [];
  for (const token of text.split(/[,\n]/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const hostPath = eq === -1 ? "" : trimmed.slice(0, eq).trim();
    const serverPath = eq === -1 ? "" : trimmed.slice(eq + 1).trim();
    if (!hostPath || !serverPath) {
      invalid.push(trimmed);
      continue;
    }
    mappings.push({ hostPath, serverPath });
  }
  return { mappings, invalid };
}

/**
 * Ensures primaryWorkspaceId always points to an execution-eligible ("full") target,
 * auto-reassigning to the first remaining full target when missing or demoted.
 */
export function reconcileTargetsAndPrimary(
  targets: readonly WorkspaceTargetInput[],
  candidatePrimaryId?: string | null,
): {
  targets: WorkspaceTargetInput[];
  primaryWorkspaceId: string | undefined;
} {
  const normalizedTargets = targets.map((t) => ({ ...t }));
  const candidate = candidatePrimaryId?.trim();
  const currentPrimary = candidate
    ? normalizedTargets.find((t) => t.workspaceId === candidate && isExecutionTarget(t))
    : undefined;

  if (currentPrimary) {
    return {
      targets: normalizedTargets,
      primaryWorkspaceId: currentPrimary.workspaceId,
    };
  }

  const firstFull = firstExecutionTarget(normalizedTargets);
  return {
    targets: normalizedTargets,
    primaryWorkspaceId: firstFull?.workspaceId,
  };
}

/**
 * Ensures primaryProjectId always points to an execution-eligible ("full") project target,
 * auto-reassigning to the first remaining full project when missing or demoted.
 */
export function reconcileProjectTargetsAndPrimary(
  projects: readonly ProjectTargetInput[],
  candidatePrimaryId?: string | null,
): {
  projects: ProjectTargetInput[];
  primaryProjectId: string | undefined;
} {
  const normalized = projects.map((p) => ({ ...p }));
  const candidate = candidatePrimaryId?.trim();
  const currentPrimary = candidate
    ? normalized.find((p) => p.projectId === candidate && isExecutionTarget(p))
    : undefined;

  if (currentPrimary) {
    return {
      projects: normalized,
      primaryProjectId: currentPrimary.projectId,
    };
  }

  const firstFull = firstExecutionTarget(normalized);
  return {
    projects: normalized,
    primaryProjectId: firstFull?.projectId,
  };
}

/**
 * Builds specSeed (for create/rerun) and SpecDocument (for edit) from the form's spec inputs.
 * Empty spec markdown yields undefined specSeed and null spec.
 */
export function buildSpecSubmission(args: {
  runTitle: string;
  specTitle: string;
  specMarkdown: string;
  existingSpec?: SpecDocument | null;
  now?: string;
}): { specSeed: SpecSeed | undefined; spec: SpecDocument | null } {
  const trimmedMarkdown = args.specMarkdown.trim();
  if (!trimmedMarkdown) {
    return { specSeed: undefined, spec: null };
  }

  const trimmedTitle = args.specTitle.trim();
  const fallbackTitle = args.runTitle.trim()
    ? `${args.runTitle.trim()} Spec`
    : "ADE Specification";
  const now = args.now ?? new Date().toISOString();

  const existing = args.existingSpec;
  const unchanged =
    existing !== null &&
    existing !== undefined &&
    existing.markdown.trim() === trimmedMarkdown &&
    existing.title.trim() === (trimmedTitle || existing.title.trim());

  const spec: SpecDocument = existing
    ? {
        id: existing.id,
        title: trimmedTitle || existing.title || fallbackTitle,
        markdown: trimmedMarkdown,
        status: existing.status,
        version: unchanged ? existing.version : existing.version + 1,
        updatedAt: unchanged ? existing.updatedAt : now,
        source: unchanged ? existing.source : "user",
      }
    : {
        id: `spec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        title: trimmedTitle || fallbackTitle,
        markdown: trimmedMarkdown,
        status: "draft",
        version: 1,
        updatedAt: now,
        source: "user",
      };

  return {
    specSeed: {
      title: trimmedTitle,
      markdown: trimmedMarkdown,
    },
    spec,
  };
}

export type WorkspaceRepoFilter = "all" | "git" | "non_git" | "worktree";
export type WorkspaceStatusFilter =
  | "all"
  | "running"
  | "waiting"
  | "needs_input"
  | "attention"
  | "done"
  | "failed";

export interface WorkspaceFilterState {
  search: string;
  repo: WorkspaceRepoFilter;
  pinnedOnly: boolean;
  status: WorkspaceStatusFilter;
}

export interface WorkspaceCardSnapshot {
  workspaceId: string;
  cwd: string;
  name: string;
  projectName: string;
  isGit: boolean;
  branch: string | null;
  kind: "directory" | "local_checkout" | "checkout" | "worktree";
  projectKind: "git" | "non_git" | "directory";
  status: WorkspaceStatusFilter | string;
  indicator: WorkspaceStatusFilter | string;
  directory: string;
  labels: readonly string[];
  pinnedAt: string | null;
}

/** Matches a workspace card snapshot against search text and repository/pinned/status filters. */
export function matchesWorkspaceFilter(
  snap: WorkspaceCardSnapshot,
  filters: WorkspaceFilterState,
): boolean {
  if (filters.repo === "git" && !snap.isGit) return false;
  if (filters.repo === "non_git" && snap.isGit) return false;
  if (filters.repo === "worktree" && snap.kind !== "worktree") return false;
  if (filters.pinnedOnly && !snap.pinnedAt) return false;
  if (
    filters.status !== "all" &&
    snap.indicator !== filters.status &&
    snap.status !== filters.status
  ) {
    return false;
  }

  const query = filters.search.trim().toLowerCase();
  if (!query) return true;

  const haystack = [
    snap.name,
    snap.projectName,
    snap.branch ?? "",
    snap.directory,
    ...snap.labels,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}
