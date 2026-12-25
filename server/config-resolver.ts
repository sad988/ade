/**
 * Five-layer configuration resolver for Continuous Mode jobs (Phase 2).
 *
 * Precedence for non-gate fields: job > template > project > global > schema
 * defaults. `knowledgePaths`/`referenceUrls` are a deduplicated union in the
 * order global, project, template, job. The gate fields (`GATE_CONFIG_FIELDS`)
 * are owned exclusively by `gatePolicyConfig(gatePolicy)` — no layer may set
 * them — and the requested gate policy is
 * `job ?? template ?? project ?? intakeDefaultGatePolicy`, clamped by
 * `intakeMaxGatePolicy` for every intake source other than `"ui"`.
 *
 * This mirrors the proved AnTT model in `proofs/src/Gate.antt`
 * (`jobConfigProj`, `pickPolicy`, `cap-rank`; theorems G12/G13/G14) and the
 * locked formal model `formal/src/Lib.antt` (`jobConfig`, `resolveRequestedGatePolicy`,
 * `resolveNonUiGatePolicy`).
 */
import type {
  GatePolicy,
  IntakeSource,
  JobTemplate,
  MemoryRunConfig,
  ProjectPrefs,
  RoleSuggestionRole,
  RunConfig,
} from "../shared/contracts";
import type { RoleProviderSelection } from "../shared/project-config";
import { mergeUniqueStrings } from "./docs-reader";
import { capGatePolicy, GATE_CONFIG_FIELDS, type GatePolicyName } from "./scheduler";
import type { AdeSettings } from "../shared/settings";

/** RunConfig provider fields, one per ADE role. */
export const ROLE_PROVIDER_FIELDS = [
  "proposerProvider",
  "criticProvider",
  "synthesizerProvider",
  "executorProvider",
  "reviewerProvider",
] as const;
export type RoleProviderField = (typeof ROLE_PROVIDER_FIELDS)[number];

const ROLE_PROVIDER_FIELD_BY_ROLE: Record<RoleSuggestionRole, RoleProviderField> = {
  proposer: "proposerProvider",
  critic: "criticProvider",
  synthesizer: "synthesizerProvider",
  executor: "executorProvider",
  reviewer: "reviewerProvider",
};

/** Normalize a RoleProviderSelection to the providerModel id used by paseo.agents.create. */
export function roleSelectionToProviderId(
  selection: RoleProviderSelection | string | undefined,
): string | undefined {
  if (selection === undefined || selection === null) return undefined;
  if (typeof selection === "string") return selection; // "auto" or a legacy provider/model id
  return selection.providerId;
}

/**
 * Map a stored ProjectPrefs record to the project config layer: the
 * Partial<RunConfig> it contributes (non-gate fields only), its requested gate
 * policy, its document paths/URLs, and its per-role provider ids.
 */
export function projectPrefsToRunConfig(pref: ProjectPrefs | null | undefined): Partial<RunConfig> {
  if (!pref) return {};
  const out: Partial<RunConfig> = {};

  if (pref.debate?.maxDebateRounds !== undefined) out.maxDebateRounds = pref.debate.maxDebateRounds;
  if (pref.debate?.specMode !== undefined) out.specMode = pref.debate.specMode;

  const ex = pref.execution;
  if (ex?.maxReviewCycles !== undefined) out.maxReviewCycles = ex.maxReviewCycles;
  if (ex?.scalingMode !== undefined) out.scalingMode = ex.scalingMode;
  if (ex?.planFlow !== undefined) out.planFlow = ex.planFlow;
  if (ex?.speedMode !== undefined) out.speedMode = ex.speedMode;
  if (ex?.maxConcurrentTasks !== undefined) out.maxConcurrentTasks = ex.maxConcurrentTasks;
  if (ex?.maxAutoConcurrency !== undefined) out.maxAutoConcurrency = ex.maxAutoConcurrency;
  if (ex?.autoCreateWorktree !== undefined) out.autoCreateWorktree = ex.autoCreateWorktree;
  if (ex?.agentPermissionMode !== undefined) out.agentPermissionMode = ex.agentPermissionMode;

  if (pref.docScan?.docMaxFiles !== undefined) out.docMaxFiles = pref.docScan.docMaxFiles;
  if (pref.docScan?.docMaxCharsPerFile !== undefined) out.docMaxCharsPerFile = pref.docScan.docMaxCharsPerFile;
  if (pref.docScan?.docTotalMaxChars !== undefined) out.docTotalMaxChars = pref.docScan.docTotalMaxChars;

  const mem = pref.memory;
  if (mem) {
    const memory: MemoryRunConfig = {};
    if (mem.enabled !== undefined) memory.enabled = mem.enabled;
    if (mem.hindsightEnabled !== undefined) memory.hindsightEnabled = mem.hindsightEnabled;
    if (mem.hindsightUrl !== undefined) memory.hindsightUrl = mem.hindsightUrl;
    if (mem.hindsightBankMode !== undefined) memory.hindsightBankMode = mem.hindsightBankMode;
    if (mem.hindsightBankUrl !== undefined) memory.hindsightBankUrl = mem.hindsightBankUrl;
    if (mem.hindsightAllowBankInit !== undefined) memory.hindsightAllowBankInit = mem.hindsightAllowBankInit;
    if (mem.graphifyEnabled !== undefined) memory.graphifyEnabled = mem.graphifyEnabled;
    if (mem.graphifyUrl !== undefined) memory.graphifyUrl = mem.graphifyUrl;
    if (mem.scope !== undefined) memory.scope = mem.scope;
    if (Object.keys(memory).length > 0) out.memory = memory;
  }

  for (const role of Object.keys(ROLE_PROVIDER_FIELD_BY_ROLE) as RoleSuggestionRole[]) {
    const providerId = roleSelectionToProviderId(pref.models?.[role]);
    if (providerId !== undefined) out[ROLE_PROVIDER_FIELD_BY_ROLE[role]] = providerId;
  }

  return out;
}

