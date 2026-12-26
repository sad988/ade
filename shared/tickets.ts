import type { AdeRun } from "./contracts";

/**
 * Short title for a job created from a free-text requirement: the first
 * non-empty line of the goal, whitespace-collapsed and capped at `maxChars`.
 */
export function deriveTicketTitle(goal: string, maxChars = 80): string {
  const line =
    goal
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  const collapsed = line.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars).trimEnd()}…`;
}

/** The run fields `isUnstartedQueuedRun` inspects (structural, for easy test fixtures). */
export type UnstartedQueuedRunProbe = Pick<
  AdeRun,
  | "status"
  | "startedAt"
  | "interruptedAt"
  | "decidedGate"
  | "activeRevision"
  | "currentRound"
  | "debateMessages"
  | "forum"
  | "spec"
  | "executions"
  | "pendingGate"
  | "gateHistory"
>;

/**
 * Strict predicate for editing a waiting job: the run is still a fresh queued
 * job that nothing has touched yet. A `queued` run that already started once
 * (`startedAt`), was interrupted by a restart (`interruptedAt`), holds a decided
 * or active gate/revision, or has any debate/execution/spec/forum residue is NOT
 * editable — resumed runs keep their history and must not be rewritten.
 *
 * `isSchedulerActive` must be `scheduler.isActive(run.id)`: a queued run waiting
 * for a slot is editable; one that already holds a slot is not.
 */
export function isUnstartedQueuedRun(
  run: UnstartedQueuedRunProbe,
  isSchedulerActive: boolean,
): boolean {
  return (
    run.status === "queued" &&
    !isSchedulerActive &&
    !run.startedAt &&
    !run.interruptedAt &&
    !run.decidedGate &&
    !run.activeRevision &&
    run.currentRound === 0 &&
    run.debateMessages.length === 0 &&
    run.forum.posts.length === 0 &&
    !run.spec &&
    run.executions.length === 0 &&
    run.pendingGate === null &&
    run.gateHistory.length === 0
  );
}
