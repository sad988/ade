import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AdeRunSchema,
  SetupSessionSchema,
  type AdeEvent,
  type AdeRun,
  type AdeRunSummary,
  type RunLogEntry,
  type SetupAuditEntry,
  type SetupSession,
  type SetupSessionStatus,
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
/** Runs kept in memory and in the live runs folder; older finished runs move to the archive folder. */
export const MAX_STORED_RUNS = 200;
/** Writes are coalesced: a burst of mutations to a run produces one file write. */
const PERSIST_DEBOUNCE_MS = 120;
const QUEUE_META_FILE = "_queue.json";
const SETUP_SESSIONS_FILE = "_setup.json";
/** Gate-setup installer sessions kept at once; the oldest finished ones are evicted first. */
export const MAX_SETUP_SESSIONS = 20;
const PERSIST_RETRY_MS = 5_000;

const ACTIVE_STATUSES = new Set<AdeRun["status"]>(["queued", "reading_docs", "debating", "executing"]);
const GATE_STATUSES = new Set<AdeRun["status"]>(["awaiting_final_approval"]);

/** Older versions asked for approval of the list of flows; such a run goes on with its flows. */
function withoutPlanGate(item: unknown): unknown {
  const run = item as { status?: unknown } | null;
  return run?.status === "awaiting_plan_approval" ? { ...run, status: "executing", pendingGate: null } : item;
}
export const TERMINAL_RUN_STATUSES = new Set<AdeRun["status"]>(["completed", "failed", "canceled"]);

export interface QueueMeta {
  paused: boolean;
  pausedReason?: string;
  pausedAt?: string;
  consecutiveFailures: number;
  /** Local date (YYYY-MM-DD) the last daily digest was sent. */
  lastDigestDate?: string;
}

const DEFAULT_QUEUE_META: QueueMeta = { paused: false, consecutiveFailures: 0 };

/** Live runs folder for a store path: `~/.paseo/ade-runs.json` → `~/.paseo/ade-runs/`. */
export function runsDirFor(filePath: string): string {
  return filePath.endsWith(".json") ? filePath.slice(0, -".json".length) : `${filePath}.d`;
}

