import type {
  AdeRunSummary,
  GatePolicy,
  GraphifyMemoryStatus,
  HindsightBankCheck,
  KanbanColumn,
  LoopPingResult,
  ProjectMemoryStatus,
  ProjectPrefs,
  QueueState,
} from "../../shared/contracts";
import {
  deriveKanbanColumn,
  isUnstartedQueuedRun,
  KANBAN_COLUMNS,
  RUN_PRIORITY_DEFAULT,
  type UnstartedQueuedRunProbe,
} from "../../shared/contracts";
import { projectBankSlugForPath } from "../../shared/project-config";
import type { BadgeTone } from "../components/StatusBadge";
import { GATE_POLICY_OPTIONS } from "./queue-helpers";

/**
 * Pure helpers for the Phase 2 Kanban board. A ticket IS an ADE run created via
 * `ade.jobs.submit` (`source: "ui"`); everything here derives presentation state
 * from `AdeRunSummary` + `QueueState` (+ `LoopPingResult` for the breaker
 * threshold) and the stored per-project prefs. No React Native imports so the
 * module stays testable under plain vitest.
 */

// ---------------------------------------------------------------------------
// Column grouping & sorting
// ---------------------------------------------------------------------------

export interface KanbanBoardColumn {
  id: KanbanColumn;
  label: string;
  runs: AdeRunSummary[];
}

function runPriority(run: Pick<AdeRunSummary, "priority">): number {
  return run.priority ?? RUN_PRIORITY_DEFAULT;
}

function todoSortKey(run: AdeRunSummary): string {
  return run.queuedAt ?? run.createdAt;
}

function workSortKey(run: AdeRunSummary): string {
  return run.startedAt ?? run.queuedAt ?? run.createdAt;
}

/**
 * Sort runs inside one kanban column.
 * - `todo`: scheduler waiting order first (when known), then priority desc,
 *   then queue time asc — the same order the scheduler would start them.
 * - working columns (`reading_docs`, `debating`, `executing`, `awaiting_approval`):
 *   oldest started first.
 * - `done` / `failed`: most recently updated first.
 */
export function sortKanbanRuns(
  column: KanbanColumn,
  runs: readonly AdeRunSummary[],
  waitingOrder?: ReadonlyMap<string, number>,
): AdeRunSummary[] {
  const sorted = [...runs];
  if (column === "todo") {
    sorted.sort((a, b) => {
      const ia = waitingOrder?.get(a.id);
      const ib = waitingOrder?.get(b.id);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      const pa = runPriority(a);
      const pb = runPriority(b);
      if (pa !== pb) return pb - pa;
      return todoSortKey(a).localeCompare(todoSortKey(b));
    });
  } else if (column === "done" || column === "failed") {
    sorted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } else {
    sorted.sort((a, b) => workSortKey(a).localeCompare(workSortKey(b)));
  }
  return sorted;
}

/** Group run summaries into every kanban column (empty columns included). */
export function groupRunsByKanbanColumn(
  runs: readonly AdeRunSummary[],
  options?: { waitingOrder?: readonly string[] },
): Record<KanbanColumn, AdeRunSummary[]> {
  const waitingIndex = options?.waitingOrder
    ? new Map(options.waitingOrder.map((id, i) => [id, i]))
    : undefined;
  const grouped = Object.fromEntries(KANBAN_COLUMNS.map((c) => [c.id, [] as AdeRunSummary[]])) as Record<
    KanbanColumn,
    AdeRunSummary[]
  >;
  for (const run of runs) {
    grouped[deriveKanbanColumn(run.status)].push(run);
  }
  for (const column of KANBAN_COLUMNS) {
    grouped[column.id] = sortKanbanRuns(column.id, grouped[column.id], waitingIndex);
  }
  return grouped;
}

export interface KanbanBoardOptions {
  /** Show the `Lỗi / Hủy` column (default true). */
  includeFailed?: boolean;
  /** Restrict the board to runs of one Paseo project display name. */
  projectName?: string | null;
  /** Scheduler waiting order (`queue.waitingRunIds`) for TODO sorting. */
  waitingOrder?: readonly string[];
}

/** Columns ready to render, in board order, honoring the failed-column toggle and project filter. */
export function kanbanBoardColumns(
  runs: readonly AdeRunSummary[],
  options?: KanbanBoardOptions,
): KanbanBoardColumn[] {
  const filtered = options?.projectName
    ? runs.filter((r) => runMatchesProject(r, options.projectName))
    : [...runs];
  const grouped = groupRunsByKanbanColumn(filtered, { waitingOrder: options?.waitingOrder });
  return KANBAN_COLUMNS.filter((c) => c.id !== "failed" || options?.includeFailed !== false).map((c) => ({
    id: c.id,
    label: c.label,
    runs: grouped[c.id],
  }));
}

