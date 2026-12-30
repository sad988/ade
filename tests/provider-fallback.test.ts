import { describe, expect, it } from "vitest";
import type { ProviderOption } from "../shared/contracts";
import {
  ExhaustedModels,
  detectQuotaExhaustion,
  exhaustedUntilMs,
  parseResetMs,
  pickFallbackModel,
} from "../server/provider-fallback";

describe("detectQuotaExhaustion — completed status", () => {
  it("detects a bare provider quota line and parses 'Resets in 1m30s'", () => {
    const result = detectQuotaExhaustion({
      status: "idle",
      text: "Individual quota reached … Resets in 1m30s.",
    });
    expect(result).not.toBeNull();
    expect(result!.resetMs).toBe(90_000);
  });

  it("detects \"You've hit your usage limit\" with a clock reset", () => {
    const result = detectQuotaExhaustion({
      status: "completed",
      text: "You've hit your usage limit · resets 3pm",
      now: new Date("2026-12-22T10:00:00").getTime(),
    });
    expect(result).not.toBeNull();
    // 10:00 → 15:00 today = 5h
    expect(result!.resetMs).toBe(5 * 3_600_000);
  });

  it("detects when the quota line is the first non-empty line", () => {
    const result = detectQuotaExhaustion({
      status: "idle",
      text: "\n\n  insufficient_quota\nretry later",
    });
    expect(result).not.toBeNull();
  });

  it("does not detect quota words on a later line only", () => {
    const result = detectQuotaExhaustion({
      status: "idle",
      text: "Done.\nNote: the provider said quota reached for the other model.",
    });
    expect(result).toBeNull();
  });

  it("does not detect 'Added rate limit and 429 handling; resets in parsing tested.'", () => {
    expect(
      detectQuotaExhaustion({
        status: "idle",
        text: "Added rate limit and 429 handling; resets in parsing tested.",
      }),
    ).toBeNull();
  });

  it("does not detect 'APPROVED — quota detector covers usage limit.'", () => {
    expect(
      detectQuotaExhaustion({
        status: "idle",
        text: "APPROVED — quota detector covers usage limit.",
      }),
    ).toBeNull();
  });

  it("does not detect a short executor reply about quota code", () => {
    expect(
      detectQuotaExhaustion({
        status: "idle",
        text: "Implemented the quota check in provider-fallback.ts and added unit tests for it.",
      }),
    ).toBeNull();
  });

  it("does not detect a long proposal even if it mentions quota", () => {
    const text = `## Plan\n${"The design handles quota and rate limits carefully. ".repeat(30)}`;
    expect(text.length).toBeGreaterThan(600);
    expect(detectQuotaExhaustion({ status: "idle", text })).toBeNull();
  });

  it("does not detect text containing an <ade_ block", () => {
    expect(
      detectQuotaExhaustion({
        status: "idle",
        text: "Individual quota reached\n<ade_proposal>{}</ade_proposal>",
      }),
    ).toBeNull();
  });

  it("does not detect context-window overflow on completed text", () => {
    expect(
      detectQuotaExhaustion({
        status: "idle",
        text: "Error: prompt is too long for the context window.",
      }),
    ).toBeNull();
  });
});

describe("detectQuotaExhaustion — error status", () => {
  it("detects '429 Too Many Requests'", () => {
    const result = detectQuotaExhaustion({ status: "error", error: "429 Too Many Requests" });
    expect(result).not.toBeNull();
  });

  it("detects 'insufficient_quota'", () => {
    const result = detectQuotaExhaustion({ status: "error", error: "insufficient_quota" });
    expect(result).not.toBeNull();
  });

  it("detects usage-limit and rate-limit phrasing", () => {
    for (const error of [
      "quota exceeded for this model",
      "usage limit reached for this billing period",
      "rate limit exceeded, retry later",
      "hit your usage limit",
      "credit balance too low",
      "out of tokens",
    ]) {
      expect(detectQuotaExhaustion({ status: "error", error }), error).not.toBeNull();
    }
  });

  it("detects Claude's named windows and parses the reset time", () => {
    const now = new Date("2026-12-23T18:15:00").getTime();
    const text = "You've hit your 5-hour limit · resets 10:30pm (Asia/Bangkok)";
    const expected = { resetMs: 4.25 * 3_600_000 };
    expect(detectQuotaExhaustion({ status: "error", error: text, now })).toEqual(expected);
    expect(detectQuotaExhaustion({ status: "idle", text, now })).toEqual(expected);
    for (const error of ["You've hit your weekly limit", "You've reached your Opus weekly limit", "You've hit your session limit"]) {
      expect(detectQuotaExhaustion({ status: "error", error }), error).not.toBeNull();
      expect(detectQuotaExhaustion({ status: "idle", text: error }), error).not.toBeNull();
    }
  });

  it("detects Devin's exhausted weekly quota, as an error and as a completed reply", () => {
    const message =
      "Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.";
    expect(detectQuotaExhaustion({ status: "error", error: message })).not.toBeNull();
    expect(detectQuotaExhaustion({ status: "idle", text: message })).not.toBeNull();
    expect(detectQuotaExhaustion({ status: "idle", text: "Handled the case where your quota has been exhausted." })).toBeNull();
  });

  it("does not detect 'prompt is too long'", () => {
    expect(
      detectQuotaExhaustion({ status: "error", error: "prompt is too long" }),
    ).toBeNull();
  });

  it("does not detect context-length errors even with a 429", () => {
    expect(
      detectQuotaExhaustion({
        status: "error",
        error: "429 context length exceeded: prompt is too long",
      }),
    ).toBeNull();
  });

  it("does not detect unrelated errors", () => {
    expect(
      detectQuotaExhaustion({ status: "error", error: "ENOENT: no such file or directory" }),
    ).toBeNull();
  });

  it("ignores non-error/non-idle statuses", () => {
    expect(
      detectQuotaExhaustion({ status: "timeout", error: "429 Too Many Requests" }),
    ).toBeNull();
  });
});

