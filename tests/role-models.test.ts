import { describe, expect, it } from "vitest";
import { suggestRoleModels } from "../server/provider-selector";
import type { ProviderOption } from "../shared/contracts";
import { findRequestedOption, resolveDebatePair } from "../shared/role-models";

function option(provider: string, model: string, label: string): ProviderOption {
  return { id: `${provider}/${model}`, provider, model, label, isDefault: false };
}

const OPUS = option("claude", "opus", "Claude — Opus");
const SONNET = option("claude", "sonnet", "Claude — Sonnet");
const GPT5 = option("openai", "gpt-5", "OpenAI — GPT-5");
const FLASH = option("google", "gemini-flash", "Google — Gemini Flash");
const OPTIONS = [OPUS, SONNET, GPT5, FLASH];

function subsets<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  const head = items[0] as T;
  const without = subsets(items.slice(1));
  return [...without, ...without.map((s) => [head, ...s])];
}

function ids(pair: { proposer: ProviderOption; critic: ProviderOption } | null): string[] | null {
  return pair ? [pair.proposer.id, pair.critic.id] : null;
}

describe("role models", () => {
  it("resolves the pair for manual and automatic choices", () => {
    const pick = (options: ProviderOption[], proposer: string, critic: string) =>
      ids(resolveDebatePair(options, { proposer, critic }));

    // Both automatic: the same pair as the suggestion, for every non-empty subset.
    for (const subset of subsets(OPTIONS).filter((s) => s.length > 0)) {
      const suggestion = suggestRoleModels(subset);
      expect(pick(subset, "auto", "auto")).toEqual([
        suggestion.find((s) => s.role === "proposer")?.providerId,
        suggestion.find((s) => s.role === "critic")?.providerId,
      ]);
    }
    expect(pick(OPTIONS, "auto", "auto")).toEqual(["claude/opus", "openai/gpt-5"]);
    // R6: all four suggestions keep their role, model, label and reason.
    expect(suggestRoleModels(OPTIONS)).toEqual([
      {
        role: "proposer",
        providerId: "claude/opus",
        provider: "claude",
        model: "opus",
        label: OPUS.label,
        reason: "Strong reasoning model for architecture & planning",
      },
      {
        role: "critic",
        providerId: "openai/gpt-5",
        provider: "openai",
        model: "gpt-5",
        label: GPT5.label,
        reason: "Analytical review on a different CLI from Proposer",
      },
      {
        role: "executor",
        providerId: "claude/sonnet",
        provider: "claude",
        model: "sonnet",
        label: SONNET.label,
        reason: "Fast coding-oriented agent for implementation",
      },
      {
        role: "reviewer",
        providerId: "openai/gpt-5",
        provider: "openai",
        model: "gpt-5",
        label: GPT5.label,
        reason: "Thorough diff review on a different CLI from Executor",
      },
    ]);

    // Proposer manual, Critic automatic: the Critic avoids the Proposer's provider.
    expect(pick(OPTIONS, "google/gemini-flash", "auto")).toEqual(["google/gemini-flash", "claude/opus"]);
    expect(pick(OPTIONS, "claude/sonnet", "auto")).toEqual(["claude/sonnet", "openai/gpt-5"]);
    // Critic manual, Proposer automatic: the Proposer avoids the Critic's provider.
    expect(pick(OPTIONS, "auto", "claude/opus")).toEqual(["openai/gpt-5", "claude/opus"]);

    // Both manual: kept as chosen, even on the same provider or the same model.
    expect(pick(OPTIONS, "claude/opus", "claude/sonnet")).toEqual(["claude/opus", "claude/sonnet"]);
    expect(pick(OPTIONS, "openai/gpt-5", "openai/gpt-5")).toEqual(["openai/gpt-5", "openai/gpt-5"]);

    // A manual choice that is not on the daemon counts as automatic and still avoids the other role.
    expect(pick(OPTIONS, "xai/grok", "auto")).toEqual(["claude/opus", "openai/gpt-5"]);
    expect(pick(OPTIONS, "xai/grok", "claude/sonnet")).toEqual(["openai/gpt-5", "claude/sonnet"]);
    expect(pick(OPTIONS, "xai/grok", "xai/grok")).toEqual(["claude/opus", "openai/gpt-5"]);

    // One provider only: the automatic role takes that provider's best model, even the same as the other role.
    const oneProvider = [OPUS, SONNET];
    expect(pick(oneProvider, "auto", "auto")).toEqual(["claude/opus", "claude/opus"]);
    expect(pick(oneProvider, "claude/sonnet", "auto")).toEqual(["claude/sonnet", "claude/opus"]);
    expect(pick(oneProvider, "auto", "claude/sonnet")).toEqual(["claude/opus", "claude/sonnet"]);
    expect(pick([SONNET], "auto", "auto")).toEqual(["claude/sonnet", "claude/sonnet"]);
    expect(resolveDebatePair([], { proposer: "auto", critic: "auto" })).toBeNull();

    // A bare provider name is a manual choice: the provider's default, else its first model in the list. Never by score.
    const withDefault = [OPUS, { ...SONNET, isDefault: true }, GPT5, FLASH];
    expect(pick([SONNET, OPUS, GPT5, FLASH], "claude", "auto")).toEqual(["claude/sonnet", "openai/gpt-5"]);
    expect(pick(withDefault, "claude", "auto")).toEqual(["claude/sonnet", "openai/gpt-5"]);
    expect(pick(withDefault, "auto", "claude")).toEqual(["openai/gpt-5", "claude/sonnet"]);
    // A name that is not on the list counts as automatic.
    expect(pick(OPTIONS, "xai", "auto")).toEqual(["claude/opus", "openai/gpt-5"]);

    // findRequestedOption: trimmed id, provider name (default first), and "auto"/empty/unknown → undefined.
    expect(findRequestedOption(withDefault, "claude")?.id).toBe("claude/sonnet");
    expect(findRequestedOption(OPTIONS, " claude ")?.id).toBe("claude/opus");
    expect(findRequestedOption(OPTIONS, "auto")).toBeUndefined();
    expect(findRequestedOption(OPTIONS, "")).toBeUndefined();
    expect(findRequestedOption(OPTIONS, "xai")).toBeUndefined();
  });

  it("holds for every choice", () => {
    const choices = ["auto", ...OPTIONS.map((o) => o.id), "claude", "xai/grok", "xai"];
    // Expected manual option for a choice: an exact id, else a provider name's first model.
    const manualOf = (subset: ProviderOption[], choice: string) =>
      subset.find((o) => o.id === choice) ?? subset.find((o) => o.provider === choice);
    for (const subset of subsets(OPTIONS)) {
      const providers = new Set(subset.map((o) => o.provider));
      for (const proposer of choices) {
        for (const critic of choices) {
          const pair = resolveDebatePair(subset, { proposer, critic });
          expect(pair === null).toBe(subset.length === 0);
          if (!pair) continue;

          const manualProposer = proposer === "auto" ? undefined : manualOf(subset, proposer);
          const manualCritic = critic === "auto" ? undefined : manualOf(subset, critic);
          // FP-1: a manual choice on the list is kept; one off the list gives the automatic result.
          if (manualProposer) expect(pair.proposer).toEqual(manualProposer);
          else expect(pair).toEqual(resolveDebatePair(subset, { proposer: "auto", critic }));
          if (manualCritic) expect(pair.critic).toEqual(manualCritic);
          else expect(pair).toEqual(resolveDebatePair(subset, { proposer, critic: "auto" }));

          // FP-2: when a role is automatic, two providers give two different providers; one provider gives that one.
          if (manualProposer && manualCritic) continue;
          if (providers.size >= 2) {
            expect(pair.proposer.provider).not.toBe(pair.critic.provider);
          } else {
            const only = [...providers][0];
            expect(pair.proposer.provider).toBe(only);
            expect(pair.critic.provider).toBe(only);
          }
        }
      }
    }
  });
});