// ---------------------------------------------------------------------------
// Project filter (summaries only carry `targetNames` like "Project/Workspace")
// ---------------------------------------------------------------------------

/** The project display name a run's targets belong to (prefix before the first "/"), or "". */
export function runProjectLabel(run: Pick<AdeRunSummary, "targetNames">): string {
  const first = run.targetNames[0] ?? "";
  const idx = first.indexOf("/");
  return idx > 0 ? first.slice(0, idx) : "";
}

/** True when any of the run's target names belongs to `projectName` (or no filter is set). */
export function runMatchesProject(
  run: Pick<AdeRunSummary, "targetNames">,
  projectName: string | null | undefined,
): boolean {
  if (!projectName) return true;
  const name = projectName.trim();
  if (!name) return true;
  return run.targetNames.some((n) => n === name || n.startsWith(`${name}/`)) || runProjectLabel(run) === name;
}

// ---------------------------------------------------------------------------
// Priority badges
// ---------------------------------------------------------------------------

export type PriorityTier = "critical" | "high" | "normal" | "low" | "minimal";

const PRIORITY_TIER_LABELS: Record<PriorityTier, string> = {
  critical: "Khẩn cấp",
  high: "Cao",
  normal: "Bình thường",
  low: "Thấp",
  minimal: "Rất thấp",
};

/** Vietnamese tier for a queue priority (0–9, higher runs sooner). */
export function priorityTier(priority: number): PriorityTier {
  if (priority >= 9) return "critical";
  if (priority >= 7) return "high";
  if (priority >= 4) return "normal";
  if (priority >= 2) return "low";
  return "minimal";
}

export function priorityTierLabel(priority: number): string {
  return PRIORITY_TIER_LABELS[priorityTier(priority)];
}

/** Short badge text for a card, e.g. "P7 · Cao". */
export function priorityBadgeLabel(priority: number | undefined): string {
  const p = priority ?? RUN_PRIORITY_DEFAULT;
  return `P${p} · ${priorityTierLabel(p)}`;
}

/** Tone hint for the priority badge (higher priority reads warmer). */
export function priorityBadgeTone(priority: number | undefined): BadgeTone {
  const tier = priorityTier(priority ?? RUN_PRIORITY_DEFAULT);
  if (tier === "critical") return "danger";
  if (tier === "high") return "warning";
  if (tier === "normal") return "accent";
  return "neutral";
}

/** Options for the ticket modal's Ưu tiên picker. */
export const PRIORITY_OPTIONS: { value: number; label: string }[] = Array.from(
  { length: 10 },
  (_, value) => ({ value, label: `${value} — ${priorityTierLabel(value)}` }),
);

// ---------------------------------------------------------------------------
// 24/7 loop status & paused / circuit-breaker markers
// ---------------------------------------------------------------------------

export type KanbanLoopState = "active" | "paused" | "breaker" | "waiting";

export const KANBAN_LOOP_STATE_META: Record<KanbanLoopState, { label: string; tone: BadgeTone }> = {
  active: { label: "Đang hoạt động 24/7", tone: "success" },
  paused: { label: "Tạm dừng", tone: "warning" },
  breaker: { label: "Ngắt mạch lỗi", tone: "danger" },
  waiting: { label: "Chờ kích hoạt đầu tiên", tone: "neutral" },
};

/** True when the pause came from the failure circuit breaker, not a manual pause. */
export function isCircuitBreakerPause(queue: QueueState, ping?: LoopPingResult | null): boolean {
  if (!queue.paused) return false;
  // The engine writes an English auto-pause reason; user pauses say "Paused by user." or custom text.
  if (queue.pausedReason && /failed in a row|paused automatically/i.test(queue.pausedReason)) return true;
  if (
    ping &&
    ping.pauseQueueAfterFailures > 0 &&
    ping.failureStreak >= ping.pauseQueueAfterFailures
  ) {
    return true;
  }
  return false;
}

/**
 * Overall 24/7 loop state for the board header:
 * `waiting` until the engine bootstraps, `breaker`/`paused` while the queue is
 * stopped, `active` otherwise.
 */
