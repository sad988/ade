import type { PaseoApi } from "@getpaseo/client";
import type {
  AdeRoleName,
  ProviderOption,
  RoleSuggestion,
} from "../shared/contracts";
import { findRequestedOption, pickBestOption, resolveDebatePair } from "../shared/role-models";

export { scoreModelForRole } from "../shared/role-models";

export type AgentRoleKind = AdeRoleName;

export interface ResolvedRoleLaunch {
  providerModel: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export async function discoverAvailableProviders(paseo: PaseoApi): Promise<ProviderOption[]> {
  const snapshot = await paseo.providers.waitForReady({ timeoutMs: 8000 }).catch(() => paseo.providers.snapshot());
  const options: ProviderOption[] = [];

  for (const entry of snapshot.entries) {
    if (!entry.enabled || entry.status !== "ready") continue;
    let models: { id: string; label: string; isSelectable?: boolean; isDefault?: boolean }[] =
      entry.models ?? [];
    if (models.length === 0) {
      try {
        const listed = await paseo.providers.listModels(entry.provider);
        models = (listed.models ?? []).map((m) => ({
          id: m.id,
          label: m.label,
          isSelectable: m.isSelectable,
          isDefault: m.isDefault,
        }));
      } catch {
        continue;
      }
    }

    for (const model of models) {
      if (model.isSelectable === false) continue;
      options.push({
        id: `${entry.provider}/${model.id}`,
        provider: entry.provider,
        model: model.id,
        label: `${entry.label ?? entry.provider} — ${model.label}`,
        isDefault: Boolean(model.isDefault),
      });
    }
  }

  return options;
}

export function pickModeForRole(
  role: AgentRoleKind,
  modes: { id: string; label?: string; isUnattended?: boolean }[] | undefined,
): string | undefined {
  if (!modes || modes.length === 0) return undefined;
  const ids = new Set(modes.map((m) => m.id));

  if (
    role === "proposer" ||
    role === "critic" ||
    role === "reviewer"
  ) {
    if (ids.has("plan")) return "plan";
    const unattended = modes.find((m) => m.isUnattended === true);
    if (unattended) return unattended.id;
    return undefined;
  }

  // Executor prefers an unattended mode when available, then falls back to known edit/auto modes.
  const unattended = modes.find((m) => m.isUnattended === true);
  if (unattended) return unattended.id;

  for (const preferred of ["accept-edits", "auto", "build", "auto_edit", "smart"]) {
    if (ids.has(preferred)) return preferred;
  }
  return undefined;
}

/**
 * Recommends a diverse provider/model assignment across the ADE roles using
 * the CLIs and models currently ready on the local Paseo daemon.
 */
export function suggestRoleModels(availableOptions: readonly ProviderOption[]): RoleSuggestion[] {
  if (availableOptions.length === 0) return [];

  const distinctProviders = new Set(availableOptions.map((o) => o.provider));
  const hasMultipleProviders = distinctProviders.size > 1;

  const proposerPick = pickBestOption(availableOptions, "proposer", []);
  const criticPick = pickBestOption(availableOptions, "critic", [proposerPick.option.provider]);
  const executorPick = pickBestOption(availableOptions, "executor", []);
  const reviewerPick = pickBestOption(availableOptions, "reviewer", [executorPick.option.provider]);

  const makeReason = (
    role: AgentRoleKind,
    distinct: boolean,
    vsLabel: string,
  ): string => {
    switch (role) {
      case "proposer":
        return "Strong reasoning model for architecture & planning";
      case "critic":
        return distinct
          ? `Analytical review on a different CLI from ${vsLabel}`
          : "Strong analytical model for edge-case critique";
      case "executor":
        return "Fast coding-oriented agent for implementation";
      case "reviewer":
        return distinct
          ? `Thorough diff review on a different CLI from ${vsLabel}`
          : "Thorough analytical model for code review";
    }
  };

  const toSuggestion = (
    role: AgentRoleKind,
    pick: { option: ProviderOption; distinctFromAvoided: boolean },
    vsLabel: string,
  ): RoleSuggestion => ({
    role,
    providerId: pick.option.id,
    provider: pick.option.provider,
    model: pick.option.model,
    label: pick.option.label,
    reason: makeReason(role, pick.distinctFromAvoided, vsLabel),
  });

  return [
    toSuggestion("proposer", proposerPick, ""),
    toSuggestion("critic", criticPick, "Proposer"),
    toSuggestion("executor", executorPick, ""),
    toSuggestion("reviewer", reviewerPick, "Executor"),
  ];
}

export async function resolveRoleLaunches(
  paseo: PaseoApi,
  requested: Record<AgentRoleKind, string>,
  options?: {
    /** Called when an explicitly requested provider/model id is not on this daemon. */
    onFallback?: (role: AgentRoleKind, requested: string) => void;
    /** Models currently on quota cooldown; skipped during resolution. */
    isExhausted?: (providerModel: string) => boolean;
  },
): Promise<Record<AgentRoleKind, ResolvedRoleLaunch>> {
  const snapshot = await paseo.providers.waitForReady({ timeoutMs: 8000 }).catch(() => paseo.providers.snapshot());
  const allOptions = await discoverAvailableProviders(paseo);
  if (allOptions.length === 0) {
    throw new Error("No enabled, ready AI providers with selectable models were found on this Paseo daemon.");
  }
  // Skip quota-exhausted models; if every model is cooling down, resolve anyway —
  // the turn wrapper waits for the reset or fails clearly.
  const filtered = options?.isExhausted ? allOptions.filter((o) => !options.isExhausted!(o.id)) : allOptions;
  const availableOptions = filtered.length > 0 ? filtered : allOptions;

  const entryByProvider = new Map(snapshot.entries.map((p) => [p.provider, p]));
  const requestedOf = (role: AgentRoleKind): string => requested[role]?.trim() ?? "";
  for (const role of ["proposer", "critic", "executor", "reviewer"] as const) {
    const req = requestedOf(role);
    if (req !== "" && req !== "auto" && !findRequestedOption(availableOptions, req)) {
      options?.onFallback?.(role, req);
    }
  }

  const pair = resolveDebatePair(availableOptions, {
    proposer: requestedOf("proposer"),
    critic: requestedOf("critic"),
  })!;
  const suggestionMap = new Map(suggestRoleModels(availableOptions).map((s) => [s.role, s.providerId]));
  const fallbackOption = availableOptions[0]!;
  const suggestedOption = (role: AgentRoleKind): ProviderOption | undefined => {
    const suggestedId = suggestionMap.get(role);
    return suggestedId ? availableOptions.find((o) => o.id === suggestedId) : undefined;
  };
  const chosen: Record<AgentRoleKind, ProviderOption> = {
    proposer: pair.proposer,
    critic: pair.critic,
    executor:
      findRequestedOption(availableOptions, requestedOf("executor")) ??
      suggestedOption("executor") ??
      fallbackOption,
    reviewer:
      findRequestedOption(availableOptions, requestedOf("reviewer")) ??
      suggestedOption("reviewer") ??
      fallbackOption,
  };

  const launchFor = (role: AgentRoleKind): ResolvedRoleLaunch => {
    const providerEntry = entryByProvider.get(chosen[role].provider);
    const modeId = pickModeForRole(role, providerEntry?.modes);
    return {
      providerModel: chosen[role].id,
      ...(modeId ? { modeId } : {}),
    };
  };

  return {
    proposer: launchFor("proposer"),
    critic: launchFor("critic"),
    executor: launchFor("executor"),
    reviewer: launchFor("reviewer"),
  };
}