describe("parseResetMs", () => {
  it("parses 'Resets in 1m30s' as 90000 ms", () => {
    expect(parseResetMs("Individual quota reached … Resets in 1m30s.")).toBe(90_000);
  });

  it("parses hours and seconds", () => {
    expect(parseResetMs("quota exceeded, resets in 2h")).toBe(7_200_000);
    expect(parseResetMs("quota exceeded, resets in 45s")).toBe(45_000);
    expect(parseResetMs("quota exceeded, resets in 1h 5m 10s")).toBe(3_910_000);
  });

  it("parses 'resets at 3pm' relative to now", () => {
    const now = new Date("2026-12-22T10:00:00").getTime();
    expect(parseResetMs("resets at 3pm", now)).toBe(5 * 3_600_000);
    // After 3pm it means tomorrow.
    const later = new Date("2026-12-22T16:00:00").getTime();
    expect(parseResetMs("resets at 3pm", later)).toBe(23 * 3_600_000);
  });

  it("returns undefined when no reset is stated", () => {
    expect(parseResetMs("Individual quota reached.")).toBeUndefined();
    expect(parseResetMs(undefined)).toBeUndefined();
  });
});

describe("exhaustedUntilMs", () => {
  it("uses reset + 30 s when a reset was parsed", () => {
    const now = 1_000_000;
    expect(exhaustedUntilMs({ resetMs: 90_000 }, now, 30)).toBe(now + 90_000 + 30_000);
  });

  it("falls back to quotaCooldownMinutes", () => {
    const now = 1_000_000;
    expect(exhaustedUntilMs({}, now, 30)).toBe(now + 30 * 60_000);
    expect(exhaustedUntilMs(null, now, 5)).toBe(now + 5 * 60_000);
  });
});

describe("ExhaustedModels", () => {
  it("marks, queries and expires entries", () => {
    const registry = new ExhaustedModels();
    const t0 = Date.now();
    registry.mark("claude/opus", t0 + 60_000);
    expect(registry.isExhausted("claude/opus", t0)).toBe(true);
    expect(registry.isExhausted("claude/opus", t0 + 60_001)).toBe(false);
    expect(registry.isExhausted("other/model", t0)).toBe(false);
  });

  it("reports the earliest pending reset and prunes expired entries", () => {
    const registry = new ExhaustedModels();
    const t0 = Date.now();
    registry.mark("a/m1", t0 + 100_000);
    registry.mark("a/m2", t0 + 50_000);
    registry.mark("a/m3", t0 - 1);
    expect(registry.earliestReset(t0)).toBe(t0 + 50_000);
    expect(registry.earliestReset(t0 + 60_000)).toBe(t0 + 100_000);
    expect(registry.earliestReset(t0 + 200_000)).toBeUndefined();
  });

  it("clear() empties the registry", () => {
    const registry = new ExhaustedModels();
    registry.mark("a/m", Date.now() + 60_000);
    registry.clear();
    expect(registry.isExhausted("a/m")).toBe(false);
  });
});

function opt(provider: string, model: string, isDefault = false): ProviderOption {
  return { id: `${provider}/${model}`, provider, model, label: `${provider} ${model}`, isDefault };
}

