import type {
  AdeRoleName,
  ProjectPrefs,
  ProjectPrefsSaveInput,
  ProviderOption,
  RoleProviderSelection,
} from "../../shared/contracts";
import { ADE_ROLE_NAMES } from "../../shared/contracts";
import type { AdeSettings } from "../../shared/settings";
import { providerOfModelId, sharedPair } from "../../shared/project-config";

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

/**
 * The model a proposer or critic will run on: its own choice in the form, else the general setting.
 * `auto` means the model ADE suggests for that role.
 */
function runningModelId(
  role: AdeRoleName,
  sel: RoleProviderSelection | undefined,
  setting: string,
  suggestions: readonly { role: string; providerId: string }[],
): string | undefined {
  const chosen = sel === undefined ? setting : roleSelectionPickerValue(sel);
  if (chosen !== "auto") return chosen;
  return suggestions.find((suggestion) => suggestion.role === role)?.providerId;
}

/**
 * A line for the settings when the proposer and the critic share a model or only a provider.
 * It only informs: saving is still allowed. Null when a model is unknown (no data yet) or nothing is shared.
 */
export function sharedPairNote(
  form: ProjectConfigFormState,
  general: Pick<AdeSettings, "proposerProvider" | "criticProvider"> | null,
  suggestions: readonly { role: string; providerId: string }[],
): string | null {
  if (!general) return null;
  const proposer = runningModelId("proposer", form.models.proposer, general.proposerProvider, suggestions);
  const critic = runningModelId("critic", form.models.critic, general.criticProvider, suggestions);
  if (!proposer || !critic) return null;
  const shared = sharedPair(proposer, critic);
  if (shared === "same-model") return `Đề xuất và Phản biện cùng model ${proposer}.`;
  if (shared === "same-provider") return `Đề xuất và Phản biện cùng nhà cung cấp ${providerOfModelId(proposer)}.`;
  return null;
}
