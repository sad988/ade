/**
 * Config layers of a queued job: job > template > project > global settings > defaults.
 * `knowledgePaths` is a deduplicated union in the order global, project, template, job.
 * Mirrors the proved AnTT model in `formal/src/Lib.antt` (`jobConfig`).
 */
import type { ProjectPrefs, RoleSuggestionRole, RunConfig } from "../shared/contracts";
import type { RoleProviderSelection } from "../shared/project-config";
import { mergeUniqueStrings } from "./docs-reader";

const ROLE_PROVIDER_FIELD_BY_ROLE: Record<RoleSuggestionRole, "proposerProvider" | "criticProvider" | "executorProvider" | "reviewerProvider"> = {
  proposer: "proposerProvider",
  critic: "criticProvider",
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

/** The project config layer of a run: a model per role. */
export function projectPrefsToRunConfig(pref: ProjectPrefs | null | undefined): Partial<RunConfig> {
  const out: Partial<RunConfig> = {};
  for (const role of Object.keys(ROLE_PROVIDER_FIELD_BY_ROLE) as RoleSuggestionRole[]) {
    const providerId = roleSelectionToProviderId(pref?.models?.[role]);
    if (providerId !== undefined) out[ROLE_PROVIDER_FIELD_BY_ROLE[role]] = providerId;
  }
  return out;
}

/**
 * One config from the layers job > template > project; `verification` merges one level deeper with
 * the same precedence. Global settings and defaults come afterwards (`mergeRunConfig`).
 */
export function mergeProjectTemplateJobConfig(input: {
  job?: Partial<RunConfig> | null;
  template?: Partial<RunConfig> | null;
  project?: Partial<RunConfig> | null;
}): Partial<RunConfig> {
  const defined = <T extends object>(layer: T | null | undefined): Partial<T> =>
    Object.fromEntries(Object.entries(layer ?? {}).filter(([, value]) => value !== undefined)) as Partial<T>;
  const layers = [input.project, input.template, input.job].map(defined);
  const merged: Partial<RunConfig> = Object.assign({}, ...layers);
  const verification = Object.assign({}, ...layers.map((layer) => defined(layer.verification))) as NonNullable<RunConfig["verification"]>;
  return { ...merged, ...(Object.keys(verification).length > 0 ? { verification } : {}) };
}

/** Where knowledge paths come from. */
export interface DocStringLayers {
  global?: readonly string[];
  project?: readonly string[];
  template?: readonly string[];
  job?: readonly string[];
}

/**
 * Effective knowledge paths: deduplicated union of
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
