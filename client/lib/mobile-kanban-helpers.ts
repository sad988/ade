import type {
  AdeRunSummary,
  CommitType,
  GatePolicy,
  KanbanColumn,
  LoopPingResult,
  QueueState,
} from "../../shared/contracts";
import { RUN_PRIORITY_DEFAULT } from "../../shared/contracts";
import { deriveTicketTitle } from "../../shared/kanban";
import {
  KANBAN_LOOP_STATE_META,
  loopState,
  runProjectLabel,
  todoDropPlan,
  type KanbanDropPlan,
  type KanbanLoopState,
} from "./kanban-helpers";
import { GATE_POLICY_OPTIONS, relativeTime } from "./queue-helpers";

/**
 * Pure helpers for the compact (phone-width) Kanban board and the "Việc mới"
 * sheet. Same rule as kanban-helpers/mobile-helpers: no React Native imports so
 * everything stays testable under plain vitest. The visual source is the
 * approved prototype `.artifacts/prototypes/ade-mobile-v1.html`.
 */

// ---------------------------------------------------------------------------
// 24/7 loop status row
// ---------------------------------------------------------------------------

export type MobileLoopTone = "success" | "warning" | "danger" | "muted";

export interface MobileLoopStatus {
  state: KanbanLoopState;
  label: string;
  /** Maps to theme.colors.statusSuccess / statusWarning / statusDanger / foregroundMuted. */
  tone: MobileLoopTone;
}

/**
 * Compact labels for the status row. Unlike the desktop `KANBAN_LOOP_STATE_META`
 * (which says "Đang hoạt động 24/7" / "Tạm dừng"), the prototype copy is
 * "Đang chạy 24/7" / "Đã tạm dừng" — and "Đang chạy" must appear ONLY while the
 * loop is actually active.
 */
export function mobileLoopStatus(
  queue: QueueState | null,
  ping?: LoopPingResult | null,
): MobileLoopStatus {
  const state = loopState(queue, ping);
  switch (state) {
    case "active":
      return { state, label: "Đang chạy 24/7", tone: "success" };
    case "paused":
      return { state, label: "Đã tạm dừng", tone: "warning" };
    case "breaker":
      return { state, label: KANBAN_LOOP_STATE_META.breaker.label, tone: "danger" };
    case "waiting":
      return { state, label: KANBAN_LOOP_STATE_META.waiting.label, tone: "muted" };
  }
}

/** "x/y chạy, z chờ" for the status row; "Đang tải…" while the queue is unknown. */
export function loopCountsText(queue: QueueState | null): string {
  if (!queue) return "Đang tải…";
  return `${queue.activeRunIds.length}/${queue.maxActiveRuns} chạy, ${queue.waitingRunIds.length} chờ`;
}

// ---------------------------------------------------------------------------
// Pending-approval strip
// ---------------------------------------------------------------------------

export interface PendingApprovalStrip {
  count: number;
  /** True when every pending gate is a plan gate — only then may the copy say "kế hoạch". */
  planOnly: boolean;
  /** The runs waiting at a gate, in board order (first is used as the subtitle). */
  runs: AdeRunSummary[];
}

const GATE_STATUSES = new Set<AdeRunSummary["status"]>([
  "awaiting_plan_approval",
  "awaiting_final_approval",
]);

/**
 * Runs paused at an approval gate (same rule as `queueSections().gates`). The
 * strip wording distinguishes plan gates from final reviews via the run status,
 * which `hasPendingGate` alone cannot tell apart.
 */
export function pendingApprovalStrip(runs: readonly AdeRunSummary[]): PendingApprovalStrip {
  const pending = runs.filter((r) => r.hasPendingGate && GATE_STATUSES.has(r.status));
  return {
    count: pending.length,
    planOnly: pending.every((r) => r.status === "awaiting_plan_approval"),
    runs: pending,
  };
}

// ---------------------------------------------------------------------------
// Column tabs + horizontal pager math
// ---------------------------------------------------------------------------

/**
 * Page index for a horizontal scroll offset. Always clamped into
 * `[0, n-1]`; `w <= 0` or `n <= 0` yields 0 so a tab press and a swipe can never
 * disagree about which column is shown.
 */
