import type { AdeRun, RunTimings } from "../../shared/contracts";

// Each function mutates `run.timings` (creating it) and is called inside store.mutate.
// `now` is an ISO timestamp. All of them tolerate restarts and repeated calls.

/** Never negative; null when either timestamp is missing or unparseable. */
function elapsedMs(from: string | undefined, to: string): number | null {
  const ms = Date.parse(to) - Date.parse(from ?? "");
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}

function timingsOf(run: AdeRun): RunTimings {
  run.timings ??= {};
  return run.timings;
}

/** Cutting the job up; starting again after a restart starts a new window and keeps the total. */
export function markDebate(run: AdeRun, event: "started" | "finished", now: string): void {
  if (Number.isNaN(Date.parse(now))) return;
  const timings = timingsOf(run);
  if (event === "started") {
    timings.debateStartedAt = now;
    delete timings.debateFinishedAt;
    return;
  }
  const ms = elapsedMs(timings.debateStartedAt, now);
  if (timings.debateFinishedAt || ms === null) return;
  timings.debateFinishedAt = now;
  timings.debateMs = (timings.debateMs ?? 0) + ms;
}

/** Add one finished agent turn (wall time) to its role's total. */
export function addDebateTurn(
  run: AdeRun,
  role: "proposer" | "critic",
  startedAt: string,
  finishedAt: string,
): void {
  const ms = elapsedMs(startedAt, finishedAt);
  if (ms === null) return;
  const timings = timingsOf(run);
  const key = `${role}Ms` as const;
  timings[key] = (timings[key] ?? 0) + ms;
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
  ].join("; ");
  const debate = labelled("cắt luồng", timings.debateMs)[0] ?? (roles ? "tranh luận" : "");
  const parts = debate ? (roles ? `${debate} (${roles})` : debate) : "";
  const head = total === null ? "Bắt đầu code" : `Bắt đầu code sau ${minutes(total)} phút`;
  return `${head}${parts ? `: ${parts}` : ""}.`;
}