export function loopState(queue: QueueState | null, ping?: LoopPingResult | null): KanbanLoopState {
  if (!queue || !queue.engineReady) return "waiting";
  if (queue.paused) return isCircuitBreakerPause(queue, ping) ? "breaker" : "paused";
  return "active";
}

/**
 * Badges shown on the TODO column header and its cards while the queue is
 * stopped. A tripped circuit breaker shows "Ngắt mạch lỗi"; a manual pause shows
 * "Tạm dừng".
 */
export function todoQueueBadges(
  queue: QueueState | null,
  ping?: LoopPingResult | null,
): { label: string; tone: BadgeTone }[] {
  const state = loopState(queue, ping);
  if (state === "breaker") return [{ label: "Ngắt mạch lỗi", tone: "danger" }];
  if (state === "paused") return [{ label: "Tạm dừng", tone: "warning" }];
  return [];
}

// ---------------------------------------------------------------------------
// Safe TODO editing
// ---------------------------------------------------------------------------

/**
 * Whether a TODO card may be edited: the run must be a fresh, unstarted queued
 * ticket (`isUnstartedQueuedRun`) and must not hold a scheduler slot.
 */
export function canEditTodo(
  run: UnstartedQueuedRunProbe | null | undefined,
  isSchedulerActive: boolean,
): boolean {
  return run != null && isUnstartedQueuedRun(run, isSchedulerActive);
}

/**
 * Convenience wrapper for board cards: resolves scheduler activity from the
 * queue state (`activeRunIds`) when available.
 */
export function canEditTodoRun(
  run: (UnstartedQueuedRunProbe & { id?: string }) | null | undefined,
  queue: QueueState | null,
): boolean {
  if (!run) return false;
  const isActive = Boolean(run.id && queue?.activeRunIds.includes(run.id));
  return canEditTodo(run, isActive);
}

// ---------------------------------------------------------------------------
// Drag-and-drop reorder (TODO column only)
// ---------------------------------------------------------------------------

/**
 * Where a TODO card may be dropped. Only intra-TODO reordering is supported:
 * a queued ticket can move before/after another fresh queued ticket, which the
 * server maps to `ade.queue.reorder` (priority aligns to the target tier).
 * Every other column pairing is rejected — runs change columns by executing,
 * not by dragging.
 */
export type KanbanDropPlan =
  | { kind: "reorder"; targetRunId: string; position: "before" | "after" }
  | { kind: "reject"; reason: string };

/**
 * Resolve a drop of `dragRunId` onto the TODO column at `hoverRunId`/`hoverPosition`.
 * `orderedTodoIds` is the TODO column's current visual order (waiting order first).
 * Returns null when the drop is a no-op (same slot) so the caller can skip the RPC.
 */
export function todoDropPlan(
  orderedTodoIds: readonly string[],
  dragRunId: string,
  hoverRunId: string | null,
  position: "before" | "after" | null,
): KanbanDropPlan | null {
  const ids = orderedTodoIds.filter((id) => id !== dragRunId);
  if (!hoverRunId || !position) {
    // Dropped on the column body (not a card): append at the end — only meaningful
    // with 2+ tickets; with a single other ticket it is still a valid reorder.
    if (ids.length === 0) return null;
    const last = ids[ids.length - 1]!;
    return { kind: "reorder", targetRunId: last, position: "after" };
  }
  if (hoverRunId === dragRunId) return null;
  if (!ids.includes(hoverRunId)) {
    return { kind: "reject", reason: "Thẻ đích không còn trong cột TODO" };
  }
  // Dropping exactly where it already sits is a no-op: before the next card or
  // after the previous card yields the same order.
  const dragIdx = orderedTodoIds.indexOf(dragRunId);
  const hoverIdx = orderedTodoIds.indexOf(hoverRunId);
  if (position === "before" && hoverIdx === dragIdx + 1) return null;
  if (position === "after" && hoverIdx === dragIdx - 1) return null;
  return { kind: "reorder", targetRunId: hoverRunId, position };
}

/**
 * Convert an insertion slot among `others` (the TODO ids minus the dragged run)
 * into the (hoverRunId, position) pair `kanbanDropAction` expects: before the
 * card at the slot, or after the last card when appending. Empty `others`
 * yields a null target (nothing to reorder against).
 */
export function dropTargetForInsertIndex(
  others: readonly string[],
  insertIndex: number,
): { hoverRunId: string | null; position: "before" | "after" | null } {
  const i = Math.max(0, Math.min(others.length, insertIndex));
  if (i < others.length) {
    return { hoverRunId: others[i]!, position: "before" };
  }
  if (others.length > 0) {
    return { hoverRunId: others[others.length - 1]!, position: "after" };
  }
  return { hoverRunId: null, position: null };
}

