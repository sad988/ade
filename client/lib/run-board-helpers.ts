import type { AdeRun, RunStatus } from "../../shared/contracts";
import { flowCounts } from "./flow-helpers";

/**
 * Tasks-board lanes for the run list. Every run lands in exactly one lane:
 * `queued` counts as `active` (in flight, waiting for a scheduler slot) rather
 * than `stopped`, since the run is still expected to proceed.
 */
export type RunLane = "needs_action" | "active" | "done" | "stopped";

export const RUN_LANES: readonly RunLane[] = ["needs_action", "active", "done", "stopped"];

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

/** The AdeRun fields the pipeline stepper needs (structural subset, test-friendly). */
export type PipelineRunInput = Pick<
  AdeRun,
  | "status"
  | "pendingGate"
  | "executions"
  | "tasksPlan"
  | "debateMessages"
  | "docs"
  | "flows"
>;

export type PipelineStageId = "docs" | "debate" | "execute" | "final_tests" | "final_gate";

export type PipelineStageStatus = "done" | "active" | "pending" | "failed" | "canceled";

export interface PipelineStage {
  id: PipelineStageId;
  label: string;
  status: PipelineStageStatus;
  /** How far the flows are, or how the result is accepted. */
  meta?: string;
}

const STAGE_ORDER: readonly PipelineStageId[] = ["docs", "debate", "execute", "final_tests", "final_gate"];

const STAGE_LABELS: Record<PipelineStageId, string> = {
  docs: "Tài liệu",
  debate: "Phân tích & cắt luồng",
  execute: "Tranh luận, code, test từng luồng",
  final_tests: "Test cuối",
  final_gate: "Kết quả",
};

/** Flows sent back by the final tests are flow work again. */
const finalTestsRunning = (run: PipelineRunInput): boolean =>
  run.flows?.final?.status === "running" && run.flows.flows.every(({ phase }) => phase === "passed");

/** The stage a live (non-terminal) status is currently sitting on. */
function activeStageOf(run: PipelineRunInput): PipelineStageId | null {
  // A persisted question is the source of truth for where the run waits.
  if (run.pendingGate?.kind === "final") return "final_gate";
  switch (run.status) {
    case "reading_docs":
      return "docs";
    case "debating":
      return "debate";
    case "executing":
      return finalTestsRunning(run) ? "final_tests" : "execute";
    case "awaiting_final_approval":
      return "final_gate";
    default:
      return null;
  }
}

function executeFinished(run: PipelineRunInput): boolean {
  return (
    run.executions.length > 0 &&
    run.executions.every((e) => e.status === "completed" || e.status === "skipped")
  );
}

/**
 * For failed/canceled runs the status alone does not say where the pipeline
 * stopped, so infer the last reached stage from persisted evidence: debate
 * messages, the list of flows and task executions.
 */
function failedStageFor(run: PipelineRunInput): PipelineStageId {
  if (run.pendingGate?.kind === "final") return "final_gate";
  if (run.executions.length === 0 && run.tasksPlan.length === 0) {
    return run.debateMessages.length > 0 || run.docs.length > 0 ? "debate" : "docs";
  }
  if (!executeFinished(run)) return "execute";
  return run.flows?.final?.status === "passed" ? "final_gate" : "final_tests";
}

/**
 * Pipeline stepper model: docs → cutting into flows → the flows → final tests → result. Queued runs
 * show every stage `pending`; failed/canceled runs mark the inferred stage `failed` / `canceled`.
 */
export function pipelineStagesForRun(run: PipelineRunInput): PipelineStage[] {
  const { status } = run;
  const stopped = status === "failed" || status === "canceled";
  const here = stopped ? failedStageFor(run) : activeStageOf(run);
  const hereIndex = here ? STAGE_ORDER.indexOf(here) : -1;
  return STAGE_ORDER.map((id, index) => {
    const stage: PipelineStage = { id, label: STAGE_LABELS[id], status: "pending" };
    if (status === "completed" || index < hereIndex) stage.status = "done";
    else if (index === hereIndex) stage.status = stopped ? status : "active";
    if (id === "final_gate") stage.meta = stage.status === "active" ? "hỏi bạn" : "tự động nếu đạt";
    else if (id === "execute" && stage.status === "active" && run.flows) stage.meta = flowCounts(run.flows.flows);
    return stage;
  });
}
