import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeRunStore } from "../server/store";
import { AdeRunSchema, type AdeRun } from "../shared/contracts";
import {
  capForumBody,
  DEBATE_THREAD_ID,
  forumThreadIdForTask,
  GENERAL_THREAD_ID,
  MAX_FORUM_POST_BODY_CHARS,
  trimForumPosts,
  type ForumPost,
} from "../shared/forum";
import { adeSettings, adeSettingsSchema } from "../shared/settings";
import { block } from "./support/fake-job";
import { jobEngine } from "./support/job-engine";

const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-forum-"));
  tmpDirs.push(dir);
  return dir;
}
const trackedStores: AdeRunStore[] = [];
function trackStore(store: AdeRunStore): AdeRunStore {
  trackedStores.push(store);
  return store;
}

afterEach(async () => {
  // Debounced store writes would re-create the folders after they are removed.
  await Promise.all(trackedStores.splice(0).map((st) => st.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makeRun(cwd: string, overrides: Partial<AdeRun> = {}): AdeRun {
  return {
    id: "run_forum",
    title: "Forum run",
    goal: "Goal",
    status: "executing",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    targets: [{ workspaceId: "wks_1", cwd, name: "main", projectName: "p", isGit: false, targetRole: "full" }],
    knowledgePaths: [],
    referenceUrls: [],
    config: {
      maxDebateRounds: 2,
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 5,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      autoCreateWorktree: false,
      proposerProvider: "auto",
      criticProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
    },
    spec: null,
    docs: [],
    docsContextSummary: "",
    currentRound: 1,
    consensusReached: true,
    debateMessages: [],
    agreedPlanSummary: "Plan",
    tasksPlan: [],
    executions: [],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
    ...overrides,
  };
}

function makePost(id: string, threadId: string): ForumPost {
  return {
    id,
    threadId,
    authorRole: "executor",
    agentId: null,
    kind: "progress",
    status: "completed",
    summary: id,
    body: id,
    createdAt: "2026-12-18T00:00:00.000Z",
  };
}

describe("forum data model (REQ-1)", () => {
  it("defaults forum for legacy runs and keeps thread roots when trimming", () => {
    const legacy = { ...makeRun("/tmp/x") } as Record<string, unknown>;
    delete legacy.forum;
    const parsed = AdeRunSchema.parse(legacy);
    expect(parsed.forum).toEqual({ threads: [], posts: [] });

    const posts = Array.from({ length: 450 }, (_, i) => makePost(`p${i}`, i % 3 === 0 ? "a" : i % 3 === 1 ? "b" : "c"));
    const trimmed = trimForumPosts(posts);
    expect(trimmed).toHaveLength(400);
    for (const root of ["p0", "p1", "p2"]) {
      expect(trimmed.some((p) => p.id === root)).toBe(true);
    }
    expect(capForumBody("x".repeat(20_000)).length).toBeLessThanOrEqual(MAX_FORUM_POST_BODY_CHARS);
  });

  it("store round-trips forum posts and consumes human replies once", async () => {
    const dir = await makeTmpDir();
    const file = path.join(dir, "runs.json");
    const legacy = { ...makeRun(dir, { status: "completed" }) } as Record<string, unknown>;
    delete legacy.forum;
    await writeFile(file, JSON.stringify([legacy]), "utf8");

    const store = trackStore(new AdeRunStore(file));
    await store.init();
    expect(store.get("run_forum")?.forum.posts).toEqual([]);

    store.ensureForumThread("run_forum", { id: "thread-x", kind: "task", taskId: "x", title: "X" });
    store.ensureForumThread("run_forum", { id: "thread-x", kind: "task", taskId: "x", title: "X again" });
    store.addForumPost("run_forum", { threadId: "thread-x", authorRole: "human", agentId: null, kind: "reply", body: "hi" });
    expect(store.get("run_forum")!.forum.threads).toHaveLength(1);
    expect(store.takeUnconsumedHumanPosts("run_forum", "thread-x").map((p) => p.body)).toEqual(["hi"]);
    expect(store.takeUnconsumedHumanPosts("run_forum", "thread-x")).toEqual([]);
    await store.flush();

    const reloaded = trackStore(new AdeRunStore(file));
    await reloaded.init();
    const post = reloaded.get("run_forum")!.forum.posts[0]!;
    expect(post.body).toBe("hi");
    expect(post.consumedAt).toBeTypeOf("string");
    // The legacy single file was migrated into one file per run.
    expect(JSON.parse(await readFile(reloaded.runFilePath("run_forum"), "utf8")).forum.threads[0].id).toBe("thread-x");
    await expect(readFile(`${file}.migrated`, "utf8")).resolves.toContain("run_forum");
  });

  it("migrates settings v3 to v4 with scaling defaults", () => {
    expect(adeSettings.version).toBeGreaterThanOrEqual(4);
    const migrated = adeSettingsSchema.parse(adeSettings.migrate!({ defaultMaxConcurrentTasks: 2 }, 3));
    expect(migrated.defaultMaxConcurrentTasks).toBe(2);
    expect(migrated.defaultScalingMode).toBe("auto");
    expect(migrated.defaultMaxAutoConcurrency).toBe(6);
  });
});

describe("forum debate and human replies (REQ-2, REQ-7)", () => {
  it("shows every turn with its verdict and gives a person's reply to the next turn of that thread", async () => {
    let splitReviews = 0;
    const job = await jobEngine({
      onStep: ({ step }) => {
        if (step !== "split-review" || (splitReviews += 1) > 1) return undefined;
        const [run] = job.store.listSummaries();
        // Somebody writes on the forum while the first list of flows is checked.
        job.engine.postHumanReply({ runId: run!.id, threadId: DEBATE_THREAD_ID, body: "Use zod schemas" });
        return block("ade_contract_review", { summary: "too big", concerns: [{ text: "L1 asks two questions" }] });
      },
    });
    try {
      const run = await job.settled(await job.start());
      expect(run.status).toBe("completed");
      const splits = job.turns.filter(({ step }) => step === "split");
      expect(splits).toHaveLength(2);
      expect(splits[1]!.prompt).toContain("Use zod schemas");
      expect(splits[1]!.prompt).toContain("L1 asks two questions");

      const debate = run.forum.posts.filter(({ threadId }) => threadId === DEBATE_THREAD_ID);
      expect(debate.map(({ kind, verdict }) => [kind, verdict])).toEqual([
        ["proposal", "PROPOSAL"],
        ["critique", "CONCERNS"],
        ["reply", undefined],
        ["proposal", "PROPOSAL"],
      ]);
      expect(debate.find(({ authorRole }) => authorRole === "human")!.consumedAt).toBeTypeOf("string");

      const flow = run.forum.posts.filter(({ threadId }) => threadId === forumThreadIdForTask("L1"));
      expect(flow.map(({ kind }) => kind)).toEqual(["proposal", "critique", "progress"]);
      expect(flow.map(({ verdict }) => verdict)).toEqual(["PROPOSAL", "CONSENSUS", undefined]);
      expect([...debate, ...flow].filter(({ kind }) => kind !== "reply").every(({ status }) => status === "completed")).toBe(true);
      expect(run.debateMessages).toHaveLength(5);
      expect(run.forum.threads.map(({ id, status }) => [id, status])).toEqual([
        [DEBATE_THREAD_ID, "resolved"],
        [GENERAL_THREAD_ID, "open"],
        [forumThreadIdForTask("L1"), "resolved"],
      ]);
    } finally {
      await job.close();
    }
  });

  it("rejects replies on terminal runs and unknown threads", async () => {
    const { store, engine, close } = await jobEngine();
    try {
      store.upsert(makeRun("/tmp/x", { status: "completed" }));
      store.ensureForumThread("run_forum", { id: DEBATE_THREAD_ID, kind: "debate", title: "Debate" });
      const reply = (threadId: string, body: string) => engine.postHumanReply({ runId: "run_forum", threadId, body });
      expect(() => reply(DEBATE_THREAD_ID, "hi")).toThrow(/active runs/);
      store.mutate("run_forum", (r) => {
        r.status = "executing";
      });
      expect(() => reply("thread-nope", "hi")).toThrow(/does not exist/);
      expect(reply(DEBATE_THREAD_ID, " hi ")).toMatchObject({ authorRole: "human", body: "hi" });
    } finally {
      await close();
    }
  });
});
