import type { PaseoApi } from "@getpaseo/client";
import type {
  AgentPermissionMode,
  DebateRole,
  ProviderOption,
  RoleSuggestion,
} from "../shared/contracts";

export type AgentRoleKind = DebateRole | "executor" | "reviewer";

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
  role: AgentRoleKind | "formalizer",
  modes: { id: string; label?: string; isUnattended?: boolean }[] | undefined,
  permissionMode: AgentPermissionMode = "autonomous",
): string | undefined {
  if (permissionMode === "provider_default") return undefined;
  if (!modes || modes.length === 0) return undefined;
  const ids = new Set(modes.map((m) => m.id));

  if (
    role === "proposer" ||
    role === "critic" ||
    role === "synthesizer" ||
    role === "reviewer" ||
    role === "formalizer"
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

export function scoreModelForRole(opt: ProviderOption, role: AgentRoleKind): number {
  const hay = `${opt.provider} ${opt.model} ${opt.label}`.toLowerCase();
  let score = opt.isDefault ? 4 : 0;

  // Prefer higher-tier / non-free models for reasoning-heavy roles
  const isFree = /\bfree\b|-free\b/.test(hay);
  const isContributor = /contributor/.test(hay);
  const isFlashOrFast = /\bflash\b|\bfast\b|\blightning\b|\blite\b|\bmini\b|\bhaiku\b/.test(hay);
  const isStrongReasoning =
    /\bopus\b|\bsonnet\b|\bpro\b|\bmax\b|\bhelium\b|\bhydrogen\b|\bgpt-6\b|\bgpt-5\b|\bglm-5\.4\b|\bkimi-k3\.1-pro\b|\bminimax-m4\b|\bgrok-4\.7\b|\bargon\b|\bswe-1-6-slow\b/.test(
      hay,
    );
  const isCodingSpecialist = /\bdevin\b|\bswe-2\b|\bcodex\b|\bclaude\b|\bcopilot\b|\bantigravity\b/.test(
    hay,
  );
  const isDeepAnalytical =
    /\bopus\b|\bpro\b|\bmax\b|\bhelium\b|\bdeepseek-v4-pro\b|\bglm-5\.4\b|\bqwen4-max\b|\bswe-1-6-slow\b|\bgrok-4\.7\b/.test(
      hay,
    );

  if (isContributor) score -= 6;
  if (isFree) score -= 4;

  switch (role) {
    case "proposer":
      if (isStrongReasoning) score += 12;
      if (/\bhelium\b|\bopus\b|\bqwen4-max\b|\bdeepseek-v4-pro\b|\bglm-5\.4\b/.test(hay)) score += 6;
      if (/\bhydrogen\b|\bsonnet\b|\bgpt-6\b|\bkimi-k3\.1-pro\b/.test(hay)) score += 4;
      if (isFlashOrFast) score -= 4;
      break;
    case "critic":
      if (isDeepAnalytical) score += 12;
      if (isStrongReasoning) score += 6;
      if (isFlashOrFast) score -= 5;
      break;
    case "synthesizer":
      if (isStrongReasoning) score += 10;
      if (/\bhydrogen\b|\bhelium\b|\bsonnet\b|\bopus\b|\bglm-5\.4\b|\bgpt-6\b|\bswe-1-6-slow\b/.test(hay)) {
        score += 5;
      }
      if (isFlashOrFast) score -= 3;
      break;
    case "executor":
      if (isCodingSpecialist) score += 10;
      if (/\bswe-2\b|\bcodex\b|\bsonnet\b/.test(hay)) score += 6;
      if (/\bflash-medium\b|\bhydrogen\b|\bdeepseek-v4\.1-flash\b|\bhaiku\b|\bminimax-m4\b/.test(hay)) {
        score += 4;
      }
      if (/\bslow\b/.test(hay)) score -= 5;
      break;
    case "reviewer":
      if (isDeepAnalytical) score += 10;
      if (isCodingSpecialist) score += 5;
      if (/\bslow\b|\bpro\b|\bmax\b|\bopus\b|\bhelium\b/.test(hay)) score += 4;
      if (isFlashOrFast) score -= 3;
      break;
  }

  return score;
}

function pickBestOption(
  options: readonly ProviderOption[],
  role: AgentRoleKind,
  avoidProviders: readonly string[],
): { option: ProviderOption; distinctFromAvoided: boolean } {
  const avoidSet = new Set(avoidProviders);
  const scored = options
    .map((opt) => ({
      opt,
      score: scoreModelForRole(opt, role),
      isDistinct: !avoidSet.has(opt.provider),
    }))
    .sort((a, b) => {
      if (a.isDistinct !== b.isDistinct) return a.isDistinct ? -1 : 1;
      if (b.score !== a.score) return b.score - a.score;
      return a.opt.id.localeCompare(b.opt.id);
    });
  const best = scored[0]!;
  return { option: best.opt, distinctFromAvoided: best.isDistinct && avoidSet.size > 0 };
}

/**
 * Recommends a diverse provider/model assignment across all 5 ADE roles using
 * the CLIs and models currently ready on the local Paseo daemon.
 */
export function suggestRoleModels(availableOptions: readonly ProviderOption[]): RoleSuggestion[] {
  if (availableOptions.length === 0) return [];

  const distinctProviders = new Set(availableOptions.map((o) => o.provider));
  const hasMultipleProviders = distinctProviders.size > 1;

  const proposerPick = pickBestOption(availableOptions, "proposer", []);
  const criticPick = pickBestOption(availableOptions, "critic", [proposerPick.option.provider]);
  const synthesizerPick = pickBestOption(availableOptions, "synthesizer", [
    proposerPick.option.provider,
    criticPick.option.provider,
  ]);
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
      case "synthesizer":
        return distinct
          ? "Balances debate on a 3rd distinct CLI"
          : hasMultipleProviders
            ? "Strong structured synthesis model"
            : "Balanced model for plan synthesis";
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
    toSuggestion("synthesizer", synthesizerPick, "Proposer/Critic"),
    toSuggestion("executor", executorPick, ""),
    toSuggestion("reviewer", reviewerPick, "Executor"),
  ];
}

export async function resolveRoleLaunches(
  paseo: PaseoApi,
  requested: Record<AgentRoleKind, string>,
  options?: {
    permissionMode?: AgentPermissionMode;
    /** Called when an explicitly requested provider/model id is not on this daemon. */
    onFallback?: (role: AgentRoleKind, requested: string) => void;
    /** Models currently on quota cooldown; skipped during resolution. */
    isExhausted?: (providerModel: string) => boolean;
  },
): Promise<Record<AgentRoleKind, ResolvedRoleLaunch>> {
  const permissionMode = options?.permissionMode ?? "autonomous";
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
  const suggestions = suggestRoleModels(availableOptions);
  const suggestionMap = new Map(suggestions.map((s) => [s.role, s.providerId]));
  const fallbackOption = availableOptions[0]!;

  const resolveOne = (role: AgentRoleKind): ResolvedRoleLaunch => {
    const req = requested[role]?.trim();
    let chosen: ProviderOption | undefined;
    if (req && req !== "auto") {
      chosen =
        availableOptions.find((o) => o.id === req) ??
        availableOptions.find((o) => o.provider === req && o.isDefault) ??
        availableOptions.find((o) => o.provider === req);
      if (!chosen) options?.onFallback?.(role, req);
    }
    if (!chosen) {
      const suggestedId = suggestionMap.get(role);
      chosen =
        (suggestedId ? availableOptions.find((o) => o.id === suggestedId) : undefined) ??
        fallbackOption;
    }
    const providerEntry = entryByProvider.get(chosen.provider);
    const modeId = pickModeForRole(role, providerEntry?.modes, permissionMode);
    return {
      providerModel: chosen.id,
      ...(modeId ? { modeId } : {}),
    };
  };

  return {
    proposer: resolveOne("proposer"),
    critic: resolveOne("critic"),
    synthesizer: resolveOne("synthesizer"),
    executor: resolveOne("executor"),
    reviewer: resolveOne("reviewer"),
  };
}
