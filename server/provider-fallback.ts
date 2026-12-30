import type { ProviderOption } from "../shared/contracts";
import { scoreModelForRole, type AgentRoleKind } from "./provider-selector";

/**
 * Provider quota detection and fallback support.
 *
 * `detectQuotaExhaustion` decides whether an agent turn failed (or completed with a
 * bare provider message) because the provider/model ran out of quota or tokens.
 * Context-window overflow ("context length", "prompt is too long") is explicitly
 * NOT quota: it fails the turn as before.
 *
 * `ExhaustedModels` is the in-memory registry of providerModel → cooldown-until
 * timestamp. It is deliberately not persisted across restarts.
 */

export interface QuotaExhaustionInput {
  /** Agent turn status ("idle", "error", "timeout", "permission", ...). */
  status: string;
  /** Error message when the turn errored. */
  error?: string;
  /** Assistant text of a completed turn. */
  text?: string;
  /** Clock override (epoch ms) for "resets at <time>" parsing; defaults to Date.now(). */
  now?: number;
}

export interface QuotaExhaustion {
  /** Milliseconds until the provider says the quota resets, when it said so. */
  resetMs?: number;
}

// Error status: a broad list — provider error payloads vary a lot. Claude names the window
// ("You've hit your 5-hour limit", "weekly limit", "Opus weekly limit"), hence the free words.
// Devin says "Your weekly usage quota has been exhausted".
const QUOTA_ERROR_RE =
  /quota (?:(?:has been|is|was) )?(reached|exceeded|exhausted)|insufficient_quota|usage limit|rate.?limit|(?:hit|reached) your (?:[\w-]+ ){0,3}limit|credit balance|\b429\b|too many requests|out of (tokens|credits)/i;

// Completed status: strict — only a first line that IS a provider quota message.
const QUOTA_FIRST_LINE_RE =
  /^\W*(individual |usage |rate )?(quota|limit) (reached|exceeded)|^\W*you('ve| have) (hit|reached) your (?:[\w-]+ ){0,3}limit|^\W*your (?:[\w-]+ ){0,3}quota (?:has been|is) (reached|exceeded|exhausted)|^\W*insufficient_quota|^\W*(you are )?out of (tokens|credits)/i;

// Never quota: context-window overflow fails the turn as a normal error.
const CONTEXT_OVERFLOW_RE = /context (length|window)|prompt is too long/i;

const COMPLETED_TEXT_MAX_CHARS = 600;

const RESET_IN_RE = /resets?\s+in\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)/i;
const RESET_AT_RE = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;
const RESET_AT_24H_RE = /resets?\s+at\s+(\d{1,2}):(\d{2})\b/i;

function parseResetDurationMs(duration: string): number | undefined {
  let total = 0;
  let matched = false;
  for (const m of duration.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
    const value = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    total += value * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000);
    matched = true;
  }
  return matched ? total : undefined;
}

function parseResetAtMs(text: string, now: number): number | undefined {
  const meridiem = RESET_AT_RE.exec(text);
  if (meridiem) {
    let hour = Number(meridiem[1]) % 12;
    if (meridiem[3]!.toLowerCase() === "pm") hour += 12;
    const minute = meridiem[2] ? Number(meridiem[2]) : 0;
    const target = new Date(now);
    target.setHours(hour, minute, 0, 0);
    let delta = target.getTime() - now;
    if (delta <= 0) delta += 24 * 3_600_000;
    return delta;
  }
  const h24 = RESET_AT_24H_RE.exec(text);
  if (h24) {
    const target = new Date(now);
    target.setHours(Number(h24[1]), Number(h24[2]), 0, 0);
    let delta = target.getTime() - now;
    if (delta <= 0) delta += 24 * 3_600_000;
    return delta;
  }
  return undefined;
}

/** Parses "Resets in 1m30s" / "resets at 3pm" / "resets at 15:30" into ms-until-reset. */
export function parseResetMs(text: string | undefined, now = Date.now()): number | undefined {
  if (!text) return undefined;
  const inMatch = RESET_IN_RE.exec(text);
  if (inMatch) {
    const duration = parseResetDurationMs(inMatch[1]!);
    if (duration !== undefined) return duration;
  }
  return parseResetAtMs(text, now);
}

/**
 * Returns a QuotaExhaustion when the turn outcome is a provider quota/token
 * exhaustion, otherwise null. `resetMs` is present only when the message stated
 * a reset time.
 */
