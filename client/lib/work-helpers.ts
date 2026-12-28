import {
  type AdeRunSummary,
  isUnstartedQueuedRun,
  type QueueState,
  type UnstartedQueuedRunProbe,
} from "../../shared/contracts";
import type { FlowPhase, FlowState } from "../../shared/flows";
import { dependencyWaitTitles, queueSections } from "./queue-helpers";

/** What a job or a flow shows as: done, being worked on, asking the person, standing still, stopped. */
export type Mark = "passed" | "working" | "asking" | "waiting" | "failed";

export function phaseMark(phase: FlowPhase): Mark {
  if (phase === "passed" || phase === "asking") return phase;
  return phase === "ready" || phase === "queued" ? "waiting" : "working";
}

const STRIP_ORDER: readonly Mark[] = ["passed", "working", "asking", "failed", "waiting"];

/** One mark per flow, those that are done first. A job that stopped has nothing at work any more. */
export function flowStrip({ flowPhases = [], status }: Pick<AdeRunSummary, "flowPhases" | "status">): Mark[] {
  const live = status === "executing";
  const marks = flowPhases.map((phase) => {
    const mark = phaseMark(phase);
    return live || mark === "passed" ? mark : "waiting";
  });
  return marks.sort((a, b) => STRIP_ORDER.indexOf(a) - STRIP_ORDER.indexOf(b));
}

export const FLOW_STEPS = ["Tranh luận", "Chứng minh", "Code", "Test"] as const;

const STEP_OF: Record<Exclude<FlowPhase, "asking" | "passed">, number> = {
  drafting: 0,
  reviewing: 0,
  proving: 1,
  ready: 2,
  coding: 2,
  queued: 3,
  testing: 3,
  checking: 3,
};

/** The four steps of a flow; undefined for a step it has not reached. A question always belongs to the debate. `over`: the job has ended. */
export function stepMarks({ phase }: Pick<FlowState, "phase">, over = false): (Mark | undefined)[] {
  const here = phase === "passed" ? FLOW_STEPS.length : phase === "asking" ? 0 : STEP_OF[phase];
  return FLOW_STEPS.map((_, step) => {
    if (step < here) return "passed";
    if (step > here) return undefined;
    return over ? "waiting" : phaseMark(phase);
  });
}

const ROW_ORDER: readonly FlowPhase[] = ["asking", "checking", "testing", "coding", "proving", "reviewing", "drafting", "queued", "ready", "passed"];

/** Flows that need the person first, then those nearest to the end, then those that wait. */
export function sortFlows<T extends Pick<FlowState, "phase">>(flows: readonly T[]): T[] {
  return [...flows].sort((a, b) => ROW_ORDER.indexOf(a.phase) - ROW_ORDER.indexOf(b.phase));
}

export function runMatchesProject({ projects = [] }: Pick<AdeRunSummary, "projects">, project: string | null): boolean {
  return !project || projects.includes(project);
}

export interface WorkGroups {
  /** Jobs with a question; those whose other flows go on are under `running` too. */
  asking: AdeRunSummary[];
  running: AdeRunSummary[];
  waiting: AdeRunSummary[];
  finished: AdeRunSummary[];
  /** Finished jobs the person put away. */
  archived: AdeRunSummary[];
}

const FINISHED = new Set<AdeRunSummary["status"]>(["completed", "failed", "canceled"]);