describe("pickFallbackModel", () => {
  const options = [
    opt("claude", "opus-5", true),
    opt("claude", "sonnet-5"),
    opt("openai", "gpt-5.2"),
    opt("google", "gemini-3-pro"),
  ];
  const noneExhausted = () => false;

  it("never returns an exhausted or the current model", () => {
    // Exhaustive check over every candidate/exhausted/current combination on a small set.
    const small = options.slice(0, 3);
    const ids = small.map((o) => o.id);
    for (let mask = 0; mask < 1 << ids.length; mask += 1) {
      const exhausted = new Set(ids.filter((_, i) => mask & (1 << i)));
      for (const current of [undefined, ...ids]) {
        const pick = pickFallbackModel(small, "proposer", {
          isExhausted: (id) => exhausted.has(id),
          current,
        });
        if (pick === undefined) {
          // Every candidate is exhausted or current.
          for (const o of small) {
            if (o.id !== current) expect(exhausted.has(o.id), `${o.id} should be exhausted`).toBe(true);
          }
        } else {
          expect(pick.option.id).not.toBe(current);
          expect(exhausted.has(pick.option.id)).toBe(false);
        }
      }
    }
  });

  it("prefers a provider that is neither current's nor the counterpart's", () => {
    // current claude/opus exhausted-equivalent; critic is on openai → pick google.
    const pick = pickFallbackModel(options, "proposer", {
      isExhausted: noneExhausted,
      current: "claude/opus-5",
      counterpartProvider: "openai",
    });
    expect(pick).toBeDefined();
    expect(pick!.option.provider).toBe("google");
    expect(pick!.breaksDistinct).toBe(false);
  });

  it("allows the counterpart's provider with breaksDistinct when nothing else remains", () => {
    const pick = pickFallbackModel(
      [opt("claude", "opus-5"), opt("openai", "gpt-5.2")],
      "proposer",
      {
        isExhausted: noneExhausted,
        current: "claude/opus-5",
        counterpartProvider: "openai",
      },
    );
    expect(pick!.option.provider).toBe("openai");
    expect(pick!.breaksDistinct).toBe(true);
  });

  it("prefers the counterpart's provider over the current model's own provider", () => {
    const pick = pickFallbackModel(
      [opt("claude", "sonnet-5"), opt("openai", "gpt-5.2")],
      "proposer",
      {
        isExhausted: noneExhausted,
        current: "claude/opus-5",
        counterpartProvider: "openai",
      },
    );
    expect(pick!.option.provider).toBe("openai");
    expect(pick!.breaksDistinct).toBe(true);
  });

  it("still falls back to another model on the current provider as a last resort", () => {
    const pick = pickFallbackModel(
      [opt("claude", "opus-5"), opt("claude", "sonnet-5")],
      "executor",
      { isExhausted: noneExhausted, current: "claude/opus-5" },
    );
    expect(pick!.option.id).toBe("claude/sonnet-5");
    expect(pick!.breaksDistinct).toBe(false);
  });

  it("skips exhausted models even when they would score highest", () => {
    const pick = pickFallbackModel(options, "proposer", {
      isExhausted: (id) => id === "claude/opus-5" || id === "google/gemini-3-pro",
      current: "openai/gpt-5.2",
    });
    expect(pick!.option.id).toBe("claude/sonnet-5");
  });

  it("returns undefined when every other model is exhausted", () => {
    const registry = new ExhaustedModels();
    for (const o of options) registry.mark(o.id, Date.now() + 60_000);
    const pick = pickFallbackModel(options, "critic", {
      isExhausted: (id) => registry.isExhausted(id),
      current: "claude/opus-5",
    });
    expect(pick).toBeUndefined();
  });
});

describe("FP-4 fallback-never-exhausted", () => {
  // AnTT model.FallbackModel.fallback-never-exhausted:
  // pickFallback cs ex cur returns some m ⇒ m ∈ cs ∧ m ∉ ex ∧ m ≠ cur;
  // returns none ⇒ every candidate is skipped (exhausted or current).
  // Stated against the real pickFallbackModel over randomized candidate lists.
  it("FP-4: returned model is a non-exhausted non-current candidate; none means all skipped", () => {
    let seed = 0x9e3779b9;
    const rand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      seed >>>= 0;
      return seed / 0x1_0000_0000;
    };
    const providers = ["alpha", "beta", "gamma", "delta"];
    const roles = ["proposer", "critic", "executor", "reviewer"] as const;

    for (let iter = 0; iter < 20_000; iter += 1) {
      const options: ProviderOption[] = [];
      const count = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < count; i += 1) {
        const provider = providers[Math.floor(rand() * providers.length)]!;
        const model = `m${Math.floor(rand() * 4)}`;
        const o = opt(provider, model);
        if (!options.some((x) => x.id === o.id)) options.push(o);
      }
      const exhausted = new Set(options.filter(() => rand() < 0.4).map((o) => o.id));
      const current = rand() < 0.3 ? options[Math.floor(rand() * options.length)]!.id : undefined;
      const counterpartProvider = rand() < 0.5 ? providers[Math.floor(rand() * providers.length)] : undefined;
      const role = roles[Math.floor(rand() * roles.length)]!;

      const pick = pickFallbackModel(options, role, {
        isExhausted: (id) => exhausted.has(id),
        current,
        counterpartProvider,
      });
      const optionIds = new Set(options.map((o) => o.id));
      if (pick !== undefined) {
        expect(optionIds.has(pick.option.id)).toBe(true);
        expect(exhausted.has(pick.option.id)).toBe(false);
        expect(pick.option.id).not.toBe(current);
      } else {
        for (const o of options) {
          expect(exhausted.has(o.id) || o.id === current).toBe(true);
        }
      }
    }
  });
});
