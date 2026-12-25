import type {
  AdeRoleName,
  AgentPermissionMode,
  GatePolicy,
  PlanFlow,
  ProjectPrefs,
  ProjectPrefsSaveInput,
  ProviderOption,
  RoleProviderSelection,
  SpecMode,
  SpeedMode,
} from "../../shared/contracts";
import { ADE_ROLE_NAMES } from "../../shared/contracts";

/**
 * Pure form state for `ProjectConfigPanel`: the flat editable shape, its
 * initialization from stored `ProjectPrefs`, and conversion into the
 * partial-update `ade.projects.prefs.save` payload. Kept React-free so it is
 * unit-testable; empty numeric/choice fields stay `undefined` so the server-side
 * merge preserves previously saved values (and global defaults keep applying).
 */

export interface ProjectConfigFormState {
  knowledgeText: string;
  urlsText: string;
  maxDebateRounds: string;
  specMode: SpecMode | "";
  maxReviewCycles: string;
  scalingMode: "auto" | "fixed" | "";
  planFlow: PlanFlow | "";
  speedMode: SpeedMode | "";
  maxConcurrentTasks: string;
  maxAutoConcurrency: string;
  autoCreateWorktree: boolean;
  gatePolicy: GatePolicy | "";
  agentPermissionMode: AgentPermissionMode | "";
  autoApprovePermissions: boolean;
  autoGuardPermissions: boolean;
  deliveryMode: "commit" | "branch" | "";
  docMaxFiles: string;
  docMaxCharsPerFile: string;
  docTotalMaxChars: string;
  memoryEnabled: boolean;
  hindsightEnabled: boolean;
  hindsightUrl: string;
  hindsightBankMode: "per_project" | "shared" | "";
  hindsightAllowBankInit: boolean;
  hindsightBankUrl: string;
  graphifyEnabled: boolean;
  graphifyUrl: string;
  memoryScope: "all_roles" | "debate_only" | "execution_only" | "";
  models: Record<AdeRoleName, RoleProviderSelection | undefined>;
}

/**
 * Boolean toggles default to the GLOBAL settings defaults (shared/settings.ts:
 * worktree isolation, permission auto-approve and destructive-command guarding
 * all default to true; memory defaults to enabled). Starting from these values
 * means saving an untouched form writes the same effective config instead of
 * silently flipping safety features off for the project.
 */
export function emptyProjectConfigForm(): ProjectConfigFormState {
  return {
    knowledgeText: "",
    urlsText: "",
    maxDebateRounds: "",
    specMode: "",
    maxReviewCycles: "",
    scalingMode: "",
    planFlow: "",
    speedMode: "",
    maxConcurrentTasks: "",
    maxAutoConcurrency: "",
    autoCreateWorktree: true,
    gatePolicy: "",
    agentPermissionMode: "",
    autoApprovePermissions: true,
    autoGuardPermissions: true,
    deliveryMode: "",
    docMaxFiles: "",
    docMaxCharsPerFile: "",
    docTotalMaxChars: "",
    memoryEnabled: true,
    hindsightEnabled: true,
    hindsightUrl: "",
    hindsightBankMode: "",
    hindsightAllowBankInit: false,
    hindsightBankUrl: "",
    graphifyEnabled: true,
    graphifyUrl: "",
    memoryScope: "",
    models: {
      proposer: undefined,
      critic: undefined,
      synthesizer: undefined,
      executor: undefined,
      reviewer: undefined,
    },
  };
}