export function detectQuotaExhaustion(input: QuotaExhaustionInput): QuotaExhaustion | null {
  const { status, error, text } = input;
  const now = input.now ?? Date.now();

  if (status === "error") {
    const message = error ?? "";
    if (!message || !QUOTA_ERROR_RE.test(message)) return null;
    if (CONTEXT_OVERFLOW_RE.test(message) || (text !== undefined && CONTEXT_OVERFLOW_RE.test(text))) {
      return null;
    }
    return { resetMs: parseResetMs(message, now) ?? parseResetMs(text, now) };
  }

  if (status !== "idle" && status !== "completed") return null;
  if (text === undefined) return null;
  if (text.length > COMPLETED_TEXT_MAX_CHARS) return null;
  if (text.includes("<ade_")) return null;
  if (CONTEXT_OVERFLOW_RE.test(text)) return null;

  const firstLine = text.split("\n").find((line) => line.trim().length > 0);
  if (!firstLine || !QUOTA_FIRST_LINE_RE.test(firstLine)) return null;

  const resetMs = parseResetMs(text, now);
  return resetMs === undefined ? {} : { resetMs };
}

/** Thrown by a turn when the provider reports quota/token exhaustion. */
export class QuotaExhaustedError extends Error {
  readonly quota: QuotaExhaustion | null;
  /** Assistant text when the exhaustion arrived as a completed reply. */
  readonly lastText?: string;

  constructor(message: string, quota: QuotaExhaustion | null = null, lastText?: string) {
    super(message);
    this.name = "QuotaExhaustedError";
    this.quota = quota;
    this.lastText = lastText;
  }
}

/** Cooldown-until (epoch ms) for an exhausted model: reset + 30 s, else `cooldownMinutes`. */
export function exhaustedUntilMs(
  detection: QuotaExhaustion | null,
  now: number,
  cooldownMinutes: number,
): number {
  if (detection?.resetMs !== undefined) return now + detection.resetMs + 30_000;
  return now + cooldownMinutes * 60_000;
}

/**
 * In-memory providerModel → cooldown-until map. Entries expire lazily on read.
 * Not persisted: a restart simply forgets which models were exhausted.
 */
export class ExhaustedModels {
  private readonly untilByModel = new Map<string, number>();

  mark(providerModel: string, untilMs: number): void {
    if (untilMs <= Date.now()) {
      this.untilByModel.delete(providerModel);
      return;
    }
    this.untilByModel.set(providerModel, untilMs);
  }

  isExhausted(providerModel: string, now = Date.now()): boolean {
    const until = this.untilByModel.get(providerModel);
    if (until === undefined) return false;
    if (until <= now) {
      this.untilByModel.delete(providerModel);
      return false;
    }
    return true;
  }

  /** Earliest pending cooldown end (epoch ms), ignoring expired entries. */
  earliestReset(now = Date.now()): number | undefined {
    let earliest: number | undefined;
    for (const [model, until] of this.untilByModel) {
      if (until <= now) {
        this.untilByModel.delete(model);
        continue;
      }
      if (earliest === undefined || until < earliest) earliest = until;
    }
    return earliest;
  }

  clear(): void {
    this.untilByModel.clear();
  }
}

export interface FallbackPick {
  option: ProviderOption;
  /** True when the pick reuses the counterpart role's provider (provider distinctness broken). */
  breaksDistinct: boolean;
}

function providerOfOptionId(providerModel: string | undefined, options: readonly ProviderOption[]): string | undefined {
  if (!providerModel) return undefined;
  const match = options.find((o) => o.id === providerModel);
  if (match) return match.provider;
  const slash = providerModel.indexOf("/");
  return slash > 0 ? providerModel.slice(0, slash) : providerModel;
}

/**
 * Picks the best fallback model for `role` among `options`.
 *
 * Never returns an exhausted model or the current one. Ranks by
 * `scoreModelForRole`, preferring providers other than the current model's and
 * the counterpart role's; when only the counterpart's provider is left it is
 * allowed and the pick is flagged `breaksDistinct`.
 */
export function pickFallbackModel(
  options: readonly ProviderOption[],
  role: AgentRoleKind,
  args: {
    isExhausted: (providerModel: string) => boolean;
    /** The providerModel id the turn was running on. */
    current?: string;
    /** Provider of the counterpart role (e.g. the critic for a proposer swap). */
    counterpartProvider?: string;
  },
): FallbackPick | undefined {
  const currentProvider = providerOfOptionId(args.current, options);
  const counterpartProvider = args.counterpartProvider?.trim() || undefined;

  const candidates = options.filter(
    (o) => o.id !== args.current && !args.isExhausted(o.id),
  );
  if (candidates.length === 0) return undefined;

  const tier = (o: ProviderOption): number => {
    const offCurrent = currentProvider === undefined || o.provider !== currentProvider;
    const offCounterpart = counterpartProvider === undefined || o.provider !== counterpartProvider;
    if (offCurrent && offCounterpart) return 0;
    if (offCurrent) return 1;
    return 2;
  };

  const best = [...candidates].sort((a, b) => {
    const tierDiff = tier(a) - tier(b);
    if (tierDiff !== 0) return tierDiff;
    const scoreDiff = scoreModelForRole(b, role) - scoreModelForRole(a, role);
    if (scoreDiff !== 0) return scoreDiff;
    return a.id.localeCompare(b.id);
  })[0]!;

  return {
    option: best,
    breaksDistinct: counterpartProvider !== undefined && best.provider === counterpartProvider,
  };
}
