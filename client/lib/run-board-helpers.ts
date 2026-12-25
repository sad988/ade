import type { AdeRun, GatePolicy, RunStatus } from "../../shared/contracts";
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

const NEEDS_ACTION = new Set<RunStatus>(["awaiting_plan_approval", "awaiting_final_approval"]);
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
  | "config"
  | "intake"
  | "pendingGate"
  | "gateHistory"
  | "executions"
  | "tasksPlan"
  | "debateMessages"
  | "docs"
  | "flows"
>;

export type PipelineStageId = "docs" | "debate" | "plan_gate" | "execute" | "final_tests" | "final_gate";

export type PipelineStageStatus = "done" | "active" | "pending" | "skipped" | "failed" | "canceled";

export interface PipelineStage {
  id: PipelineStageId;
  label: string;
  status: PipelineStageStatus;
  /** Short qualifier for gate stages (e.g. "thủ công", "tự động nếu đạt"). */
  meta?: string;
}

const STAGE_ORDER: readonly PipelineStageId[] = ["docs", "debate", "plan_gate", "execute", "final_tests", "final_gate"];

const STAGE_LABELS: Record<PipelineStageId, string> = {
  docs: "Tài liệu",
  debate: "Phân tích & cắt luồng",
  plan_gate: "Duyệt danh sách luồng",
  execute: "Tranh luận, code, test từng luồng",
  final_tests: "Test cuối",
  final_gate: "Duyệt kết quả",
};

interface GateFlags {
  plan: boolean;
  final: boolean;
  /** Final gate auto-approves when every task is green (no human wait). */
  finalAuto: boolean;
}

/**
 * Resolve which gates this run actually has. `run.intake.gatePolicy` (Continuous
 * Mode jobs) wins; older runs fall back to the stored `requirePlanApproval` /
 * `requireFinalApproval` booleans.
 */
function gateFlags(run: PipelineRunInput): GateFlags {
  const policy: GatePolicy | undefined = run.intake?.gatePolicy;
  if (policy) {
    switch (policy) {
      case "manual":
        return { plan: true, final: true, finalAuto: false };
      case "review_plan":
        return { plan: true, final: true, finalAuto: true };
      case "auto_if_green":
        return { plan: false, final: true, finalAuto: true };
      case "full_auto":
        return { plan: false, final: false, finalAuto: false };
    }
  }
  return {
    plan: run.config.requirePlanApproval,
    final: run.config.requireFinalApproval,
    finalAuto: run.config.finalAutoApproveIfGreen ?? false,
  };
}

/** Flows sent back by the final tests are flow work again. */
const finalTestsRunning = (run: PipelineRunInput): boolean =>
  run.flows?.final?.status === "running" && run.flows.flows.every(({ phase }) => phase === "passed");

/** The stage a live (non-terminal) status is currently sitting on. */
function activeStageOf(run: PipelineRunInput, flags: GateFlags): PipelineStageId | null {
  switch (run.status) {
    case "reading_docs":
      return "docs";
    case "debating":
      return "debate";
    case "awaiting_plan_approval":
      return flags.plan ? "plan_gate" : "execute";
    case "executing":
      return finalTestsRunning(run) ? "final_tests" : "execute";
    case "awaiting_final_approval":
      return flags.final ? "final_gate" : "final_tests";
    default:
      return null;
  }
}

function planGatePassed(run: PipelineRunInput): boolean {
  return (
    run.executions.length > 0 ||
    run.gateHistory.some(
      (g) => g.kind === "plan" && (g.decision === "approved" || g.decision === "auto_approved"),
    ) ||
    run.pendingGate?.kind === "final"
  );
}

function planReady(run: PipelineRunInput): boolean {
  return (
    run.tasksPlan.length > 0 ||
    run.debateMessages.some((m) => m.verdict === "PLAN_READY") ||
    planGatePassed(run)
  );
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
 * messages, the task plan, resolved gates and task executions.
 */
function failedStageFor(run: PipelineRunInput, flags: GateFlags): PipelineStageId {
  if (run.pendingGate) {
    if (run.pendingGate.kind === "plan" && flags.plan) return "plan_gate";
    if (run.pendingGate.kind === "final" && flags.final) return "final_gate";
  }
  if (!planReady(run)) {
    return run.debateMessages.length > 0 || run.docs.length > 0 ? "debate" : "docs";
  }
  if (flags.plan && !planGatePassed(run)) return "plan_gate";
  if (run.executions.length === 0) return "execute";
  if (!executeFinished(run)) return "execute";
  if (run.flows?.final?.status !== "passed") return "final_tests";
  return flags.final ? "final_gate" : "final_tests";
}

function stageMeta(id: PipelineStageId, flags: GateFlags): string | undefined {
  if (id === "plan_gate") return flags.plan ? "thủ công" : undefined;
  if (id === "final_gate") {
    if (!flags.final) return undefined;
    return flags.finalAuto ? "tự động nếu đạt" : "thủ công";
  }
  return undefined;
}

function gateRequired(id: PipelineStageId, flags: GateFlags): boolean {
  if (id === "plan_gate") return flags.plan;
  if (id === "final_gate") return flags.final;
  return true;
}

/**
 * Policy-aware pipeline stepper model: docs → cutting into flows → plan gate →
 * the flows → final tests → final gate. Gates the run's policy skips are still emitted with status
 * `skipped` so the stepper can show they were bypassed. Queued runs show every
 * stage `pending`; failed/canceled runs mark the inferred stage `failed` /
 * `canceled`.
 */
export function pipelineStagesForRun(run: PipelineRunInput): PipelineStage[] {
  const flags = gateFlags(run);
  const stages: PipelineStage[] = STAGE_ORDER.map((id) => {
    const meta = stageMeta(id, flags);
    return { id, label: STAGE_LABELS[id], status: "pending" as PipelineStageStatus, ...(meta ? { meta } : {}) };
  });
  const required = (id: PipelineStageId) => gateRequired(id, flags);

  if (run.status === "queued") {
    for (const s of stages) if (!required(s.id)) s.status = "skipped";
    return stages;
  }

  if (run.status === "completed") {
    for (const s of stages) s.status = required(s.id) ? "done" : "skipped";
    return stages;
  }

  if (run.status === "failed" || run.status === "canceled") {
    const bad = failedStageFor(run, flags);
    const badIndex = STAGE_ORDER.indexOf(bad);
    const badStatus: PipelineStageStatus = run.status === "failed" ? "failed" : "canceled";
    stages.forEach((s, i) => {
      if (!required(s.id)) {
        s.status = "skipped";
      } else if (i < badIndex) {
        s.status = "done";
      } else if (i === badIndex) {
        s.status = badStatus;
      } else {
        s.status = "pending";
      }
    });
    return stages;
  }

  // Live statuses: everything before the active stage is done, the rest pending.
  let activeId = activeStageOf(run, flags);
  // A persisted pending gate is the source of truth for where the run waits.
  if (run.pendingGate?.kind === "plan" && flags.plan) activeId = "plan_gate";
  else if (run.pendingGate?.kind === "final" && flags.final) activeId = "final_gate";
  const activeIndex = activeId ? STAGE_ORDER.indexOf(activeId) : -1;
  stages.forEach((s, i) => {
    if (!required(s.id)) {
      s.status = "skipped";
    } else if (activeIndex >= 0 && i < activeIndex) {
      s.status = "done";
    } else if (i === activeIndex) {
      s.status = "active";
      if (s.id === "execute" && run.flows) s.meta = flowCounts(run.flows.flows);
    } else {
      s.status = "pending";
    }
  });
  return stages;
}
