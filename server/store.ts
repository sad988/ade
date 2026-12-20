import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AdeRunSchema,
  type AdeEvent,
  type AdeRun,
  type AdeRunSummary,
  type RunLogEntry,
} from "../shared/contracts";
import {
  capForumBody,
  trimForumPosts,
  type ForumPost,
  type ForumThread,
} from "../shared/forum";

export type NewForumPost = Omit<ForumPost, "id" | "createdAt" | "status" | "summary" | "body"> & {
  id?: string;
  status?: ForumPost["status"];
  summary?: string;
  body?: string;
};

function makeForumId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const MAX_LOGS_PER_RUN = 150;
const MAX_STORED_RUNS = 80;

export function toRunSummary(run: AdeRun): AdeRunSummary {
  const completedTaskCount = run.executions.filter((t) => t.status === "completed").length;
  return {
    id: run.id,
    title: run.title,
    goal: run.goal,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    targetCount: run.targets.length,
    targetNames: run.targets.map((t) => `${t.projectName}/${t.name}`),
    currentRound: run.currentRound,
    maxRounds: run.config.maxDebateRounds,
    consensusReached: run.consensusReached,
    taskCount: run.executions.length > 0 ? run.executions.length : run.tasksPlan.length,
    completedTaskCount,
    hasPendingGate: run.pendingGate !== null,
    sourceRunId: run.sourceRunId,
    spec: run.spec ?? null,
    inputsUpdatedAt: run.inputsUpdatedAt,
    ...(run.formal && run.formal.properties.length > 0
      ? {
          formalProved: run.formal.properties.filter((p) => p.status === "proved").length,
          formalTotal: run.formal.properties.length,
        }
      : {}),
    error: run.error,
  };
}

function defaultStorePath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "ade-runs.json");
}