/** Load the editable form from a stored prefs record (null = fresh project). */
export function projectConfigFormFromPrefs(pref: ProjectPrefs | null): ProjectConfigFormState {
  const f = emptyProjectConfigForm();
  if (!pref) return f;
  f.knowledgeText = pref.knowledgePaths.join("\n");
  f.urlsText = pref.referenceUrls.join("\n");
  const d = pref.debate;
  if (d?.maxDebateRounds !== undefined) f.maxDebateRounds = String(d.maxDebateRounds);
  f.specMode = d?.specMode ?? "";
  const e = pref.execution;
  if (e?.maxReviewCycles !== undefined) f.maxReviewCycles = String(e.maxReviewCycles);
  f.scalingMode = e?.scalingMode ?? "";
  f.planFlow = e?.planFlow ?? "";
  f.speedMode = e?.speedMode ?? "";
  if (e?.maxConcurrentTasks !== undefined) f.maxConcurrentTasks = String(e.maxConcurrentTasks);
  if (e?.maxAutoConcurrency !== undefined) f.maxAutoConcurrency = String(e.maxAutoConcurrency);
  if (e?.autoCreateWorktree !== undefined) f.autoCreateWorktree = e.autoCreateWorktree;
  f.gatePolicy = e?.gatePolicy ?? "";
  f.agentPermissionMode = e?.agentPermissionMode ?? "";
  if (e?.autoApprovePermissions !== undefined) f.autoApprovePermissions = e.autoApprovePermissions;
  if (e?.autoGuardPermissions !== undefined) f.autoGuardPermissions = e.autoGuardPermissions;
  f.deliveryMode = e?.deliveryMode ?? "";
  const ds = pref.docScan;
  if (ds?.docMaxFiles !== undefined) f.docMaxFiles = String(ds.docMaxFiles);
  if (ds?.docMaxCharsPerFile !== undefined) f.docMaxCharsPerFile = String(ds.docMaxCharsPerFile);
  if (ds?.docTotalMaxChars !== undefined) f.docTotalMaxChars = String(ds.docTotalMaxChars);
  const m = pref.memory;
  if (m) {
    if (m.enabled !== undefined) f.memoryEnabled = m.enabled;
    if (m.hindsightEnabled !== undefined) f.hindsightEnabled = m.hindsightEnabled;
    if (m.hindsightUrl !== undefined) f.hindsightUrl = m.hindsightUrl;
    f.hindsightBankMode = m.hindsightBankMode ?? "";
    f.hindsightAllowBankInit = m.hindsightAllowBankInit === true;
    if (m.hindsightBankUrl !== undefined) f.hindsightBankUrl = m.hindsightBankUrl;
    if (m.graphifyEnabled !== undefined) f.graphifyEnabled = m.graphifyEnabled;
    if (m.graphifyUrl !== undefined) f.graphifyUrl = m.graphifyUrl;
    f.memoryScope = m.scope ?? "";
  }
  if (pref.models) {
    for (const role of ADE_ROLE_NAMES) {
      f.models[role] = pref.models[role];
    }
  }
  return f;
}

/**
 * Strict integer parse for numeric config fields: only a plain run of digits
 * is accepted. Decimals ("12.9"), signs, units and trailing text are rejected
 * (return `undefined`) instead of being silently truncated — callers should
 * surface `projectConfigFormIssues` before saving.
 */