export function toRunSummary(run: AdeRun): AdeRunSummary {
  const completedTaskCount = run.executions.filter((t) => t.status === "completed").length;
  const projects = [...run.targets, ...(run.deferredProjects?.projectTargets ?? [])].map(({ projectName }) => projectName);
  const branches = (run.delivery ?? []).flatMap(({ branch, commit }) => (branch && commit ? [branch] : []));
  const asking = run.status === "executing" ? (run.flows?.flows.filter((flow) => flow.phase === "asking").length ?? 0) : 0;
  return {
    id: run.id,
    title: run.title,
    goal: run.goal,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    targetCount: run.targets.length,
    targetNames: run.targets.map((t) => `${t.projectName}/${t.name}`),
    projects: [...new Set(projects)],
    currentRound: run.currentRound,
    consensusReached: run.consensusReached,
    taskCount: run.executions.length > 0 ? run.executions.length : run.tasksPlan.length,
    completedTaskCount,
    hasPendingGate: run.pendingGate !== null,
    ...(asking > 0 ? { askingCount: asking } : {}),
    ...(run.flows ? { flowPhases: run.flows.flows.map(({ phase }) => phase) } : {}),
    ...(branches.length > 0 ? { branches } : {}),
    ...(run.archivedAt ? { archivedAt: run.archivedAt } : {}),
    sourceRunId: run.sourceRunId,
    spec: run.spec ?? null,
    inputsUpdatedAt: run.inputsUpdatedAt,
    ...(run.intake
      ? {
          priority: run.intake.priority,
          intakeSource: run.intake.source,
          queuedAt: run.intake.queuedAt,
          ...(run.intake.queueOrder ? { queueOrder: run.intake.queueOrder } : {}),
        }
      : {}),
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.resumeCount ? { resumeCount: run.resumeCount } : {}),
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
  /** Legacy single-file store path; also the base name of the runs folder. */
  private readonly filePath: string;
  private readonly runsDir: string;
  private readonly archiveDir: string;
  private readonly runs = new Map<string, AdeRun>();
  private readonly listeners = new Set<(event: AdeEvent) => void>();
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly dirty = new Set<string>();
  private readonly removed = new Set<string>();
  private readonly archived = new Map<string, AdeRun>();
  private queueMeta: QueueMeta = { ...DEFAULT_QUEUE_META };
  private queueMetaDirty = false;
  private readonly setupSessions = new Map<string, SetupSession>();
  private setupSessionsDirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** Error of the last failed write batch (null once a batch succeeds). */
  private lastPersistError: unknown = null;

  constructor(filePath = defaultStorePath()) {
    this.filePath = filePath;
    this.runsDir = runsDirFor(filePath);
    this.archiveDir = path.join(this.runsDir, "archive");
  }

  /** Path of a live run's file (exposed for tests and diagnostics). */
  runFilePath(runId: string): string {
    return path.join(this.runsDir, `${safeFileId(runId)}.json`);
  }

  async init(): Promise<void> {
    const loaded: unknown[] = [];
    // 1. Legacy single-file store (before Continuous Mode): migrate into the runs folder.
    let migratedLegacy = false;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        loaded.push(...parsed);
        migratedLegacy = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to load legacy run store:", error);
      }
    }
    // 2. Per-run files.
    try {
      const entries = await readdir(this.runsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const full = path.join(this.runsDir, entry.name);
        try {
          const parsed = JSON.parse(await readFile(full, "utf8")) as unknown;
          if (entry.name === QUEUE_META_FILE) {
            const meta = parsed as Partial<QueueMeta>;
            this.queueMeta = {
              paused: meta.paused === true,
              ...(typeof meta.pausedReason === "string" ? { pausedReason: meta.pausedReason } : {}),
              ...(typeof meta.pausedAt === "string" ? { pausedAt: meta.pausedAt } : {}),
              consecutiveFailures:
                typeof meta.consecutiveFailures === "number" && meta.consecutiveFailures >= 0
                  ? Math.floor(meta.consecutiveFailures)
                  : 0,
              ...(typeof meta.lastDigestDate === "string" ? { lastDigestDate: meta.lastDigestDate } : {}),
            };
            continue;
          }
          if (entry.name === SETUP_SESSIONS_FILE) {
            const sessions = (parsed as { sessions?: unknown }).sessions;
            if (Array.isArray(sessions)) {
              for (const item of sessions) {
                const res = SetupSessionSchema.safeParse(item);
                if (res.success) this.setupSessions.set(res.data.id, res.data);
              }
            }
            continue;
          }
          loaded.push(parsed);
        } catch (error) {
          console.error(`[ADE] Skipping unreadable run file ${full}:`, error);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("[ADE] Failed to read runs folder:", error);
      }
    }

    const now = new Date().toISOString();
    for (const item of loaded) {
      const res = AdeRunSchema.safeParse(withoutPlanGate(item));
      if (!res.success) {
        // Such a job is gone from the list and never resumes, so say which field is wrong.
        const issues = res.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
        console.error(`[ADE] Skipping invalid run ${String((item as { id?: unknown } | null)?.id)}: ${issues.join("; ")}`);
        continue;
      }
      const run = res.data;
      if (!run.forum) run.forum = { threads: [], posts: [] };
      // A queued run that never started was not interrupted: it simply waits again.
      const neverStarted = run.status === "queued" && !run.startedAt;
      if (!neverStarted && (ACTIVE_STATUSES.has(run.status) || GATE_STATUSES.has(run.status))) {
        // The process that drove this run is gone. Keep its status so the engine can resume it
        // from the same phase (instead of failing it), and record the interruption.
        if (!run.interruptedAt) {
          run.interruptedAt = now;
          run.logs.push({
            id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            timestamp: now,
            level: "warn",
            message: `Interrupted by a daemon or plugin restart while ${run.status}; ADE will resume it when the engine starts.`,
          });
        }
        this.dirty.add(run.id);
      }
      if (migratedLegacy) this.dirty.add(run.id);
      this.runs.set(run.id, run);
    }

    this.trimOldRuns();
    if (this.dirty.size > 0 || this.removed.size > 0) {
      await this.flush();
    }
    if (migratedLegacy && this.lastPersistError) {
      // Keep the legacy file as the source of truth until the runs folder could be written.
      console.error("[ADE] Run store migration not completed; keeping the legacy file:", this.lastPersistError);
      return;
    }
    if (migratedLegacy) {
      await rename(this.filePath, `${this.filePath}.migrated`).catch((error) => {
        console.error("[ADE] Could not rename migrated legacy run store:", error);
      });
    }
  }

  /** Runs that were not finished when the store loaded or that are still active (resume candidates). */
  listUnfinished(): AdeRun[] {
    return Array.from(this.runs.values())
      .filter((r) => !TERMINAL_RUN_STATUSES.has(r.status))
      .map((r) => structuredClone(r));
  }

  getQueueMeta(): QueueMeta {
    return { ...this.queueMeta };
  }

  setQueueMeta(patch: Partial<QueueMeta>): QueueMeta {
    const next: QueueMeta = { ...this.queueMeta, ...patch };
    if (!next.paused) {
      delete next.pausedReason;
      delete next.pausedAt;
    }
    this.queueMeta = next;
    this.queueMetaDirty = true;
    this.schedulePersist();
    return { ...next };
  }

  // ------------------------------------------------------------------
  // Gate-setup installer sessions (ade.gates.setup). In-memory + _setup.json.
  // ------------------------------------------------------------------

  listSetupSessions(): SetupSession[] {
    return Array.from(this.setupSessions.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((s) => structuredClone(s));
  }

  getSetupSession(id: string): SetupSession | null {
    const session = this.setupSessions.get(id);
    return session ? structuredClone(session) : null;
  }

  /** The session whose installer agent has this agent id (permission hook lookup). */
  findSetupSessionByAgentId(agentId: string): SetupSession | null {
    for (const session of this.setupSessions.values()) {
      if (session.agentId === agentId) return structuredClone(session);
    }
    return null;
  }

  upsertSetupSession(session: SetupSession): SetupSession {
    const clone = structuredClone(session);
    clone.updatedAt = new Date().toISOString();
    this.setupSessions.set(clone.id, clone);
    this.enforceSetupSessionCap();
    this.setupSessionsDirty = true;
    this.schedulePersist();
    return structuredClone(clone);
  }

  /** Append an audit entry to a session; returns the updated session or null. */
  appendSetupAudit(id: string, entry: Omit<SetupAuditEntry, "at"> & { at?: string }): SetupSession | null {
    const existing = this.setupSessions.get(id);
    if (!existing) return null;
    return this.upsertSetupSession({
      ...existing,
      audit: [...existing.audit, { ...entry, at: entry.at ?? new Date().toISOString() }],
    });
  }

  deleteSetupSession(id: string): boolean {
    const existed = this.setupSessions.delete(id);
    if (existed) {
      this.setupSessionsDirty = true;
      this.schedulePersist();
    }
    return existed;
  }

  /** Cap the session list: evict the oldest finished sessions first, then the oldest overall. */
  private enforceSetupSessionCap(): void {
    if (this.setupSessions.size <= MAX_SETUP_SESSIONS) return;
    const active = new Set<SetupSessionStatus>(["launching", "running"]);
    const byAge = Array.from(this.setupSessions.values()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    for (const pass of [false, true]) {
      for (const session of byAge) {
        if (this.setupSessions.size <= MAX_SETUP_SESSIONS) return;
        if (this.setupSessions.has(session.id) && (pass || !active.has(session.status))) {
          this.setupSessions.delete(session.id);
        }
      }
    }
  }

  /**
   * The archived run only when it is already cached in memory (no file I/O). Synchronous
   * paths (queue snapshots) use this; anything that must see every archived run awaits
   * getArchived instead.
   */
  peekArchived(runId: string): AdeRun | null {
    const cached = this.archived.get(runId);
    return cached ? structuredClone(cached) : null;
  }

  /** A run evicted to the archive folder (read on demand; not kept in memory beyond a small cache). */
  async getArchived(runId: string): Promise<AdeRun | null> {
    const cached = this.archived.get(runId);
    if (cached) return structuredClone(cached);
    try {
      const raw = await readFile(path.join(this.archiveDir, `${safeFileId(runId)}.json`), "utf8");
      const res = AdeRunSchema.safeParse(JSON.parse(raw));
      if (!res.success) return null;
      if (this.archived.size > 20) this.archived.clear();
      this.archived.set(runId, res.data);
      return structuredClone(res.data);
    } catch {
      return null;
    }
  }

  /** Every run held in memory (live history, finished included), for dependency resolution. */
  listRuns(): AdeRun[] {
    return Array.from(this.runs.values()).map((r) => structuredClone(r));
  }

  /**
   * Iterate the live runs without cloning (hot paths like queue snapshots). The runs are the
   * store's own objects: read them, never mutate them here.
   */
  forEachRun(fn: (run: AdeRun) => void): void {
    for (const run of this.runs.values()) fn(run);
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
      if (run.flows?.agentIds.includes(agentId)) {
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
    this.dirty.add(cloned.id);
    this.trimOldRuns();
    this.schedulePersist();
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

  /** Atomic batch mutation across multiple runs. */
  mutateMany(runIds: string[], updater: (run: AdeRun) => void): AdeRun[] {
    const updated: AdeRun[] = [];
    for (const runId of runIds) {
      const existing = this.runs.get(runId);
      if (!existing) continue;
      const draft = structuredClone(existing);
      updater(draft);
      this.upsert(draft);
      updated.push(draft);
    }
    return updated;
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

  /** Puts a finished run away, or back. `updatedAt` stays: it says when the run ended, and the worktree sweep counts from it. */
  setPutAway(runId: string, away: boolean): AdeRun {
    const run = this.runs.get(runId);
    if (!run) throw new Error("Không tìm thấy việc này.");
    if (!TERMINAL_RUN_STATUSES.has(run.status)) throw new Error("Chỉ lưu trữ được việc đã xong.");
    const next = structuredClone(run);
    if (away) next.archivedAt = new Date().toISOString();
    else delete next.archivedAt;
    this.runs.set(runId, next);
    this.dirty.add(runId);
    this.schedulePersist();
    this.emit({ type: "run_updated", run: structuredClone(next) });
    this.emit({ type: "runs_updated", runs: this.listSummaries() });
    return structuredClone(next);
  }

  delete(runId: string): boolean {
    const existed = this.runs.delete(runId);
    if (existed) {
      this.dirty.delete(runId);
      this.removed.add(runId);
      this.schedulePersist();
      this.emit({ type: "runs_updated", runs: this.listSummaries() });
    }
    return existed;
  }

  /** Write every pending change now (cancels the debounce timer). */
  flush(): Promise<void> {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (
      this.dirty.size === 0 &&
      this.removed.size === 0 &&
      !this.queueMetaDirty &&
      !this.setupSessionsDirty
    ) {
      return this.writeQueue;
    }
    return this.persist();
  }

  subscribe(listener: (event: AdeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Broadcast an event that is not a run mutation (e.g. queue state). */
  publish(event: AdeEvent): void {
    this.emit(event);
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
      if (TERMINAL_RUN_STATUSES.has(stale.status)) {
        // Archive instead of dropping: lineage links and history stay readable.
        this.runs.delete(stale.id);
        this.dirty.delete(stale.id);
        this.archived.set(stale.id, stale);
        this.pendingArchive.set(stale.id, stale);
      }
    }
  }

  private readonly pendingArchive = new Map<string, AdeRun>();

  private schedulePersist(): void {
    if (this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, PERSIST_DEBOUNCE_MS);
  }

  private persist(): Promise<void> {
    const writes = Array.from(this.dirty)
      .map((id) => this.runs.get(id))
      .filter((r): r is AdeRun => Boolean(r))
      .map((r) => ({ id: r.id, json: JSON.stringify(r, null, 2) }));
    const removals = Array.from(this.removed);
    const archives = Array.from(this.pendingArchive.values()).map((r) => ({ id: r.id, json: JSON.stringify(r, null, 2) }));
    const meta = this.queueMetaDirty ? JSON.stringify(this.queueMeta, null, 2) : null;
    const setupSessions = this.setupSessionsDirty
      ? JSON.stringify({ sessions: Array.from(this.setupSessions.values()) }, null, 2)
      : null;
    this.dirty.clear();
    this.removed.clear();
    this.pendingArchive.clear();
    this.queueMetaDirty = false;
    this.setupSessionsDirty = false;

    this.writeQueue = this.writeQueue
      .then(async () => {
        try {
        await mkdir(this.runsDir, { recursive: true });
        for (const w of writes) {
          await atomicWrite(this.runFilePath(w.id), w.json);
        }
        if (archives.length > 0) {
          await mkdir(this.archiveDir, { recursive: true });
          for (const a of archives) {
            await atomicWrite(path.join(this.archiveDir, `${safeFileId(a.id)}.json`), a.json);
            await rm(this.runFilePath(a.id), { force: true });
          }
        }
        for (const id of removals) {
          await rm(this.runFilePath(id), { force: true });
          await rm(path.join(this.archiveDir, `${safeFileId(id)}.json`), { force: true });
        }
        if (meta !== null) {
          await atomicWrite(path.join(this.runsDir, QUEUE_META_FILE), meta);
        }
        if (setupSessions !== null) {
          await atomicWrite(path.join(this.runsDir, SETUP_SESSIONS_FILE), setupSessions);
        }
        this.lastPersistError = null;
        } catch (error) {
          // Nothing is dropped: re-queue the batch (newer in-memory state wins) and retry later.
          this.lastPersistError = error;
          console.error("[ADE] Failed to persist runs:", error);
          for (const w of writes) if (this.runs.has(w.id)) this.dirty.add(w.id);
          for (const id of removals) if (!this.runs.has(id)) this.removed.add(id);
          for (const a of archives) if (!this.runs.has(a.id)) this.pendingArchive.set(a.id, JSON.parse(a.json) as AdeRun);
          if (meta !== null) this.queueMetaDirty = true;
          if (setupSessions !== null) this.setupSessionsDirty = true;
          if (this.persistTimer === null) {
            this.persistTimer = setTimeout(() => {
              this.persistTimer = null;
              void this.persist();
            }, PERSIST_RETRY_MS);
          }
        }
      });
    return this.writeQueue;
  }
}

function safeFileId(runId: string): string {
  return runId.replace(/[^a-zA-Z0-9_.-]/g, "_");
}

async function atomicWrite(file: string, content: string): Promise<void> {
  const tmpPath = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, file);
}