/**
 * Decide what a drag released over `columnId` should do. Cards are only draggable
 * from TODO; releasing anywhere else is rejected with a human-readable reason.
 */
export function kanbanDropAction(input: {
  dragRunId: string;
  fromColumn: KanbanColumn;
  toColumn: KanbanColumn;
  orderedTodoIds: readonly string[];
  hoverRunId?: string | null;
  position?: "before" | "after" | null;
}): KanbanDropPlan | null {
  const { dragRunId, fromColumn, toColumn, orderedTodoIds, hoverRunId, position } = input;
  if (fromColumn !== "todo") {
    return { kind: "reject", reason: "Chỉ ticket trong cột TODO mới kéo thả được" };
  }
  if (toColumn !== "todo") {
    return {
      kind: "reject",
      reason: "Ticket chỉ đổi cột khi chạy — trong TODO bạn có thể sắp xếp lại thứ tự",
    };
  }
  return todoDropPlan(orderedTodoIds, dragRunId, hoverRunId ?? null, position ?? null);
}

// ---------------------------------------------------------------------------
// Project config summaries (Create Ticket modal + config panel)
// ---------------------------------------------------------------------------

function gatePolicyLabel(policy: GatePolicy | undefined): string | null {
  if (!policy) return null;
  return GATE_POLICY_OPTIONS.find((o) => o.value === policy)?.label ?? policy;
}

