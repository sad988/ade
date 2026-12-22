import type { AdeRun, WorkspaceTaskExecution } from "../../shared/contracts";
import type { ForumAuthorRole, ForumPost, ForumThread, ForumVerdict } from "../../shared/forum";

export type ForumTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface ForumThreadSummary {
  thread: ForumThread;
  postCount: number;
  runningCount: number;
  lastPost?: ForumPost;
  execution?: WorkspaceTaskExecution;
  partsCompleted?: number;
  partsTotal?: number;
  openIssues: number;
}

export interface LaidOutPost {
  post: ForumPost;
  /** 0 = top-level, 1 = reply (forum shows a single indentation level). */
  depth: 0 | 1;
  parent?: ForumPost;
}

const KIND_ORDER: Record<ForumThread["kind"], number> = { debate: 0, formal: 1, task: 2, general: 3 };

/** Debate first, then task threads in plan order, then the coordination thread. */
export function sortThreads(threads: readonly ForumThread[], taskOrder: readonly string[]): ForumThread[] {
  const taskIndex = new Map(taskOrder.map((id, i) => [id, i]));
  return [...threads].sort((a, b) => {
    const byKind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (byKind !== 0) return byKind;
    if (a.kind === "task" && b.kind === "task") {
      const ai = taskIndex.get(a.taskId ?? "") ?? Number.MAX_SAFE_INTEGER;
      const bi = taskIndex.get(b.taskId ?? "") ?? Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
    }
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/** Chronological posts of one thread, with replies (parent present in thread) marked as depth 1. */
export function layoutThreadPosts(posts: readonly ForumPost[], threadId: string): LaidOutPost[] {
  const inThread = posts
    .filter((p) => p.threadId === threadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byId = new Map(inThread.map((p) => [p.id, p]));
  return inThread.map((post) => {
    const parent = post.parentId ? byId.get(post.parentId) : undefined;
    return parent ? { post, depth: 1, parent } : { post, depth: 0 };
  });
}

export function summarizeThreads(run: Pick<AdeRun, "forum" | "executions" | "tasksPlan">): ForumThreadSummary[] {
  const forum = run.forum ?? { threads: [], posts: [] };
  const ordered = sortThreads(
    forum.threads,
    run.tasksPlan.map((t) => t.id),
  );
  return ordered.map((thread) => {
    const posts = forum.posts.filter((p) => p.threadId === thread.id);
    const execution = thread.taskId ? run.executions.find((e) => e.taskId === thread.taskId) : undefined;
    const last = posts.reduce<ForumPost | undefined>(
      (acc, p) => (!acc || p.createdAt >= acc.createdAt ? p : acc),
      undefined,
    );
    return {
      thread,
      postCount: posts.length,
      runningCount: posts.filter((p) => p.status === "running").length,
      ...(last ? { lastPost: last } : {}),
      ...(execution ? { execution } : {}),
      ...(execution?.partsTotal !== undefined
        ? { partsTotal: execution.partsTotal, partsCompleted: execution.partsCompleted ?? 0 }
        : {}),
      openIssues: execution?.openIssues ?? 0,
    };
  });
}

/** Default thread selection: a thread with live activity, else the most recently active one. */
export function pickDefaultThreadId(summaries: readonly ForumThreadSummary[]): string | undefined {
  const live = summaries.find((s) => s.runningCount > 0);
  if (live) return live.thread.id;
  let latest: ForumThreadSummary | undefined;
  for (const s of summaries) {
    if (!s.lastPost) continue;
    if (!latest?.lastPost || s.lastPost.createdAt > latest.lastPost.createdAt) latest = s;
  }
  return (latest ?? summaries[0])?.thread.id;
}

export function forumRoleTone(role: ForumAuthorRole): ForumTone {
  switch (role) {
    case "proposer":
    case "executor":
      return "accent";
    case "critic":
    case "reviewer":
      return "warning";
    case "prover":
      return "accent";
    case "verifier":
      return "success";
    case "synthesizer":
      return "success";
    default:
      return "neutral";
  }
}

export function forumVerdictTone(verdict: ForumVerdict | undefined): ForumTone {
  if (verdict === "CONSENSUS" || verdict === "PLAN_READY" || verdict === "APPROVED" || verdict === "PROVED" || verdict === "GATE_PASSED" || verdict === "SPEC_READY") return "success";
  if (verdict === "CONCERNS" || verdict === "CHANGES_REQUESTED") return "warning";
  if (verdict === "ERROR" || verdict === "PROOF_FAILED" || verdict === "GATE_FAILED" || verdict === "SPEC_FAILED") return "danger";
  return "neutral";
}

export function forumThreadTone(status: ForumThread["status"]): ForumTone {
  if (status === "resolved") return "success";
  if (status === "blocked") return "danger";
  return "accent";
}

const ROLE_LABEL: Record<ForumAuthorRole, string> = {
  proposer: "Người đề xuất",
  critic: "Người phản biện",
  synthesizer: "Người tổng hợp",
  executor: "Người thực thi",
  reviewer: "Người đánh giá",
  prover: "Người chứng minh",
  formalizer: "Người hình thức hóa",
  verifier: "Người kiểm chứng",
  human: "Bạn",
  system: "Hệ thống",
};

export function forumRoleLabel(role: ForumAuthorRole): string {
  return ROLE_LABEL[role] ?? role;
}

const VERDICT_LABEL: Record<ForumVerdict, string> = {
  PROPOSAL: "Đề xuất",
  CONCERNS: "Có lo ngại",
  CONSENSUS: "Đồng thuận",
  PLAN_READY: "Kế hoạch sẵn sàng",
  APPROVED: "Đã duyệt",
  CHANGES_REQUESTED: "Yêu cầu sửa",
  PROVED: "Đã chứng minh",
  PROOF_FAILED: "Chứng minh thất bại",
  SPEC_READY: "Đặc tả sẵn sàng",
  SPEC_FAILED: "Đặc tả thất bại",
  GATE_PASSED: "Cổng kiểm thử đạt",
  GATE_FAILED: "Cổng kiểm thử thất bại",
  ERROR: "Lỗi",
};

export function forumVerdictLabel(verdict: ForumVerdict): string {
  return VERDICT_LABEL[verdict] ?? verdict;
}

const THREAD_STATUS_LABEL: Record<ForumThread["status"], string> = {
  open: "Đang mở",
  resolved: "Đã giải quyết",
  blocked: "Bị chặn",
};

export function forumThreadStatusLabel(status: ForumThread["status"]): string {
  return THREAD_STATUS_LABEL[status] ?? status;
}
