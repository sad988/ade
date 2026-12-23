import { z } from "zod";
import type { AdeRun } from "./contracts";

/**
 * Kanban board model for the Phase 2 ticket UI. A ticket IS an ADE run created
 * through `ade.jobs.submit` (`source: "ui"`); there is no separate ticket store.
 * Columns are derived purely from `RunStatus` — paused / circuit-breaker markers
 * are presentation concerns layered on top by the client.
 */

export const KanbanColumnSchema = z.enum([
  "todo",
  "reading_docs",
  "debating",
  "awaiting_approval",
  "executing",
  "done",
  "failed",
]);
export type KanbanColumn = z.infer<typeof KanbanColumnSchema>;

/** Display order and Vietnamese labels for the board columns. */
export const KANBAN_COLUMNS: readonly { id: KanbanColumn; label: string }[] = [
  { id: "todo", label: "TODO" },
  { id: "reading_docs", label: "Đọc tài liệu" },
  { id: "debating", label: "Trao đổi / Phân tích" },
  { id: "awaiting_approval", label: "Chờ duyệt" },
  { id: "executing", label: "Đang thực thi" },
  { id: "done", label: "Hoàn thành" },
  { id: "failed", label: "Lỗi / Hủy" },
];

const KANBAN_COLUMN_LABELS: Record<KanbanColumn, string> = Object.fromEntries(
  KANBAN_COLUMNS.map((c) => [c.id, c.label]),
) as Record<KanbanColumn, string>;

/** Vietnamese label of a kanban column (falls back to the id for unknown values). */
export function kanbanColumnLabel(column: KanbanColumn): string {
  return KANBAN_COLUMN_LABELS[column] ?? column;
}

/** Map a run status to its kanban column. */
export function deriveKanbanColumn(status: AdeRun["status"]): KanbanColumn {
  switch (status) {
    case "queued":
      return "todo";
    case "reading_docs":
      return "reading_docs";
    case "debating":
      return "debating";
    case "awaiting_plan_approval":
    case "awaiting_final_approval":
      return "awaiting_approval";
    case "executing":
      return "executing";
    case "completed":
      return "done";
    case "failed":
    case "canceled":
      return "failed";
  }
}

/**
 * Short card title for a ticket created from a free-text requirement: the first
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
 * Strict predicate for safe TODO-card editing: the run is still a fresh queued
 * ticket that nothing has touched yet. A `queued` run that already started once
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
