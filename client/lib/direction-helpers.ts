import type { AdeRun } from "../../shared/contracts";
import type { Directive, FlowState, PersonQuestion } from "../../shared/flows";

type RunState = Pick<AdeRun, "status" | "flows">;

const DIRECTABLE: readonly AdeRun["status"][] = ["reading_docs", "debating", "executing", "awaiting_final_approval"];

/** Whether the person can tell the job something now. A failed job has to go on first, a waiting one is still edited as a ticket. */
export const canDirect = (run: Pick<AdeRun, "status">): boolean => DIRECTABLE.includes(run.status);

export const canContinue = (run: Pick<AdeRun, "status" | "worktreesArchivedAt">): boolean => run.status === "failed" && !run.worktreesArchivedAt;

/** What a direction will do, said before it is sent. */
export function directionHint(run: RunState, flow: FlowState | undefined): string {
  if (run.status === "awaiting_final_approval") return "Thành yêu cầu sửa kết quả";
  if (run.flows?.final?.status === "running") return "Áp dụng khi lượt test cuối xong";
  if (!flow) return run.flows ? "ADE tự tìm luồng phải làm lại" : "Áp dụng khi đã chia luồng";
  if (flow.phase === "asking") return `Dùng làm câu trả lời cho ${flow.id}`;
  if (flow.phase === "passed") return `${flow.id} đã đạt, sẽ mở lại`;
  return `${flow.id} làm lại khi bước hiện tại xong`;
}

/** What came of a direction; `open` while ADE has not dealt with it. */
export function directionState(run: RunState, { appliedAt, outcome, flowId }: Directive): { text: string; open: boolean } {
  if (appliedAt) return { text: outcome || "Đã áp dụng.", open: false };
  if (!canDirect(run)) return { text: "Chưa áp dụng.", open: false };
  if (run.flows?.final?.status === "running") return { text: "Chờ lượt test cuối xong…", open: true };
  if (!run.flows) return { text: "Chờ chia luồng xong…", open: true };
  return { text: flowId ? "Đang chuyển…" : "Đang rà các luồng…", open: true };
}

export interface Choice {
  answer: string;
  note: string;
  recommended: boolean;
}

/** The answers to choose from, the advised one first with the reason for it. */
export function choicesOf({ options, recommended, reason }: PersonQuestion): Choice[] {
  const choices = options.map(({ answer, effect }) => {
    const advised = answer === recommended;
    return { answer, note: (advised && reason) || effect, recommended: advised };
  });
  return choices.sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

/** "14:05" on the clock of the person. */
export function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");
}
