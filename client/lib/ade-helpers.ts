import {
  type AdeRunSummary,
  firstExecutionTarget,
  isExecutionTarget,
  type MemoryRunConfig,
  type PlanFlow,
  type ProjectTargetInput,
  type RunStatus,
  type SpecDocument,
  type SpecMode,
  type SpecSeed,
  type SpeedMode,
  type WorkspaceTargetInput,
} from "../../shared/contracts";
import { adeSettingsSchema } from "../../shared/settings";

export const PLAN_FLOW_LABEL = "Luồng phản biện kế hoạch";
export const PLAN_FLOW_OPTIONS: { value: PlanFlow; label: string }[] = [
  { value: "classic", label: "Một khối (mặc định)" },
  { value: "staged", label: "Theo chặng" },
];
const PLAN_FLOW_HINT =
  "Theo chặng: khoá yêu cầu trước, rồi phản biện tính chất AnTT và chia task cùng lúc.";

/** Hint under the plan flow choice; says so when the staged flow cannot run without a spec. */
export function planFlowHint(planFlow: PlanFlow | "", specMode: SpecMode | ""): string {
  return planFlow === "staged" && specMode === "off"
    ? `${PLAN_FLOW_HINT} Đặc tả đang tắt: "Theo chặng" cần đặc tả nên sẽ chạy như "Một khối".`
    : PLAN_FLOW_HINT;
}

export const SPEED_MODE_LABEL = "Chế độ chạy";
export const SPEED_MODE_OPTIONS: { value: SpeedMode; label: string }[] = [
  { value: "standard", label: "Chuẩn (mặc định)" },
  { value: "fast", label: "Nhanh" },
];
const SPEED_MODE_HINT =
  "Nhanh: mục tiêu khoảng 15 phút cho job nhỏ. Kế hoạch 1 vòng, các task viết song song trong một worktree chung, review một lần cho cả job. Không chứng minh AnTT.";

/** Hint under the speed choice; with "fast" it names the other choices that will have no effect. */
export function speedModeHint(
  speedMode: SpeedMode | "",
  planFlow: PlanFlow | "",
  verificationMode?: "off" | "antt",
): string {
  if (speedMode !== "fast") return SPEED_MODE_HINT;
  const ignored = [
    planFlow === "staged" ? `${PLAN_FLOW_LABEL} "Theo chặng"` : null,
    verificationMode === "antt" ? "Kiểm chứng AnTT" : null,
  ].filter(Boolean);
  return ignored.length > 0 ? `${SPEED_MODE_HINT} Đang bật nhưng sẽ bị bỏ qua: ${ignored.join("; ")}.` : SPEED_MODE_HINT;
}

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

export type DocLimitField = "docMaxFiles" | "docMaxCharsPerFile" | "docTotalMaxChars";

export interface DocLimitValues {
  docMaxFiles: number;
  docMaxCharsPerFile: number;
  docTotalMaxChars: number;
}

export interface DocLimitDrafts {
  docMaxFiles: string;
  docMaxCharsPerFile: string;
  docTotalMaxChars: string;
}

export type DocLimitErrors = Partial<Record<DocLimitField, string>>;

const DOC_LIMIT_LABELS: Record<DocLimitField, { label: string; min: number; max: number }> = {
  docMaxFiles: { label: "Số file tối đa", min: 5, max: 100 },
  docMaxCharsPerFile: { label: "Số ký tự tối đa mỗi file", min: 1000, max: 40000 },
  docTotalMaxChars: { label: "Tổng số ký tự tối đa", min: 5000, max: 150000 },
};

/** Validates a numeric doc-limit text input against the shared Zod schema bounds. */
export function validateDocLimitField(
  field: DocLimitField,
  raw: string,
): { valid: true; value: number } | { valid: false; error: string } {
  const trimmed = raw.trim();
  const meta = DOC_LIMIT_LABELS[field];
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      error: `${meta.label} phải là số nguyên từ ${meta.min} đến ${meta.max}.`,
    };
  }
  const num = Number(trimmed);
  const parsed = adeSettingsSchema.shape[field].safeParse(num);
  if (!parsed.success) {
    return {
      valid: false,
      error: `${meta.label} phải là số nguyên từ ${meta.min} đến ${meta.max}.`,
    };
  }
  return { valid: true, value: parsed.data };
}

/** Validates all three documentation scan limit inputs at once. */
export function validateAllDocLimits(
  drafts: DocLimitDrafts,
): { valid: true; values: DocLimitValues; errors: DocLimitErrors } | { valid: false; errors: DocLimitErrors } {
  const errors: DocLimitErrors = {};
  const values: Partial<DocLimitValues> = {};

  for (const field of ["docMaxFiles", "docMaxCharsPerFile", "docTotalMaxChars"] as const) {
    const res = validateDocLimitField(field, drafts[field]);
    if (res.valid) {
      values[field] = res.value;
    } else {
      errors[field] = res.error;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    values: values as DocLimitValues,
    errors,
  };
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
 * Builds the configOverrides.memory object preserving any templateRun.config.memory
 * subfields (hindsightUrl, graphifyUrl, scope, etc.) while applying memoryOverride.
 */
export function buildMergedMemoryConfig(
  templateMemory?: MemoryRunConfig,
  memoryOverride?: boolean | null,
): MemoryRunConfig | undefined {
  const hasTemplate = templateMemory !== undefined;
  const hasOverride = memoryOverride !== null && memoryOverride !== undefined;
  if (!hasTemplate && !hasOverride) {
    return undefined;
  }
  return {
    ...(templateMemory ?? {}),
    ...(hasOverride ? { enabled: memoryOverride } : {}),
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