export class AdeRunStore {
  private readonly filePath: string;
  private readonly runs = new Map<string, AdeRun>();
  private readonly listeners = new Set<(event: AdeEvent) => void>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath = defaultStorePath()) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;

      let dirty = false;
      const now = new Date().toISOString();
      for (const item of parsed) {
        const res = AdeRunSchema.safeParse(item);
        if (!res.success) continue;
        const run = res.data;
        if (
          run.status === "queued" ||
          run.status === "reading_docs" ||
          run.status === "debating" ||
          run.status === "executing"
        ) {
          run.status = "failed";
          run.error = "Interrupted by daemon or plugin restart.";
          run.updatedAt = now;
          run.logs.push({
            id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            timestamp: now,
            level: "warn",
            message: "Run marked failed because the plugin restarted while it was active.",
          });
          dirty = true;
        }
        this.runs.set(run.id, run);
      }

      if (dirty) {
        await this.persist();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load run store:", error);
      }
    }
  }

  listSummaries(): AdeRunSummary[] {
    return Array.from(this.runs.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(toRunSummary);
  }

  get(runId: string): AdeRun | null {
    const run = this.runs.get(runId);
    return run ? structuredClone(run) : null;
  }

  findRunByAgentId(agentId: string): AdeRun | null {
    for (const run of this.runs.values()) {
      if (run.debateMessages.some((m) => m.agentId === agentId)) {
        return run;
      }
      if (
        run.executions.some(
          (e) => e.executorAgentId === agentId || e.reviewerAgentId === agentId,
        )
      ) {
        return run;
      }
    }
    return null;
  }

  upsert(run: AdeRun): AdeRun {
    const cloned = structuredClone(run);
    if (!cloned.forum) cloned.forum = { threads: [], posts: [] };
    cloned.updatedAt = new Date().toISOString();
    if (cloned.logs.length > MAX_LOGS_PER_RUN) {
      cloned.logs = cloned.logs.slice(-MAX_LOGS_PER_RUN);
    }
    this.runs.set(cloned.id, cloned);
    this.trimOldRuns();
    void this.persist();
    this.emit({ type: "run_updated", run: structuredClone(cloned) });
    this.emit({ type: "runs_updated", runs: this.listSummaries() });
    return structuredClone(cloned);
  }

  mutate(runId: string, updater: (run: AdeRun) => void): AdeRun | null {
    const existing = this.runs.get(runId);
    if (!existing) return null;
    const draft = structuredClone(existing);
    updater(draft);
    return this.upsert(draft);
  }

  appendLog(runId: string, level: RunLogEntry["level"], message: string): AdeRun | null {
    return this.mutate(runId, (run) => {
      run.logs.push({
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        level,
        message,
      });
    });
  }

  /** Create a forum thread if missing (idempotent by id). */
  ensureForumThread(
    runId: string,
    thread: Pick<ForumThread, "id" | "kind" | "title"> & { taskId?: string },
  ): void {
    const existing = this.runs.get(runId);
    if (!existing || existing.forum.threads.some((t) => t.id === thread.id)) return;
    this.mutate(runId, (run) => {
      const now = new Date().toISOString();
      run.forum.threads.push({
        id: thread.id,
        kind: thread.kind,
        ...(thread.taskId ? { taskId: thread.taskId } : {}),
        title: thread.title,
        status: "open",
        createdAt: now,
        updatedAt: now,
      });
    });
  }

  updateForumThread(runId: string, threadId: string, patch: Partial<Pick<ForumThread, "status" | "title">>): void {
    this.mutate(runId, (run) => {
      const thread = run.forum.threads.find((t) => t.id === threadId);
      if (!thread) return;
      Object.assign(thread, patch);
      thread.updatedAt = new Date().toISOString();
    });
  }

  /** Append a post (body capped, per-run post cap enforced). Returns the stored post or null. */
  addForumPost(runId: string, input: NewForumPost): ForumPost | null {
    let created = null as ForumPost | null;
    this.mutate(runId, (run) => {
      const now = new Date().toISOString();
      const post: ForumPost = {
        ...input,
        id: input.id ?? makeForumId("post"),
        status: input.status ?? "completed",
        summary: input.summary ?? "",
        body: capForumBody(input.body ?? ""),
        createdAt: now,
        ...(input.status === "running" || input.finishedAt ? {} : { finishedAt: now }),
      };
      run.forum.posts.push(post);
      run.forum.posts = trimForumPosts(run.forum.posts);
      const thread = run.forum.threads.find((t) => t.id === post.threadId);
      if (thread) thread.updatedAt = now;
      created = post;
    });
    return created ? structuredClone(created) : null;
  }

  updateForumPost(
    runId: string,
    postId: string,
    patch: Partial<Omit<ForumPost, "id" | "threadId" | "createdAt">>,
  ): void {
    this.mutate(runId, (run) => {
      const post = run.forum.posts.find((p) => p.id === postId);
      if (!post) return;
      Object.assign(post, patch);
      if (patch.body !== undefined) post.body = capForumBody(patch.body);
      if ((patch.status === "completed" || patch.status === "failed") && !patch.finishedAt) {
        post.finishedAt = new Date().toISOString();
      }
    });
  }

  /** Return human posts in a thread that have not yet been injected into an agent turn, marking them consumed. */
  takeUnconsumedHumanPosts(runId: string, threadId: string): ForumPost[] {
    const existing = this.runs.get(runId);
    if (!existing) return [];
    const pending = existing.forum.posts.filter(
      (p) => p.threadId === threadId && p.authorRole === "human" && !p.consumedAt,
    );
    if (pending.length === 0) return [];
    const ids = new Set(pending.map((p) => p.id));
    this.mutate(runId, (run) => {
      const now = new Date().toISOString();
      for (const post of run.forum.posts) {
        if (ids.has(post.id)) post.consumedAt = now;
      }
    });
    return structuredClone(pending);
  }

  delete(runId: string): boolean {
    const existed = this.runs.delete(runId);
    if (existed) {
      void this.persist();
      this.emit({ type: "runs_updated", runs: this.listSummaries() });
    }
    return existed;
  }

  flush(): Promise<void> {
    return this.writeQueue;
  }

  subscribe(listener: (event: AdeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AdeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[ADE] Event listener error:", error);
      }
    }
  }

  private trimOldRuns(): void {
    if (this.runs.size <= MAX_STORED_RUNS) return;
    const sorted = Array.from(this.runs.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    for (const stale of sorted.slice(MAX_STORED_RUNS)) {
      if (stale.status === "completed" || stale.status === "failed" || stale.status === "canceled") {
        this.runs.delete(stale.id);
      }
    }
  }

  private persist(): Promise<void> {
    const snapshot = Array.from(this.runs.values());
    this.writeQueue = this.writeQueue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
        await rename(tmpPath, this.filePath);
      })
      .catch((error) => {
        console.error("[ADE] Failed to persist runs:", error);
      });
    return this.writeQueue;
  }
}
