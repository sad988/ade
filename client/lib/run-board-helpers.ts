import type { RunStatus } from "../../shared/contracts";

/**
 * Tasks-board lanes for the run list. Every run lands in exactly one lane:
 * `queued` counts as `active` (in flight, waiting for a scheduler slot) rather
 * than `stopped`, since the run is still expected to proceed.
 */
export type RunLane = "needs_action" | "active" | "done" | "stopped";

export const RUN_LANE_LABELS: Record<RunLane, string> = {
  needs_action: "Cần bạn",
  active: "Đang chạy",
  done: "Hoàn thành",
  stopped: "Đã dừng",
};

const NEEDS_ACTION = new Set<RunStatus>(["awaiting_final_approval"]);
const DONE = new Set<RunStatus>(["completed"]);
const STOPPED = new Set<RunStatus>(["failed", "canceled"]);

/** What decides the lane of a run. */
export interface LaneRun {
  status: RunStatus;
  /** Flows waiting for an answer; the others go on, so the status alone does not show it. */
  askingCount?: number;
}

export function runLaneOf({ status, askingCount }: LaneRun): RunLane {
  if (NEEDS_ACTION.has(status) || askingCount) return "needs_action";
  if (DONE.has(status)) return "done";
  if (STOPPED.has(status)) return "stopped";
  return "active";
}

export const askingLabel = (count: number): string => `Hỏi bạn: ${count} luồng`;

export function countRunsByLane<T extends LaneRun>(runs: readonly T[]): Record<RunLane, number> {
  const counts: Record<RunLane, number> = { needs_action: 0, active: 0, done: 0, stopped: 0 };
  for (const run of runs) counts[runLaneOf(run)] += 1;
  return counts;
}

export interface RunFilter {
  /** Case-insensitive substring matched against id, title and goal. */
  search?: string;
  /** Restrict to one lane; undefined or "all" keeps every lane. */
  lane?: RunLane | "all";
}

export function filterRuns<T extends LaneRun & { id: string; title: string; goal: string }>(
  runs: readonly T[],
  filter: RunFilter,
): T[] {
  const lane = filter.lane;
  const needle = filter.search?.trim().toLowerCase() ?? "";
  return runs.filter((run) => {
    if (lane && lane !== "all" && runLaneOf(run) !== lane) return false;
    if (!needle) return true;
    return (
      run.id.toLowerCase().includes(needle) ||
      run.title.toLowerCase().includes(needle) ||
      run.goal.toLowerCase().includes(needle)
    );
  });
}

/** Completed/total clamped to [0, 1]; an empty denominator yields 0. */
export function progressRatio(completed: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, completed / total));
}