function describeConcurrency(exec: ProjectPrefs["execution"]): string | null {
  if (!exec) return null;
  const parts: string[] = [];
  if (exec.speedMode) parts.push(exec.speedMode === "fast" ? "chạy nhanh" : "chạy chuẩn");
  if (exec.maxReviewCycles !== undefined) parts.push(`${exec.maxReviewCycles} vòng duyệt`);
  if (exec.scalingMode === "auto") {
    parts.push(`song song tự động${exec.maxAutoConcurrency !== undefined ? ` ≤${exec.maxAutoConcurrency}` : ""}`);
  } else if (exec.scalingMode === "fixed") {
    parts.push(`song song cố định${exec.maxConcurrentTasks !== undefined ? ` ≤${exec.maxConcurrentTasks}` : ""}`);
  } else if (exec.maxConcurrentTasks !== undefined) {
    parts.push(`≤${exec.maxConcurrentTasks} tác vụ song song`);
  }
  if (exec.autoCreateWorktree !== undefined) {
    parts.push(exec.autoCreateWorktree ? "tạo worktree" : "không worktree");
  }
  if (exec.deliveryMode) parts.push(exec.deliveryMode === "commit" ? "commit cục bộ" : "để nhánh chưa commit");
  if (exec.agentPermissionMode && exec.agentPermissionMode !== "provider_default") {
    parts.push(`quyền ${exec.agentPermissionMode}`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

/**
 * One Vietnamese summary line per configured group of a project's saved prefs,
 * for the "cấu hình kế thừa" preview in the Create Ticket modal. Groups with no
 * saved values produce no line; an empty/absent prefs record returns [].
 */
export function summarizeProjectPrefs(pref: ProjectPrefs | null | undefined): string[] {
  if (!pref) return [];
  const lines: string[] = [];

  const docCount = pref.knowledgePaths.length + pref.referenceUrls.length;
  if (docCount > 0) {
    lines.push(
      `Tài liệu: ${pref.knowledgePaths.length} đường dẫn, ${pref.referenceUrls.length} URL`,
    );
  }

  const debateBits: string[] = [];
  if (pref.debate?.maxDebateRounds !== undefined) {
    debateBits.push(`tối đa ${pref.debate.maxDebateRounds} vòng tranh luận`);
  }
  if (pref.debate?.specMode === "off") debateBits.push("không tạo đặc tả");
  else if (pref.debate?.specMode === "embedded") debateBits.push("có đặc tả");
  if (pref.execution?.planFlow === "staged") debateBits.push("kế hoạch theo chặng");
  else if (pref.execution?.planFlow === "classic") debateBits.push("kế hoạch một khối");
  if (debateBits.length > 0) lines.push(`Tranh luận: ${debateBits.join(", ")}`);

  const exec = describeConcurrency(pref.execution);
  const gate = gatePolicyLabel(pref.execution?.gatePolicy);
  if (exec || gate) {
    lines.push(`Thực thi & cổng: ${[gate ? `chính sách ${gate}` : null, exec].filter(Boolean).join("; ")}`);
  }

  const ds = pref.docScan;
  if (ds && (ds.docMaxFiles !== undefined || ds.docMaxCharsPerFile !== undefined || ds.docTotalMaxChars !== undefined)) {
    const bits: string[] = [];
    if (ds.docMaxFiles !== undefined) bits.push(`≤${ds.docMaxFiles} file`);
    if (ds.docMaxCharsPerFile !== undefined) bits.push(`≤${ds.docMaxCharsPerFile} ký tự/file`);
    if (ds.docTotalMaxChars !== undefined) bits.push(`tổng ≤${ds.docTotalMaxChars} ký tự`);
    lines.push(`Quét tài liệu: ${bits.join(", ")}`);
  }

  const mem = pref.memory;
  if (mem) {
    const bits: string[] = [];
    if (mem.enabled === false) bits.push("tắt");
    else {
      bits.push("bật");
      if (mem.hindsightEnabled === false) bits.push("Hindsight tắt");
      else {
        if (mem.hindsightBankUrl) {
          bits.push("Hindsight ngân hàng riêng");
        } else if (mem.hindsightBankMode === "shared") {
          bits.push("Hindsight ngân hàng chung (gắn thẻ project)");
        } else if (mem.hindsightBankMode === "per_project") {
          const slug = projectBankSlugForPath(pref.rootPath);
          bits.push(
            slug
              ? `Hindsight ngân hàng theo dự án (${slug})`
              : "Hindsight ngân hàng theo dự án",
          );
        } else {
          // No project-level mode: the run inherits the global setting.
          bits.push("Hindsight ngân hàng theo cài đặt chung");
        }
        if (mem.hindsightAllowBankInit === true) bits.push("cho phép khởi tạo ngân hàng trống");
      }
      if (mem.graphifyEnabled === false) bits.push("Graphify tắt");
      else bits.push("Graphify bật");
      if (mem.scope && mem.scope !== "all_roles") bits.push(`phạm vi ${mem.scope}`);
    }
    lines.push(`Bộ nhớ: ${bits.join(", ")}`);
  }

  const modelCount = pref.models
    ? Object.values(pref.models).filter((v) => v !== undefined && v !== "auto").length
    : 0;
  if (modelCount > 0) lines.push(`Mô hình riêng: ${modelCount}/5 vai trò`);

  return lines;
}

// ---------------------------------------------------------------------------
// Memory status presentation (ProjectConfigPanel)
// ---------------------------------------------------------------------------

export const GRAPHIFY_STATUS_META: Record<
  GraphifyMemoryStatus,
  { label: string; tone: BadgeTone }
> = {
  ready: { label: "Sẵn sàng", tone: "success" },
  missing: { label: "Chưa có", tone: "neutral" },
  unavailable: { label: "Không khả dụng", tone: "warning" },
};

export function graphifyStatusMeta(
  status: GraphifyMemoryStatus | undefined,
): { label: string; tone: BadgeTone } {
  return status ? GRAPHIFY_STATUS_META[status] : { label: "Chưa kiểm tra", tone: "neutral" };
}

export const HINDSIGHT_BANK_CHECK_META: Record<HindsightBankCheck, { label: string; tone: BadgeTone }> = {
  okWithMission: { label: "Ngân hàng sẵn sàng", tone: "success" },
  okEmpty: { label: "Ngân hàng trống", tone: "warning" },
  error: { label: "Lỗi kết nối", tone: "danger" },
  unknownShape: { label: "Phản hồi không nhận diện", tone: "warning" },
};

export function hindsightBankCheckMeta(
  check: HindsightBankCheck | undefined,
): { label: string; tone: BadgeTone } | null {
  return check ? HINDSIGHT_BANK_CHECK_META[check] : null;
}

/** One-line summary of the last recorded memory probe for the panel header. */
export function summarizeMemoryStatus(status: ProjectMemoryStatus | null | undefined): string | null {
  if (!status) return null;
  const bits: string[] = [];
  if (status.hindsight?.bankCheck) {
    bits.push(`Hindsight: ${HINDSIGHT_BANK_CHECK_META[status.hindsight.bankCheck].label.toLowerCase()}`);
  } else if (status.hindsight?.note) {
    bits.push(`Hindsight: ${status.hindsight.note}`);
  }
  if (status.graphify?.status) {
    bits.push(`Graphify: ${graphifyStatusMeta(status.graphify.status).label.toLowerCase()}`);
  }
  return bits.length > 0 ? bits.join(" · ") : null;
}