export function columnIndexForOffset(x: number, w: number, n: number): number {
  if (n <= 0 || w <= 0) return 0;
  const idx = Math.floor(x / w);
  return Math.min(n - 1, Math.max(0, idx));
}

/**
 * The column id the board should show: `current` while it is still visible,
 * else `preferred` (TODO) when visible, else the first visible column. Returns
 * null only when there are no columns at all.
 */
export function resolveActiveColumn<K extends string>(
  ids: readonly K[],
  current: K | null | undefined,
  preferred: K,
): K | null {
  if (ids.length === 0) return null;
  if (current && ids.includes(current)) return current;
  if (ids.includes(preferred)) return preferred;
  return ids[0]!;
}

/**
 * Scroll offset that centers a tab inside the strip, clamped to
 * `[0, max(0, contentW - stripW)]`. A strip narrower than its content never
 * scrolls past the end.
 */
export function tabScrollTarget(
  tabX: number,
  tabW: number,
  stripW: number,
  contentW: number,
): number {
  const max = Math.max(0, contentW - stripW);
  if (max <= 0) return 0;
  const centered = tabX + tabW / 2 - stripW / 2;
  return Math.min(max, Math.max(0, centered));
}

// ---------------------------------------------------------------------------
// Compact priority label + presets (prototype: >=7 Cao, >=4 Thường, else Thấp)
// ---------------------------------------------------------------------------

export function compactPriorityLabel(priority: number | undefined): string {
  const p = priority ?? RUN_PRIORITY_DEFAULT;
  const tier = p >= 7 ? "Cao" : p >= 4 ? "Thường" : "Thấp";
  return `P${p} ${tier}`;
}

export interface PriorityPreset {
  key: "low" | "medium" | "high";
  label: string;
  priority: number;
}

/** The three-value Ưu tiên control: Thấp=2, Thường=5, Cao=8 (prototype `.seg`). */
export const PRIORITY_PRESETS: readonly PriorityPreset[] = [
  { key: "low", label: "Thấp", priority: 2 },
  { key: "medium", label: "Thường", priority: 5 },
  { key: "high", label: "Cao", priority: 8 },
];

/** Segment key for a priority, or null when it is not one of the presets. */
export function prioritySegmentValue(priority: number | undefined): PriorityPreset["key"] | null {
  const p = priority ?? RUN_PRIORITY_DEFAULT;
  return PRIORITY_PRESETS.find((o) => o.priority === p)?.key ?? null;
}

/**
 * Effective priority for create/edit. A priority outside the presets — the
 * run's own value or one applied by a template — survives untouched; once the
 * user picks a preset (`touched` + `choice`) the choice wins.
 */
export function resolvePriority(
  initial: number,
  touched: boolean,
  choice: number | null,
): number {
  return touched && choice !== null ? choice : initial;
}

// ---------------------------------------------------------------------------
// Compact card metadata — only fields the client actually has
// ---------------------------------------------------------------------------

export interface MobileCardMeta {
  title: string;
  goal: string;
  /** Task progress, only for executing runs that have tasks. */
  progress: { done: number; total: number } | null;
  project: string;
  /** "P7 Cao" — TODO cards only, null elsewhere. */
  priorityLabel: string | null;
  waitingPosition: number | null;
  /** "∀ 4/6" when formal totals exist. */
  formalLabel: string | null;
  time: string;
  /** "Chờ <title> xong" / "Chờ N việc khác xong" — TODO cards only. */
  waitingOn: string | null;
}

