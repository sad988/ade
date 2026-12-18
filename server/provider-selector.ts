import type { PaseoApi } from "@getpaseo/client";
import type { AgentPermissionMode, DebateRole, ProviderOption } from "../shared/contracts";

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
  role: AgentRoleKind,
  modes: { id: string; label?: string; isUnattended?: boolean }[] | undefined,
  permissionMode: AgentPermissionMode = "autonomous",
): string | undefined {
  if (permissionMode === "provider_default") return undefined;
  if (!modes || modes.length === 0) return undefined;
  const ids = new Set(modes.map((m) => m.id));

  if (role === "proposer" || role === "critic" || role === "synthesizer" || role === "reviewer") {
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

export async function resolveRoleLaunches(
  paseo: PaseoApi,
  requested: Record<AgentRoleKind, string>,
  options?: { permissionMode?: AgentPermissionMode },
): Promise<Record<AgentRoleKind, ResolvedRoleLaunch>> {
  const permissionMode = options?.permissionMode ?? "autonomous";
  const snapshot = await paseo.providers.waitForReady({ timeoutMs: 8000 }).catch(() => paseo.providers.snapshot());
  const availableOptions = await discoverAvailableProviders(paseo);
  if (availableOptions.length === 0) {
    throw new Error("No enabled, ready AI providers with selectable models were found on this Paseo daemon.");
  }

  const entryByProvider = new Map(snapshot.entries.map((p) => [p.provider, p]));

  // Pick distinct default providers for debate diversity when multiple providers are ready
  const preferredByProvider = new Map<string, ProviderOption>();
  for (const opt of availableOptions) {
    const existing = preferredByProvider.get(opt.provider);
    if (!existing || (!existing.isDefault && opt.isDefault)) {
      preferredByProvider.set(opt.provider, opt);
    }
  }

  const distinctDefaults = Array.from(preferredByProvider.values());
  const primary = distinctDefaults[0] ?? availableOptions[0]!;
  const secondary = distinctDefaults[1] ?? primary;
  const tertiary = distinctDefaults[2] ?? primary;

  const autoMap: Record<AgentRoleKind, ProviderOption> = {
    proposer: primary,
    critic: secondary,
    synthesizer: tertiary,
    executor: primary,
    reviewer: secondary,
  };

  const resolveOne = (role: AgentRoleKind): ResolvedRoleLaunch => {
    const req = requested[role]?.trim();
    let chosen: ProviderOption | undefined;
    if (req && req !== "auto") {
      chosen =
        availableOptions.find((o) => o.id === req) ??
        availableOptions.find((o) => o.provider === req && o.isDefault) ??
        availableOptions.find((o) => o.provider === req);
    }
    if (!chosen) {
      chosen = autoMap[role];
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
