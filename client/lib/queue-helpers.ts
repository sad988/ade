import type { AdeRunSummary, CommitType, GatePolicy, JobFileFormat, QueueState } from "../../shared/contracts";

export const GATE_POLICY_OPTIONS: { value: GatePolicy; label: string; hint: string }[] = [
  { value: "manual", label: "Thủ công", hint: "Bạn duyệt cả kế hoạch lẫn kết quả. Không có giới hạn thời gian." },
  {
    value: "review_plan",
    label: "Duyệt kế hoạch",
    hint: "Bạn duyệt kế hoạch; kết quả được tự động duyệt khi mọi đánh giá đều đạt, nếu không sẽ chờ bạn.",
  },
  {
    value: "auto_if_green",
    label: "Tự động nếu đạt",
    hint: "Không cần duyệt kế hoạch; kết quả được tự động duyệt khi mọi đánh giá đều đạt, nếu không sẽ chờ bạn.",
  },
  { value: "full_auto", label: "Tự động hoàn toàn", hint: "Không có cổng duyệt nào. Dùng cho việc vặt ít rủi ro." },
];

const WORKING = new Set(["reading_docs", "debating", "executing"]);
const GATES = new Set(["awaiting_plan_approval", "awaiting_final_approval"]);

/**
 * Split unfinished runs into queue sections. Waiting runs follow the scheduler's order when the
 * queue state is known (it is the source of truth), otherwise priority then queue time.
 */
export function queueSections(
  runs: readonly AdeRunSummary[],
  queue: QueueState | null,
): { working: AdeRunSummary[]; waiting: AdeRunSummary[]; gates: AdeRunSummary[] } {
  const working: AdeRunSummary[] = [];
  const waiting: AdeRunSummary[] = [];
  const gates: AdeRunSummary[] = [];
  for (const run of runs) {
    if (WORKING.has(run.status)) working.push(run);
    // A gate status without a pending gate: decided, now waiting for a slot.
    else if (GATES.has(run.status)) (run.hasPendingGate ? gates : waiting).push(run);
    else if (run.status === "queued") waiting.push(run);
  }
  const order = new Map((queue?.waitingRunIds ?? []).map((id, i) => [id, i]));
  waiting.sort((a, b) => {
    const ia = order.get(a.id);
    const ib = order.get(b.id);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    const pa = a.priority ?? 5;
    const pb = b.priority ?? 5;
    if (pa !== pb) return pb - pa;
    return (a.queuedAt ?? a.createdAt).localeCompare(b.queuedAt ?? b.createdAt);
  });
  working.sort((a, b) => (a.startedAt ?? a.createdAt).localeCompare(b.startedAt ?? b.createdAt));
  return { working, waiting, gates };
}

/**
 * Titles of the predecessors a queued job is still waiting on (ordered linked jobs), resolved
 * against the run list; ids not among the summaries (e.g. evicted to the archive) fall back to
 * the raw run id.
 */
export function dependencyWaitTitles(
  run: AdeRunSummary,
  queue: QueueState | null,
  titleOf: (runId: string) => string | undefined,
): string[] {
  const ids = queue?.waitingOnDependencyRunIds.find((w) => w.runId === run.id)?.waitingOnRunIds ?? [];
  return ids.map((id) => titleOf(id) ?? id);
}

/**
 * Parse the Quick-add "depends on" field: run ids / external job ids separated by commas,
 * spaces or newlines. Deduped, order preserved, empties dropped.
 */
export function parseDependsOnInput(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    const id = part.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** "vừa xong", "5 phút trước", "3 giờ trước", "2 ngày trước". */
export function relativeTime(iso: string, nowMs = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 45) return "vừa xong";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} phút trước`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} giờ trước`;
  return `${Math.round(h / 24)} ngày trước`;
}

/** Commit types offered in Quick add (null = Auto: from the template, else guessed from the text). */
export const COMMIT_TYPE_OPTIONS: { value: CommitType | null; label: string }[] = [
  { value: null, label: "Tự động" },
  { value: "feat", label: "feat" },
  { value: "fix", label: "fix (lỗi)" },
  { value: "chore", label: "chore" },
  { value: "docs", label: "docs" },
  { value: "refactor", label: "refactor" },
  { value: "test", label: "test" },
];

/**
 * What the Import box holds: a single line that looks like a file path is read on the host;
 * anything else is the job list itself.
 */
export function importRequestFromText(
  text: string,
  format: JobFileFormat | null,
): { path: string; format?: JobFileFormat } | { content: string; format?: JobFileFormat } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const single = !/\r?\n/.test(trimmed);
  const looksLikePath = single && /^(~|\/|[A-Za-z]:[\\/]|\.{1,2}\/)/.test(trimmed) && /\.(json|csv|tsv|md|markdown)$/i.test(trimmed);
  const fmt = format ? { format } : {};
  return looksLikePath ? { path: trimmed, ...fmt } : { content: trimmed, ...fmt };
}