export function groupWork(runs: readonly AdeRunSummary[], queue: QueueState | null, project: string | null): WorkGroups {
  const mine = runs.filter((run) => runMatchesProject(run, project));
  const { working, waiting, gates } = queueSections(mine, queue);
  const ended = mine.filter(({ status }) => FINISHED.has(status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    asking: [...gates, ...working.filter(({ askingCount }) => askingCount)],
    running: working,
    waiting,
    finished: ended.filter(({ archivedAt }) => !archivedAt),
    archived: ended.filter(({ archivedAt }) => archivedAt),
  };
}

/** How far a running job is, in words. */
export function progressText({ status, flowPhases = [] }: Pick<AdeRunSummary, "status" | "flowPhases">): string {
  if (status === "reading_docs") return "Đang đọc tài liệu";
  if (flowPhases.length === 0) return "Đang chia luồng";
  const passed = flowPhases.filter((phase) => phase === "passed").length;
  return passed === flowPhases.length ? "Đang chạy test cuối" : `${passed}/${flowPhases.length} luồng đạt`;
}

/** What came of a finished job, in one line. */
export function outcomeText({ status, branches = [], error }: Pick<AdeRunSummary, "status" | "branches" | "error">): string {
  if (status === "canceled") return "Đã hủy";
  if (status === "failed") return error ? `Dừng vì lỗi: ${error.split("\n")[0]}` : "Dừng vì lỗi";
  return branches.length > 0 ? `Đã commit vào ${branches.join(", ")}` : "Hoàn thành";
}

/** Why a waiting job does not start yet, when that is not just its place in the queue. */
export function waitText(run: AdeRunSummary, queue: QueueState | null, titleOf: (id: string) => string | undefined): string | null {
  const titles = dependencyWaitTitles(run, queue, titleOf);
  return titles.length > 0 ? `Chờ ${titles.join(", ")}` : null;
}

export function pauseText({ paused, pausedReason, consecutiveFailures }: QueueState): string | null {
  if (!paused) return null;
  const byItself = /failed in a row|paused automatically/i.test(pausedReason ?? "");
  return byItself ? `ADE tự tạm dừng sau ${consecutiveFailures} việc lỗi liên tiếp` : "hàng đợi đang tạm dừng";
}

/** Beside "Đang chạy": how many jobs work, and that the machine is holding them back. */
export function runningText({ activeRunIds, maxActiveRuns, machineHold }: QueueState): string {
  const count = `${activeRunIds.length} trên tối đa ${maxActiveRuns}`;
  return machineHold ? `${count} · ${machineHold}, bước mới đang chờ` : count;
}

/** "2 phút", "1 giờ 4 phút", "3 ngày". */
export function elapsedText(fromIso: string, toMs: number): string {
  const minutes = Math.max(0, Math.floor((toMs - Date.parse(fromIso)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "vừa bắt đầu";
  if (minutes < 60) return `${minutes} phút`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} ngày`;
  return minutes % 60 > 0 ? `${hours} giờ ${minutes % 60} phút` : `${hours} giờ`;
}

/** Whether goal and priority may still change: nothing has touched the job and it holds no slot. The server checks again. */
export function canEditWaiting(run: (UnstartedQueuedRunProbe & { id: string }) | null | undefined, queue: QueueState | null): boolean {
  return run != null && queue !== null && isUnstartedQueuedRun(run, queue.activeRunIds.includes(run.id));
}

export interface ReorderPlan {
  targetRunId: string;
  position: "before" | "after";
}

/** The request that puts `runId` at `index` of the waiting list; null when it is there already. */
export function reorderPlan(orderedIds: readonly string[], runId: string, index: number): ReorderPlan | null {
  const from = orderedIds.indexOf(runId);
  const others = orderedIds.filter((id) => id !== runId);
  const to = Math.max(0, Math.min(others.length, index));
  if (from < 0 || to === from || others.length === 0) return null;
  const next = others[to];
  return next ? { targetRunId: next, position: "before" } : { targetRunId: others[others.length - 1]!, position: "after" };
}

/** Where a row dragged by `dy` would land, from the measured rows of the list. */
export function dropIndex(
  orderedIds: readonly string[],
  runId: string,
  dy: number,
  frames: ReadonlyMap<string, { y: number; height: number }>,
): number {
  const dragged = frames.get(runId);
  if (!dragged) return orderedIds.indexOf(runId);
  const center = dragged.y + dy + dragged.height / 2;
  const others = orderedIds.filter((id) => id !== runId);
  const before = others.findIndex((id) => {
    const frame = frames.get(id);
    return frame !== undefined && center < frame.y + frame.height / 2;
  });
  return before < 0 ? others.length : before;
}