export function mobileCardMeta(
  run: AdeRunSummary,
  input: {
    column: KanbanColumn;
    waitingPosition?: number;
    /** Pending dependency run ids (queue.waitingOnDependencyRunIds, fallback intake). */
    waitingIds?: readonly string[];
    titleOf?: (runId: string) => string | undefined;
    nowMs?: number;
  },
): MobileCardMeta {
  const isTodo = input.column === "todo";
  const waitingIds = isTodo ? (input.waitingIds ?? []) : [];
  let waitingOn: string | null = null;
  if (waitingIds.length > 0) {
    const titles = waitingIds.map((id) => input.titleOf?.(id));
    waitingOn = titles.every((t): t is string => typeof t === "string" && t.length > 0)
      ? `Chờ ${titles.join(", ")} xong`
      : `Chờ ${waitingIds.length} việc khác xong`;
  }
  return {
    title: run.title,
    goal: run.goal,
    progress:
      run.status === "executing" && run.taskCount > 0
        ? { done: run.completedTaskCount, total: run.taskCount }
        : null,
    project: runProjectLabel(run),
    priorityLabel: isTodo ? compactPriorityLabel(run.priority) : null,
    waitingPosition: input.waitingPosition ?? null,
    formalLabel:
      run.formalTotal !== undefined && run.formalTotal > 0
        ? `∀ ${run.formalProved ?? 0}/${run.formalTotal}`
        : null,
    time: relativeTime(run.updatedAt, input.nowMs),
    waitingOn,
  };
}

export function emptyColumnText(label: string): string {
  return `Không có việc nào ở cột ${label}.`;
}

// ---------------------------------------------------------------------------
// TODO reorder plans (all go through todoDropPlan → ade.queue.reorder)
// ---------------------------------------------------------------------------

/** Move one slot up (-1) or down (+1); null at the boundaries or when absent. */
export function moveTodoPlan(
  orderedIds: readonly string[],
  runId: string,
  dir: -1 | 1,
): KanbanDropPlan | null {
  const idx = orderedIds.indexOf(runId);
  const nidx = idx + dir;
  if (idx < 0 || nidx < 0 || nidx >= orderedIds.length) return null;
  const neighbor = orderedIds[nidx]!;
  return todoDropPlan(orderedIds, runId, neighbor, dir < 0 ? "before" : "after");
}

/** Move to the top of the TODO order; null when already first or absent. */
export function moveToTopPlan(
  orderedIds: readonly string[],
  runId: string,
): KanbanDropPlan | null {
  const idx = orderedIds.indexOf(runId);
  if (idx < 0 || idx === 0) return null;
  return reorderPlanForIndex(orderedIds, runId, 0);
}

/**
 * Plan that lands `runId` at `targetIndex` of the final TODO order. Returns
 * null for a no-op (same slot, unknown run, single-item list). The returned
 * plan, applied through `todoDropPlan`, removes the run and re-inserts it so it
 * sits exactly at `targetIndex`.
 */
export function reorderPlanForIndex(
  orderedIds: readonly string[],
  runId: string,
  targetIndex: number,
): KanbanDropPlan | null {
  const from = orderedIds.indexOf(runId);
  if (from < 0) return null;
  const n = orderedIds.length;
  if (n <= 1) return null;
  const t = Math.max(0, Math.min(n - 1, Math.round(targetIndex)));
  if (t === from) return null;
  const others = orderedIds.filter((id) => id !== runId);
  // `t` items precede the run in the final order, and every one of them is an
  // "other" — so the insertion slot inside `others` is exactly `t`.
  const slot = Math.max(0, Math.min(others.length, t));
  let hoverRunId: string | null = null;
  let position: "before" | "after" | null = null;
  if (slot < others.length) {
    hoverRunId = others[slot]!;
    position = "before";
  } else if (others.length > 0) {
    hoverRunId = others[others.length - 1]!;
    position = "after";
  }
  return todoDropPlan(orderedIds, runId, hoverRunId, position);
}

/**
 * Target row index for a sort-mode drag: the grabbed row's index plus the
 * finger travel measured in row pitches, clamped to the list.
 */
export function sortInsertIndex(
  dy: number,
  fromIndex: number,
  count: number,
  rowPitch: number,
): number {
  if (count <= 0) return 0;
  const moved = fromIndex + Math.round(dy / rowPitch);
  return Math.min(count - 1, Math.max(0, moved));
}

// ---------------------------------------------------------------------------
// "Việc mới" sheet form state, validation and payloads
// ---------------------------------------------------------------------------

export interface MobileJobFormState {
  goal: string;
  projectId: string | null;
  /** Concrete priority currently applied (run value, preset, or template value). */
  priority: number;
  /** True once the user picked a preset in this session. */
  priorityTouched: boolean;
  /** Last preset priority chosen (2|5|8), or null while a custom value is active. */
  priorityChoice: number | null;
  /** null = "Theo dự án" — the field is then omitted from the payload. */
  gatePolicy: GatePolicy | null;
  templateId: string | null;
  commitType: CommitType | null;
  /** Selected predecessor run ids for `dependsOn`. */
  dependsOn: string[];
}

