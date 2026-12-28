import type { AdeRun, ModelStatRow, PairStatRow } from "../../shared/contracts";
import {
  FLOW_DIFFICULTY_LABELS,
  FLOW_PHASE_LABELS,
  type FlowFinal,
  type FlowModelRole,
  type FlowPhase,
  type FlowState,
  MIN_MODEL_FLOWS,
} from "../../shared/flows";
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

const MODEL_ROLE_LABELS: Record<FlowModelRole, string> = {
  proposer: "Đề xuất",
  critic: "Phản biện",
  executor: "Viết code",
  reviewer: "Đánh giá",
  prover: "Chứng minh",
};

const PAIR_LABELS: Record<PairStatRow["pair"], string> = {
  "same-provider": "Cùng nhà cung cấp",
  "different-provider": "Khác nhà cung cấp",
};

const roundOne = (value: number) => String(Math.round(value * 10) / 10);

/** The flow count; a group below MIN_MODEL_FLOWS says it is not enough data yet. */
function flowCountText(flows: number): string {
  return `${flows} luồng${flows < MIN_MODEL_FLOWS ? " · chưa đủ dữ liệu" : ""}`;
}

/** The average score; a missing one says so instead of a zero. */
function scoreText(score: number | null): string {
  return score === null ? "chưa có điểm" : `điểm ${roundOne(score)}`;
}

function averagesText(returns: number, weakTests: number): string {
  return `trung bình ${roundOne(returns)} lần trả về · ${roundOne(weakTests)} test yếu`;
}

/** One line of the model statistics; a missing number says so instead of a zero. */
export function modelStatText(row: ModelStatRow): string {
  const lines = (value: number | null) => (value === null ? "chưa đo được dòng" : String(Math.round(value)));
  const parts = [
    flowCountText(row.flows),
    scoreText(row.score),
    averagesText(row.returns, row.weakTests),
    ...(row.role === "critic" ? [`${row.falseClaims} lần nói sai là không có`] : []),
    `${roundOne(row.flags)} cờ`,
    `dòng code ${lines(row.codeLines)}`,
    `dòng test ${lines(row.testLines)}`,
  ];
  return `${MODEL_ROLE_LABELS[row.role]} · ${row.model} · ${FLOW_DIFFICULTY_LABELS[row.difficulty]}: ${parts.join(" · ")}`;
}

/** One line per provider pair and difficulty, in the order the statistics came. Read only: nothing is ranked. */
export function pairStatLines(pairs: readonly PairStatRow[]): string[] {
  if (pairs.length === 0) return ["Chưa có luồng nào đủ thông tin model của cả hai vai."];
  return pairs.map(
    (row) =>
      `${FLOW_DIFFICULTY_LABELS[row.difficulty]} · ${PAIR_LABELS[row.pair]}: ${flowCountText(row.flows)} · ${scoreText(row.score)} · ${averagesText(row.returns, row.weakTests)}`,
  );
}

export function formatMinutes(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  return seconds < 60 ? `${seconds} giây` : `${Math.floor(seconds / 60)} phút ${seconds % 60} giây`;
}

/** The wrong cases the Critic named and the objections it lowered to remarks; empty lists are left out. */
export function flowFindings(flow: FlowState): { title: string; items: string[] }[] {
  const tests = flow.contract?.tests ?? [];
  const declined = flow.contract?.declinedCases ?? [];
  const cases = flow.cases.map(({ id, input, wrong, right }) => {
    const code = id.toLowerCase();
    const named = tests.filter(({ covers }) => covers.some((item) => item.toLowerCase() === code)).map(({ selector }) => selector);
    const refused = declined.find((item) => item.id.toLowerCase() === code);
    const guard = named.length > 0 ? `test: ${named.join(", ")}` : refused ? `không nhận: ${refused.reason}` : "chưa có test";
    return `${id}: ${input} → sai: ${wrong}; đúng: ${right} (${guard})`;
  });
  return [
    ...(cases.length > 0 ? [{ title: "Ca lỗi Critic nêu", items: cases }] : []),
    ...(flow.softened.length > 0
      ? [{ title: `Phản biện thiếu ca, đã hạ thành góp ý (${flow.softened.length})`, items: flow.softened }]
      : []),
  ];
}