/** The gate policy a project requests for its jobs (undefined = no project preference). */
export function projectPrefsGatePolicy(pref: ProjectPrefs | null | undefined): GatePolicy | undefined {
  return pref?.execution?.gatePolicy;
}

/**
 * Merge the non-gate config layers job > template > project into one
 * Partial<RunConfig>. Gate fields (`GATE_CONFIG_FIELDS`) are stripped: they are
 * owned exclusively by `gatePolicyConfig(gatePolicy)` in prepareJob. `memory`
 * and `verification` merge one level deeper with the same precedence.
 * Global settings and schema defaults are applied afterwards by `mergeRunConfig`
 * against the run's base config (the model's `base : Cfg`).
 */
export function mergeProjectTemplateJobConfig(input: {
  job?: Partial<RunConfig> | null;
  template?: Partial<RunConfig> | null;
  project?: Partial<RunConfig> | null;
}): Partial<RunConfig> {
  const layers = [input.project, input.template, input.job].filter(
    (l): l is Partial<RunConfig> => l != null,
  );
  const gateFields: readonly string[] = GATE_CONFIG_FIELDS;
  const nestedKeys = new Set(["memory", "verification"]);
  const keys = new Set<string>();
  for (const layer of layers) {
    for (const key of Object.keys(layer)) keys.add(key);
  }

  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (gateFields.includes(key)) continue;
    // Priority job > template > project: layers are ordered project, template, job.
    const pick = (read: (l: Partial<RunConfig>) => unknown) => {
      for (let i = layers.length - 1; i >= 0; i--) {
        const value = read(layers[i]!);
        if (value !== undefined) return value;
      }
      return undefined;
    };
    if (nestedKeys.has(key)) {
      const merged: Record<string, unknown> = {};
      for (const layer of layers) {
        const sub = (layer as Record<string, unknown>)[key];
        if (sub && typeof sub === "object") {
          for (const [k, v] of Object.entries(sub as Record<string, unknown>)) {
            if (v !== undefined) merged[k] = v;
          }
        }
      }
      if (Object.keys(merged).length > 0) out[key] = merged;
      continue;
    }
    const value = pick((l) => (l as Record<string, unknown>)[key]);
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<RunConfig>;
}

/** String-list layers for one doc field (knowledge paths or reference URLs). */
export interface DocStringLayers {
  global?: readonly string[];
  project?: readonly string[];
  template?: readonly string[];
  job?: readonly string[];
}

/**
 * Effective knowledge paths / reference URLs: deduplicated union of
 * global settings, project prefs, template and job inputs (in that order).
 */
export function resolveDocStrings(layers: DocStringLayers): string[] {
  return mergeUniqueStrings(
    layers.global ?? [],
    layers.project ?? [],
    layers.template ?? [],
    layers.job ?? [],
  );
}