export function parseConfigInt(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** Human-readable labels of numeric fields whose text is non-empty but invalid. */
export function projectConfigFormIssues(form: ProjectConfigFormState): string[] {
  const fields: [keyof ProjectConfigFormState, string][] = [
    ["maxDebateRounds", "Số vòng tranh luận tối đa"],
    ["maxReviewCycles", "Vòng duyệt tối đa mỗi tác vụ"],
    ["maxConcurrentTasks", "Tác vụ đồng thời (cố định)"],
    ["maxAutoConcurrency", "Song song tự động tối đa"],
    ["docMaxFiles", "Số file tối đa"],
    ["docMaxCharsPerFile", "Ký tự tối đa / file"],
    ["docTotalMaxChars", "Tổng ký tự tối đa"],
  ];
  const issues: string[] = [];
  for (const [key, label] of fields) {
    const raw = form[key];
    if (typeof raw === "string" && raw.trim() !== "" && parseConfigInt(raw) === undefined) {
      issues.push(`${label} ("${raw.trim()}")`);
    }
  }
  return issues;
}

/** One item per line — commas are legal inside paths/URLs and must not split. */
export function configLinesToList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Empty optional field → `null` so the server clears the saved override. */
function clearable<T>(value: T | ""): T | null {
  return value === "" ? null : value;
}

/**
 * Convert the flat form into a partial-update payload for
 * `ade.projects.prefs.save`. Empty optional fields become `null` so the server
 * CLEARS the saved override and the global default applies again (previously
 * they were dropped as `undefined`, which silently kept stale values). Boolean
 * toggles are always sent so an explicit OFF clears a previously saved `true`.
 */
export function projectConfigFormToSaveInput(
  form: ProjectConfigFormState,
  ids: { projectId: string; projectName: string; rootPath: string },
): ProjectPrefsSaveInput {
  const models: NonNullable<ProjectPrefsSaveInput["models"]> = {};
  for (const role of ADE_ROLE_NAMES) {
    const sel = form.models[role];
    if (sel !== undefined) models[role] = sel;
  }

  return {
    projectId: ids.projectId,
    projectName: ids.projectName,
    rootPath: ids.rootPath,
    knowledgePaths: configLinesToList(form.knowledgeText),
    referenceUrls: configLinesToList(form.urlsText),
    debate: {
      maxDebateRounds: parseConfigInt(form.maxDebateRounds) ?? null,
      specMode: clearable(form.specMode),
    },
    execution: {
      maxReviewCycles: parseConfigInt(form.maxReviewCycles) ?? null,
      scalingMode: clearable(form.scalingMode),
      planFlow: clearable(form.planFlow),
      speedMode: clearable(form.speedMode),
      maxConcurrentTasks: parseConfigInt(form.maxConcurrentTasks) ?? null,
      maxAutoConcurrency: parseConfigInt(form.maxAutoConcurrency) ?? null,
      autoCreateWorktree: form.autoCreateWorktree,
      gatePolicy: clearable(form.gatePolicy),
      agentPermissionMode: clearable(form.agentPermissionMode),
      autoApprovePermissions: form.autoApprovePermissions,
      autoGuardPermissions: form.autoGuardPermissions,
      deliveryMode: clearable(form.deliveryMode),
    },
    docScan: {
      docMaxFiles: parseConfigInt(form.docMaxFiles) ?? null,
      docMaxCharsPerFile: parseConfigInt(form.docMaxCharsPerFile) ?? null,
      docTotalMaxChars: parseConfigInt(form.docTotalMaxChars) ?? null,
    },
    memory: {
      enabled: form.memoryEnabled,
      hindsightEnabled: form.hindsightEnabled,
      hindsightUrl: form.hindsightUrl.trim() || null,
      hindsightBankMode: clearable(form.hindsightBankMode),
      hindsightAllowBankInit: form.hindsightAllowBankInit,
      hindsightBankUrl: form.hindsightBankUrl.trim() || null,
      graphifyEnabled: form.graphifyEnabled,
      graphifyUrl: form.graphifyUrl.trim() || null,
      scope: clearable(form.memoryScope),
    },
    models: Object.keys(models).length > 0 ? models : undefined,
  };
}

/** Picker value for a stored role selection: object → providerId, string → itself, unset → "auto". */
export function roleSelectionPickerValue(sel: RoleProviderSelection | undefined): string {
  if (sel === undefined || sel === "auto") return "auto";
  if (typeof sel === "string") return sel;
  return sel.providerId;
}

/**
 * Picker selection → stored value. A known daemon option becomes the full
 * `{ providerId, provider, model }` object; "auto" stays "auto"; an unknown id
 * is kept as a legacy provider/model string.
 */
export function pickerValueToRoleSelection(
  id: string,
  providers: readonly ProviderOption[],
): RoleProviderSelection {
  if (id === "auto") return "auto";
  const opt = providers.find((p) => p.id === id);
  if (opt) return { providerId: opt.id, provider: opt.provider, model: opt.model };
  return id;
}