export function canSubmitJobForm(form: Pick<MobileJobFormState, "goal" | "projectId">): boolean {
  return form.goal.trim().length > 0 && form.projectId !== null;
}

export interface MobileSubmitJobPayload {
  goal: string;
  title: string;
  projectId: string;
  priority: number;
  knowledgePaths: string[];
  referenceUrls: string[];
  source: "ui";
  gatePolicy?: GatePolicy;
  template?: string;
  commitType?: CommitType;
  dependsOn?: string[];
}

/**
 * Create payload — same shape as QueueView "Thêm nhanh": `gatePolicy`,
 * `template`, `commitType` and `dependsOn` appear ONLY when explicitly set, so
 * an unset gate policy keeps the project/global default instead of forcing one.
 */
export function buildSubmitJobInput(form: MobileJobFormState): MobileSubmitJobPayload {
  const goal = form.goal.trim();
  const payload: MobileSubmitJobPayload = {
    goal,
    title: deriveTicketTitle(goal),
    projectId: form.projectId!,
    priority: resolvePriority(form.priority, form.priorityTouched, form.priorityChoice),
    knowledgePaths: [],
    referenceUrls: [],
    source: "ui",
  };
  if (form.gatePolicy) payload.gatePolicy = form.gatePolicy;
  if (form.templateId) payload.template = form.templateId;
  if (form.commitType) payload.commitType = form.commitType;
  if (form.dependsOn.length > 0) payload.dependsOn = [...form.dependsOn];
  return payload;
}

export interface MobileUpdateRunPayload {
  runId: string;
  goal: string;
  title: string;
  priority: number;
}

/** Edit payload — goal, title and priority; an untouched custom priority survives. */
export function buildUpdateRunInput(
  run: Pick<AdeRunSummary, "id" | "title" | "priority">,
  form: MobileJobFormState,
): MobileUpdateRunPayload {
  const goal = form.goal.trim();
  return {
    runId: run.id,
    goal,
    title: deriveTicketTitle(goal) || run.title,
    priority: resolvePriority(
      run.priority ?? RUN_PRIORITY_DEFAULT,
      form.priorityTouched,
      form.priorityChoice,
    ),
  };
}

/** Runs that may precede this job: never itself, never failed/canceled/completed. */
const DEP_INACTIVE = new Set<AdeRunSummary["status"]>(["failed", "canceled", "completed"]);
const DEP_WORKING = new Set<AdeRunSummary["status"]>(["reading_docs", "debating", "executing"]);

/**
 * Eligible "Chạy sau việc khác" candidates: the run itself and finished/failed
 * runs are excluded (a failed predecessor would cancel the dependent). Ordered
 * active work first, then queued, then the rest — stable within each group.
 */
export function eligibleDependencies(
  runs: readonly AdeRunSummary[],
  selfId?: string | null,
): AdeRunSummary[] {
  const rank = (s: AdeRunSummary["status"]) =>
    DEP_WORKING.has(s) ? 0 : s === "queued" ? 1 : 2;
  return runs
    .filter((r) => r.id !== selfId && !DEP_INACTIVE.has(r.status))
    .map((r, i) => ({ r, i, rank: rank(r.status) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.r);
}

/** One-line summary for the closed "Tùy chọn thêm" accordion. */
export function moreOptionsSummary(
  form: Pick<MobileJobFormState, "gatePolicy" | "commitType" | "templateId" | "dependsOn">,
  templateName?: string | null,
): string {
  const gate = form.gatePolicy
    ? (GATE_POLICY_OPTIONS.find((o) => o.value === form.gatePolicy)?.label ?? form.gatePolicy)
    : "Theo dự án";
  const commit = form.commitType ?? "tự động";
  const template = form.templateId ? (templateName ?? "đã chọn") : "không";
  const dep = form.dependsOn.length > 0 ? `, chờ ${form.dependsOn.length} việc` : "";
  return `${gate}, commit ${commit}, mẫu ${template}${dep}`;
}
