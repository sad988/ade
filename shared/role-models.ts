import type { AdeRoleName, ProviderOption } from "./contracts";

/** Pure model choice shared by the server (job launch) and the client (project settings). */

export function scoreModelForRole(opt: ProviderOption, role: AdeRoleName): number {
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

export function pickBestOption(
  options: readonly ProviderOption[],
  role: AdeRoleName,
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

/** Raw requested choice: "auto" or an empty string → undefined; an id or a provider name → that option. */
export function findRequestedOption(
  options: readonly ProviderOption[],
  requested: string,
): ProviderOption | undefined {
  const key = requested.trim();
  if (key === "" || key === "auto") return undefined;
  const byId = options.find((o) => o.id === key);
  if (byId) return byId;
  const byProvider = options.filter((o) => o.provider === key);
  return byProvider.find((o) => o.isDefault) ?? byProvider[0];
}

/**
 * Proposer and Critic on different providers when the options allow it. A manual choice that is
 * not among the options counts as "auto". Returns null only when there are no options.
 */
export function resolveDebatePair(
  options: readonly ProviderOption[],
  requested: { proposer: string; critic: string },
): { proposer: ProviderOption; critic: ProviderOption } | null {
  if (options.length === 0) return null;
  const manualProposer = findRequestedOption(options, requested.proposer);
  const manualCritic = findRequestedOption(options, requested.critic);
  const proposer =
    manualProposer ??
    pickBestOption(options, "proposer", manualCritic ? [manualCritic.provider] : []).option;
  const critic =
    manualCritic ?? pickBestOption(options, "critic", [proposer.provider]).option;
  return { proposer, critic };
}
