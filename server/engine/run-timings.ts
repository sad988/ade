import type { AdeRun, RunTimings } from "../../shared/contracts";

// Each function mutates `run.timings` (creating it) and is called inside store.mutate.
// `now` is an ISO timestamp. All of them tolerate restarts and repeated calls.

interface WindowKeys {
  start: "debateStartedAt" | "planGateRequestedAt" | "proofStartedAt";
  end: "debateFinishedAt" | "planGateResolvedAt" | "proofFinishedAt";
  total: "debateMs" | "planGateWaitMs" | "proofWaitMs";
}

const DEBATE: WindowKeys = { start: "debateStartedAt", end: "debateFinishedAt", total: "debateMs" };
const PLAN_GATE: WindowKeys = { start: "planGateRequestedAt", end: "planGateResolvedAt", total: "planGateWaitMs" };
const PROOF: WindowKeys = { start: "proofStartedAt", end: "proofFinishedAt", total: "proofWaitMs" };

/** Never negative; null when either timestamp is missing or unparseable. */
function elapsedMs(from: string | undefined, to: string): number | null {
  const ms = Date.parse(to) - Date.parse(from ?? "");
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}

function timingsOf(run: AdeRun): RunTimings {
  run.timings ??= {};
  return run.timings;
}

/** A window is open while its start is set and its end is not; opening it again restarts it. */
function openWindow(run: AdeRun, keys: WindowKeys, now: string): void {
  if (Number.isNaN(Date.parse(now))) return;
  const timings = timingsOf(run);
  timings[keys.start] = now;
  delete timings[keys.end];
}

function closeWindow(run: AdeRun, keys: WindowKeys, now: string): void {
  const timings = run.timings;
  if (!timings || timings[keys.end]) return;
  const ms = elapsedMs(timings[keys.start], now);
  if (ms === null) return;
  timings[keys.end] = now;
  timings[keys.total] = (timings[keys.total] ?? 0) + ms;
}

export function markDebate(run: AdeRun, event: "started" | "finished", now: string): void {
  (event === "started" ? openWindow : closeWindow)(run, DEBATE, now);
}

/** Add one finished agent turn (wall time) to its role's total. */
export function addDebateTurn(
  run: AdeRun,
  role: "proposer" | "critic" | "synthesizer",
  startedAt: string,
  finishedAt: string,
): void {
  const ms = elapsedMs(startedAt, finishedAt);
  if (ms === null) return;
  const timings = timingsOf(run);
  const key = `${role}Ms` as const;
  timings[key] = (timings[key] ?? 0) + ms;
}

export function markPlanGate(run: AdeRun, event: "requested" | "resolved", now: string): void {
  (event === "requested" ? openWindow : closeWindow)(run, PLAN_GATE, now);
}

export function markProof(run: AdeRun, event: "started" | "finished", now: string): void {
  (event === "started" ? openWindow : closeWindow)(run, PROOF, now);
}

/** Fast mode: add the wall time of one phase. */
export function addFastTime(run: AdeRun, phase: "codeMs" | "fastReviewMs", startedAt: string, finishedAt: string): void {
  const ms = elapsedMs(startedAt, finishedAt);
  if (ms === null) return;
  const timings = timingsOf(run);
  timings[phase] = (timings[phase] ?? 0) + ms;
}

const minutes = (ms: number): string => (ms / 60_000).toFixed(1).replace(".", ",");

function labelled(label: string, ms: number | undefined): string[] {
  return ms === undefined ? [] : [`${label} ${minutes(ms)}`];
}

/** First code executor start. Returns the one-line Vietnamese summary the first time, then null. */
export function markFirstCode(run: AdeRun, now: string): string | null {
  if (run.timings?.firstCodeStartedAt || Number.isNaN(Date.parse(now))) return null;
  const timings = timingsOf(run);
  timings.firstCodeStartedAt = now;
  const total = elapsedMs(run.startedAt ?? run.createdAt, now);
  if (total !== null) timings.startToFirstCodeMs = total;

  const roles = [
    ...labelled("Proposer", timings.proposerMs),
    ...labelled("Critic", timings.criticMs),
    ...labelled("Synthesizer", timings.synthesizerMs),
  ].join("; ");
  const debate = labelled("phản biện", timings.debateMs)[0] ?? (roles ? "phản biện" : "");
  const parts = [
    ...(debate ? [roles ? `${debate} (${roles})` : debate] : []),
    ...labelled("chờ duyệt", timings.planGateWaitMs),
    ...labelled("chứng minh AnTT", timings.proofWaitMs),
  ].join(", ");
  const head = total === null ? "Bắt đầu code" : `Bắt đầu code sau ${minutes(total)} phút`;
  return `${head}${parts ? `: ${parts}` : ""}.`;
}

/** One line with the working time of a fast run; waiting for a person is not in the total. */
export function fastRunSummary(timings: RunTimings | undefined): string | null {
  const total = (timings?.debateMs ?? 0) + (timings?.codeMs ?? 0) + (timings?.fastReviewMs ?? 0);
  if (!timings || total === 0) return null;
  const parts = [
    ...labelled("kế hoạch", timings.debateMs),
    ...labelled("viết code", timings.codeMs),
    ...labelled("review và sửa", timings.fastReviewMs),
  ];
  return `Chế độ nhanh: ${minutes(total)} phút làm việc, không tính chờ duyệt (${parts.join(", ")}).`;
}