export function resolveKnowledgeAndUrls(input: {
  knowledgePaths: DocStringLayers;
  referenceUrls: DocStringLayers;
}): { knowledgePaths: string[]; referenceUrls: string[] } {
  return {
    knowledgePaths: resolveDocStrings(input.knowledgePaths),
    referenceUrls: resolveDocStrings(input.referenceUrls),
  };
}

/**
 * The requested gate policy before capping:
 * job ?? template ?? project ?? global intake default ?? "review_plan".
 */
export function resolveRequestedGatePolicy(input: {
  job?: GatePolicy | null;
  template?: GatePolicy | null;
  project?: GatePolicy | null;
  globalDefault?: GatePolicy | null;
}): GatePolicy {
  return (
    input.job ??
    input.template ??
    input.project ??
    input.globalDefault ??
    "review_plan"
  );
}

/**
 * The effective gate policy for a submission: the requested policy, except that
 * every intake source other than `"ui"` is clamped to `cap`
 * (`intakeMaxGatePolicy`, default "review_plan").
 */
export function resolveEffectiveGatePolicy(input: {
  source: IntakeSource;
  job?: GatePolicy | null;
  template?: GatePolicy | null;
  project?: GatePolicy | null;
  globalDefault?: GatePolicy | null;
  cap?: GatePolicy | null;
}): { requested: GatePolicy; effective: GatePolicy } {
  const requested = resolveRequestedGatePolicy(input);
  const effective =
    input.source === "ui"
      ? requested
      : capGatePolicy(requested as GatePolicyName, (input.cap ?? "review_plan") as GatePolicyName);
  return { requested, effective };
}

/**
 * Resolve the providerModel id for every role: job > template > project models
 * > global settings > "auto". Project selections may be `"auto"`, a legacy
 * string id, or `{ providerId, provider?, model? }`.
 */
export function resolveRoleProviderIds(input: {
  job?: Partial<RunConfig> | null;
  template?: Partial<RunConfig> | null;
  project?: ProjectPrefs | null;
  global?: Pick<
    AdeSettings,
    | "proposerProvider"
    | "criticProvider"
    | "synthesizerProvider"
    | "executorProvider"
    | "reviewerProvider"
  > | null;
}): Record<RoleProviderField, string> {
  const out = {} as Record<RoleProviderField, string>;
  for (const role of Object.keys(ROLE_PROVIDER_FIELD_BY_ROLE) as RoleSuggestionRole[]) {
    const field = ROLE_PROVIDER_FIELD_BY_ROLE[role];
    const projectId = roleSelectionToProviderId(input.project?.models?.[role]);
    out[field] =
      (input.job?.[field] as string | undefined) ??
      (input.template?.[field] as string | undefined) ??
      projectId ??
      input.global?.[field] ??
      "auto";
  }
  return out;
}

export interface RoleModelValidation {
  role: RoleSuggestionRole;
  providerId: string;
  status: "auto" | "ok" | "unknown";
  warning?: string;
}

/**
 * Validate per-role model selections. When `availableProviderIds` (the daemon's
 * `provider/model` option ids) is given, a concrete selection that is not among
 * them is reported as `unknown` with a warning — the launcher then falls back
 * to automatic selection.
 */
export function validateRoleModels(
  models: ProjectPrefs["models"] | null | undefined,
  availableProviderIds?: readonly string[],
): RoleModelValidation[] {
  const available = availableProviderIds ? new Set(availableProviderIds) : null;
  return (Object.keys(ROLE_PROVIDER_FIELD_BY_ROLE) as RoleSuggestionRole[]).map((role) => {
    const selection = models?.[role];
    const providerId = roleSelectionToProviderId(selection) ?? "auto";
    if (providerId === "auto") return { role, providerId, status: "auto" as const };
    if (available && !available.has(providerId)) {
      return {
        role,
        providerId,
        status: "unknown" as const,
        warning: `Provider model "${providerId}" for role ${role} is not available on this daemon; it will fall back to automatic selection.`,
      };
    }
    return { role, providerId, status: "ok" as const };
  });
}

/** Convenience: template + job config merge kept for callers of the old two-layer API. */
export function mergeTemplateAndJobConfig(
  template: JobTemplate["configOverrides"] | null | undefined,
  job: Partial<RunConfig> | null | undefined,
): Partial<RunConfig> {
  return mergeProjectTemplateJobConfig({ template: template ?? null, job: job ?? null });
}
