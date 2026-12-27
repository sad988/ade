import type { AdeRun } from "../../shared/contracts";
import { FLOW_PHASE_LABELS, type FlowFinal, type FlowPhase, type FlowState } from "../../shared/flows";
import { isTerminalRunStatus } from "./ade-helpers";

export type FlowTone = "neutral" | "accent" | "success" | "warning" | "danger";

const GROUPS: readonly { label: string; phases: readonly FlowPhase[] }[] = [
  { label: "hỏi bạn", phases: ["asking"] },
  { label: "soi test", phases: ["checking"] },
  { label: "tranh luận", phases: ["drafting", "reviewing", "proving"] },
  { label: "chờ file", phases: ["ready"] },
  { label: "code", phases: ["coding"] },
  { label: "chờ test", phases: ["queued"] },
  { label: "test contract", phases: ["testing"] },
];

/** For example "3/9 đạt · 1 hỏi bạn · 4 tranh luận · 1 code". */
export function flowCounts(flows: readonly Pick<FlowState, "phase">[]): string {
  const count = (phases: readonly FlowPhase[]) => flows.filter(({ phase }) => phases.includes(phase)).length;
  const open = GROUPS.map(({ label, phases }) => ({ label, total: count(phases) })).filter(({ total }) => total > 0);
  return [`${count(["passed"])}/${flows.length} đạt`, ...open.map(({ label, total }) => `${total} ${label}`)].join(" · ");
}

/** What a flow that stands still is waiting for; null when it is at work or nothing specific is known. */
export function flowWaitsFor(flow: FlowState, run: Pick<AdeRun, "flows" | "tasksPlan">): string | null {
  const board = run.flows;
  if (!board) return null;
  const planOf = (id: string) => run.tasksPlan.find((task) => task.id === id);
  if (flow.phase === "reviewing") {
    const early: readonly FlowPhase[] = ["drafting", "reviewing", "proving", "asking"];
    const open = board.flows.filter(({ id, phase }) => planOf(flow.id)?.dependsOn.includes(id) && early.includes(phase));
    return open.length > 0 ? `Chờ contract của ${open.map(({ id }) => id).join(", ")}` : null;
  }
  if (flow.phase === "ready") {
    if (!board.setupDone) return "Chờ chuẩn bị môi trường";
    const filesOf = (other: FlowState) => other.contract?.files ?? planOf(other.id)?.files ?? [];
    const mine = new Set(filesOf(flow));
    const holders = board.flows.filter(
      (other) =>
        other.id !== flow.id &&
        other.holdsFiles &&
        planOf(other.id)?.targetCwd === planOf(flow.id)?.targetCwd &&
        filesOf(other).some((file) => mine.has(file)),
    );
    return holders.length > 0 ? `Chờ ${holders.map(({ id }) => id).join(", ")} vì cùng sửa file` : null;
  }
  if (flow.phase === "queued" && flow.blockedBy.length > 0) return `Chờ ${flow.blockedBy.join(", ")} sửa xong lỗi biên dịch`;
  return null;
}

/** Where a flow stands, in words. In a job that is over nothing is at work and nothing waits any more. */
export function flowStateText(flow: FlowState, run: Pick<AdeRun, "flows" | "tasksPlan" | "status">): string {
  if (isTerminalRunStatus(run.status)) return flow.phase === "passed" ? "Đạt" : "Đã dừng";
  return flowWaitsFor(flow, run) ?? FLOW_PHASE_LABELS[flow.phase];
}

/** Flows with a question for the person. */
export function askingFlows(run: Pick<AdeRun, "flows" | "status">): FlowState[] {
  return run.status === "executing" ? (run.flows?.flows.filter(({ phase }) => phase === "asking") ?? []) : [];
}

export const FINAL_STATUS_META: Record<FlowFinal["status"], { label: string; tone: FlowTone }> = {
  running: { label: "Đang chạy", tone: "accent" },
  passed: { label: "Đạt", tone: "success" },
  fixing: { label: "Đang sửa lỗi", tone: "warning" },
  failed: { label: "Cần bạn quyết định", tone: "danger" },
};

export const FINAL_STEP_META: Record<FlowFinal["steps"][number]["status"], { label: string; tone: FlowTone }> = {
  pending: { label: "Chưa chạy", tone: "neutral" },
  running: { label: "Đang chạy", tone: "accent" },
  passed: { label: "Đạt", tone: "success" },
  failed: { label: "Lỗi", tone: "danger" },
};

export function formatMinutes(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60 ? `${seconds} giây` : `${Math.floor(seconds / 60)} phút ${seconds % 60} giây`;
}
