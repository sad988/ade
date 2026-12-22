import { z } from "zod";

/** Maximum number of forum posts retained per run (oldest non-root posts are dropped first). */
export const MAX_FORUM_POSTS_PER_RUN = 400;
/** Maximum stored characters for a single forum post body. */
export const MAX_FORUM_POST_BODY_CHARS = 12_000;
/** Maximum number of parts a single task may be split into. */
export const MAX_TASK_PARTS = 6;

export const DEBATE_THREAD_ID = "thread-debate";
export const GENERAL_THREAD_ID = "thread-general";

/** Stable thread id for a task's discussion thread. */
export function forumThreadIdForTask(taskId: string): string {
  return `thread-task-${taskId}`;
}

export const ForumThreadKindSchema = z.enum(["debate", "task", "formal", "general"]);
export type ForumThreadKind = z.infer<typeof ForumThreadKindSchema>;

export const ForumThreadSchema = z.object({
  id: z.string(),
  kind: ForumThreadKindSchema,
  taskId: z.string().optional(),
  title: z.string(),
  status: z.enum(["open", "resolved", "blocked"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ForumThread = z.infer<typeof ForumThreadSchema>;

export const ForumAuthorRoleSchema = z.enum([
  "proposer",
  "critic",
  "synthesizer",
  "executor",
  "reviewer",
  "prover",
  "formalizer",
  "verifier",
  "human",
  "system",
]);
export type ForumAuthorRole = z.infer<typeof ForumAuthorRoleSchema>;

export const ForumPostKindSchema = z.enum([
  "proposal",
  "critique",
  "synthesis",
  "progress",
  "review",
  "fix",
  "reply",
  "status",
  "proof",
  "verification",
]);
export type ForumPostKind = z.infer<typeof ForumPostKindSchema>;

export const ForumVerdictSchema = z.enum([
  "PROPOSAL",
  "CONCERNS",
  "CONSENSUS",
  "PLAN_READY",
  "APPROVED",
  "CHANGES_REQUESTED",
  "PROVED",
  "PROOF_FAILED",
  "SPEC_READY",
  "SPEC_FAILED",
  "GATE_PASSED",
  "GATE_FAILED",
  "ERROR",
]);
export type ForumVerdict = z.infer<typeof ForumVerdictSchema>;

export const ForumPostSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  parentId: z.string().optional(),
  authorRole: ForumAuthorRoleSchema,
  agentId: z.string().nullable(),
  provider: z.string().optional(),
  kind: ForumPostKindSchema,
  partId: z.string().optional(),
  verdict: ForumVerdictSchema.optional(),
  status: z.enum(["running", "completed", "failed"]),
  summary: z.string(),
  body: z.string(),
  consumedAt: z.string().optional(),
  createdAt: z.string(),
  finishedAt: z.string().optional(),
});
export type ForumPost = z.infer<typeof ForumPostSchema>;

export const ForumStateSchema = z.object({
  threads: z.array(ForumThreadSchema).default([]),
  posts: z.array(ForumPostSchema).default([]),
});
export type ForumState = z.infer<typeof ForumStateSchema>;

export function emptyForumState(): ForumState {
  return { threads: [], posts: [] };
}

export const TaskPartSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
});
export type TaskPart = z.infer<typeof TaskPartSchema>;

export const ScalingModeSchema = z.enum(["fixed", "auto"]);
export type ScalingMode = z.infer<typeof ScalingModeSchema>;

/** Truncate a post body to the storage cap with a marker. */
export function capForumBody(body: string, maxChars = MAX_FORUM_POST_BODY_CHARS): string {
  if (body.length <= maxChars) return body;
  const suffix = "\n...[truncated]";
  return `${body.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

/**
 * Enforce the per-run post cap. Drops the oldest posts first, but always keeps
 * the first post of every thread so each thread keeps its opening context.
 */
export function trimForumPosts(posts: ForumPost[], maxPosts = MAX_FORUM_POSTS_PER_RUN): ForumPost[] {
  if (posts.length <= maxPosts) return posts;
  const rootIds = new Set<string>();
  const seenThreads = new Set<string>();
  for (const post of posts) {
    if (!seenThreads.has(post.threadId)) {
      seenThreads.add(post.threadId);
      rootIds.add(post.id);
    }
  }
  let excess = posts.length - maxPosts;
  const kept: ForumPost[] = [];
  for (const post of posts) {
    if (excess > 0 && !rootIds.has(post.id) && post.status !== "running") {
      excess -= 1;
      continue;
    }
    kept.push(post);
  }
  return kept;
}
