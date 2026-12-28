import type {
  AdeRoleName,
  ProjectPrefs,
  ProjectPrefsSaveInput,
  ProviderOption,
  RoleProviderSelection,
} from "../../shared/contracts";
import { ADE_ROLE_NAMES } from "../../shared/contracts";
import type { AdeSettings } from "../../shared/settings";
import { sharedPair } from "../../shared/project-config";
import { resolveDebatePair } from "../../shared/role-models";

/**
 * Pure form state for `ProjectConfigPanel`: the documents and a model per role, loaded from the
 * stored `ProjectPrefs` and turned into the partial `ade.projects.prefs.save` payload. Kept
 * React-free so it is unit-testable.
 */
export interface ProjectConfigFormState {
  knowledgeText: string;
  models: Record<AdeRoleName, RoleProviderSelection | undefined>;
}

/** Load the editable form from a stored prefs record (null = fresh project). */
export function projectConfigFormFromPrefs(pref: ProjectPrefs | null): ProjectConfigFormState {
  const { proposer, critic, executor, reviewer } = pref?.models ?? {};
  return { knowledgeText: pref?.knowledgePaths.join("\n") ?? "", models: { proposer, critic, executor, reviewer } };
}

/** One item per line — commas are legal inside paths and must not split. */
export function configLinesToList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The payload for `ade.projects.prefs.save`; roles nobody touched are left out. */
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
    ...ids,
    knowledgePaths: configLinesToList(form.knowledgeText),
    ...(Object.keys(models).length > 0 ? { models } : {}),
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

/** A role's request as a job reads it: its own choice in the form, else the general setting. */
function requestedModel(sel: RoleProviderSelection | undefined, setting: string): string {
  return sel === undefined ? setting : roleSelectionPickerValue(sel);
}

/**
 * A line for the settings when the proposer and the critic share a model or only a provider.
 * The pair is the one a job would run: `resolveDebatePair` over the models not on quota (all of
 * them when every model is). It only informs: saving is still allowed. Null when the settings
 * are not loaded, there are no models, or nothing is shared.
 */
export function sharedPairNote(
  form: ProjectConfigFormState,
  general: Pick<AdeSettings, "proposerProvider" | "criticProvider"> | null,
  providers: readonly ProviderOption[],
  exhausted: readonly string[],
): string | null {
  if (!general) return null;
  const live = providers.filter((provider) => !exhausted.includes(provider.id));
  const pair = resolveDebatePair(live.length > 0 ? live : providers, {
    proposer: requestedModel(form.models.proposer, general.proposerProvider),
    critic: requestedModel(form.models.critic, general.criticProvider),
  });
  if (!pair) return null;
  const shared = sharedPair(pair.proposer.id, pair.critic.id);
  if (shared === "same-model") return `Đề xuất và Phản biện cùng model ${pair.proposer.id}.`;
  if (shared === "same-provider") return `Đề xuất và Phản biện cùng nhà cung cấp ${pair.proposer.provider}.`;
  return null;
}
