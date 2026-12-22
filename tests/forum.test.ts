import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import {
  buildPartExecutorPrompt,
  normalizeTaskList,
  normalizeTaskParts,
  resolveTaskParts,
} from "../server/debate-parser";
import { AdeRunStore } from "../server/store";
import { AdeRunSchema, type AdeRun, type WorkspaceTaskPlan } from "../shared/contracts";
import {
  capForumBody,
  DEBATE_THREAD_ID,
  forumThreadIdForTask,
  GENERAL_THREAD_ID,
  MAX_FORUM_POST_BODY_CHARS,
  trimForumPosts,
  type ForumPost,
} from "../shared/forum";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../shared/settings";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeSettingsPlugin(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse(overrides);
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

type TurnHandler = (title: string, prompt: string) => Promise<string>;

function makeFakePaseo(wsDir: string, onTurn: TurnHandler) {
  const ok = (text: string) => ({ status: "idle" as const, final: null, error: null, lastMessage: text });
  const makeAgent = (title: string) => ({
    id: `agt_${title.replace(/\W+/g, "_")}_${Math.random().toString(36).slice(2, 6)}`,
    async run(prompt: string) {
      return ok(await onTurn(title, prompt));
    },
    async waitForFinish() {
      return ok("");
    },
    subscribe() {
      return () => {};
    },
    async refresh() {
      return null;
    },
    timeline: {
      async refetch() {
        return { entries: [] };
      },
    },
  });
  return {
    agents: { ref: (id: string) => makeAgent(id) },
    workspaces: {
      ref(id: string) {
        return {
          id,
          directory: wsDir,
          agents: {
            async create(opts: { title?: string }) {
              return makeAgent(opts.title ?? "agent");
            },
          },
        };
      },
    },
  };
}

const LAUNCHES = {
  proposer: { providerModel: "p/m" },
  critic: { providerModel: "p/m" },
  synthesizer: { providerModel: "p/m" },
  executor: { providerModel: "p/m" },
  reviewer: { providerModel: "p/m" },
};
const NO_MEMORY = {
  enabled: false,
  hindsightEnabled: false,
  hindsightUrl: "",
  graphifyEnabled: false,
  graphifyUrl: "",
  scope: "all_roles",
};

function makeTask(id: string, cwd: string, extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan {
  return {
    id,
    title: `Task ${id}`,
    description: `Do ${id}`,
    targetCwd: cwd,
    targetWorkspaceId: "wks_1",
    useWorktree: false,
    acceptanceCriteria: ["OK"],
    dependsOn: [],
    ...extra,
  };
}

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
      maxReviewCycles: 1,
      requirePlanApproval: false,
      requireFinalApproval: false,
      approvalTimeoutMinutes: 5,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      autoCreateWorktree: false,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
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

function runExecutions(engine: AdeDebateEngine, runId: string, signal = new AbortController().signal) {
  return (engine as unknown as { runWorkspaceExecutions: (...args: unknown[]) => Promise<void> }).runWorkspaceExecutions(
    runId,
    LAUNCHES,
    NO_MEMORY,
    undefined,
    signal,
  );
}

const notifications = { async send() { return { status: "sent" as const }; } } as never;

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

describe("task parts (REQ-3)", () => {
  it("normalizes, caps, and defaults parts", () => {
    expect(normalizeTaskParts(undefined)).toBeUndefined();
    const eight = Array.from({ length: 8 }, (_, i) => ({ id: `weird id ${i}`, title: `P${i}`, description: `d${i}` }));
    const parts = normalizeTaskParts(eight)!;
    expect(parts).toHaveLength(6);
    expect(parts.map((p) => p.id)).toEqual(["part-1", "part-2", "part-3", "part-4", "part-5", "part-6"]);
    expect(normalizeTaskParts(["Only title", { description: "desc only" }, {}])).toEqual([
      { id: "part-1", title: "Only title", description: "Only title" },
      { id: "part-2", title: "desc only", description: "desc only" },
    ]);

    const targets = [{ workspaceId: "w", cwd: "/r", name: "m", projectName: "p", isGit: false, targetRole: "full" as const }];
    const [withParts, withoutParts] = normalizeTaskList(
      [
        { id: "a", title: "A", parts: [{ title: "x" }, { title: "y" }] },
        { id: "b", title: "B" },
      ],
      targets,
      false,
      "slug",
    );
    expect(withParts!.parts).toHaveLength(2);
    expect(withoutParts!.parts).toBeUndefined();
    expect(resolveTaskParts(withoutParts!)).toEqual([{ id: "part-1", title: "B", description: "B" }]);
  });

  it("injects open issues and human replies into part prompts", () => {
    const prompt = buildPartExecutorPrompt({
      partIndex: 1,
      partCount: 3,
      part: { id: "part-2", title: "Second", description: "do second" },
      openIssues: ["[Part 1] fix null check"],
      humanReplies: ["prefer zod"],
    });
    expect(prompt).toContain("Part 2/3: Second");
    expect(prompt).toContain("[Part 1] fix null check");
    expect(prompt).toContain("prefer zod");
  });
});

describe("pipelined per-part review (REQ-4)", () => {
  it("reviews part k while the executor works on part k+1, bounds lag, and injects feedback", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    store.upsert(
      makeRun(dir, {
        tasksPlan: [
          makeTask("t1", dir, {
            parts: [
              { id: "part-1", title: "One", description: "one" },
              { id: "part-2", title: "Two", description: "two" },
              { id: "part-3", title: "Three", description: "three" },
            ],
          }),
        ],
      }),
    );

    const events: string[] = [];
    const execPrompts: string[] = [];
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(dir, async (title, prompt) => {
        if (title.includes("Review")) {
          const m = prompt.match(/Review ONLY part (\d)/);
          const label = m ? `review-part-${m[1]}` : "review-final";
          events.push(`${label}:start`);
          await sleep(m?.[1] === "1" ? 40 : 5);
          events.push(`${label}:end`);
          if (m?.[1] === "1") {
            return '<ade_review>{"verdict":"CHANGES_REQUESTED","summary":"bad","issues":["handle empty input"]}</ade_review>';
          }
          return '<ade_review>{"verdict":"APPROVED","summary":"ok","issues":[]}</ade_review>';
        }
        execPrompts.push(prompt);
        const n = execPrompts.length;
        events.push(`exec-${n}:start`);
        await sleep(n === 2 ? 20 : 5);
        events.push(`exec-${n}:end`);
        return `did part ${n}`;
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications,
    });

    try {
      await runExecutions(engine, "run_forum");
      const idx = (e: string) => events.indexOf(e);
      // Part-1 review overlaps executor part 2.
      expect(idx("review-part-1:start")).toBeLessThan(idx("exec-2:end"));
      // Lag ≤ 1: part 3 does not start before the review of part 1 finished.
      expect(idx("review-part-1:end")).toBeLessThan(idx("exec-3:start"));
      // Feedback from part 1 is injected into the next part that starts after it arrived.
      expect(execPrompts[2]).toContain("[Part 1] handle empty input");

      const run = store.get("run_forum")!;
      expect(run.executions[0]!.status).toBe("completed");
      expect(run.executions[0]!.partsCompleted).toBe(3);
      const thread = run.forum.threads.find((t) => t.id === forumThreadIdForTask("t1"))!;
      expect(thread.status).toBe("resolved");
      const posts = run.forum.posts.filter((p) => p.threadId === thread.id);
      const reviews = posts.filter((p) => p.authorRole === "reviewer");
      expect(reviews.map((p) => p.verdict)).toEqual(["CHANGES_REQUESTED", "APPROVED", "APPROVED"]);
      const part1Post = posts.find((p) => p.authorRole === "executor" && p.partId === "part-1")!;
      expect(reviews[0]!.parentId).toBe(part1Post.id);
      expect(posts.every((p) => p.status === "completed")).toBe(true);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("creates no reviewer at all when maxReviewCycles is 0", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const base = makeRun(dir);
    store.upsert(
      makeRun(dir, {
        config: { ...base.config, maxReviewCycles: 0 },
        tasksPlan: [
          makeTask("t1", dir, {
            parts: [
              { id: "part-1", title: "One", description: "one" },
              { id: "part-2", title: "Two", description: "two" },
            ],
          }),
        ],
      }),
    );
    const titles: string[] = [];
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(dir, async (title) => {
        titles.push(title);
        return "done";
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications,
    });
    try {
      await runExecutions(engine, "run_forum");
      expect(titles.some((t) => t.includes("Review"))).toBe(false);
      expect(store.get("run_forum")!.executions[0]!.status).toBe("completed");
    } finally {
      engine.dispose();
      await store.flush();
    }
  });
});

describe("auto-scaling worker pool (REQ-5)", () => {
  async function measure(config: Partial<AdeRun["config"]>) {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const base = makeRun(dir);
    store.upsert(
      makeRun(dir, {
        config: { ...base.config, maxReviewCycles: 0, ...config },
        tasksPlan: ["a", "b", "c", "d", "e"].map((id) => makeTask(id, dir)),
      }),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(dir, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(15);
        inFlight -= 1;
        return "ok";
      }) as never,
      store,
      settings: makeSettingsPlugin({ defaultMaxConcurrentTasks: 1 }),
      notifications,
    });
    try {
      await runExecutions(engine, "run_forum");
      return { maxInFlight, run: store.get("run_forum")! };
    } finally {
      engine.dispose();
      await store.flush();
    }
  }

  it("scales to min(cap, ready tasks) in auto mode and announces it on the forum", async () => {
    const { maxInFlight, run } = await measure({ scalingMode: "auto", maxAutoConcurrency: 3 });
    expect(maxInFlight).toBe(3);
    expect(run.executions.every((e) => e.status === "completed")).toBe(true);
    const statusPosts = run.forum.posts.filter((p) => p.threadId === GENERAL_THREAD_ID && p.kind === "status");
    expect(statusPosts[0]!.summary).toContain("Auto-scaled worker pool to 3");
  });

  it("keeps the fixed pool when scalingMode is fixed or absent", async () => {
    expect((await measure({ scalingMode: "fixed", maxConcurrentTasks: 2 })).maxInFlight).toBe(2);
    expect((await measure({})).maxInFlight).toBe(1);
  });
});

describe("forum debate and human replies (REQ-2, REQ-7)", () => {
  it("posts debate turns with reply links and injects human replies into the next proposer turn", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const proposerPrompts: string[] = [];
    let criticTurns = 0;
    const proposal = `<ade_proposal>{"summary":"Plan","tasks":[{"id":"t1","title":"T","description":"d","targetCwd":${JSON.stringify(dir)},"parts":[{"title":"a"},{"title":"b"}]}]}</ade_proposal>`;

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(dir, async (title, prompt) => {
        if (title.includes("Proposer")) {
          proposerPrompts.push(prompt);
          return proposal;
        }
        if (title.includes("Critic")) {
          criticTurns += 1;
          if (criticTurns === 1) {
            // Human chimes in on the forum while round 1 is being critiqued.
            engine.postHumanReply({ runId: "run_forum", threadId: DEBATE_THREAD_ID, body: "Use zod schemas" });
            return '<ade_critic>{"verdict":"CONCERNS","summary":"missing tests","concerns":["tests"],"suggestions":[]}</ade_critic>';
          }
          return '<ade_critic>{"verdict":"CONSENSUS","summary":"ok","concerns":[],"suggestions":[]}</ade_critic>';
        }
        return "ok";
      }) as never,
      store,
      settings: makeSettingsPlugin(),
      notifications,
    });

    store.upsert(makeRun(dir, { status: "debating", currentRound: 0 }));
    try {
      await (engine as unknown as { runDebateLoop: (...args: unknown[]) => Promise<void> }).runDebateLoop(
        "run_forum",
        LAUNCHES,
        NO_MEMORY,
        { latestProposalText: "", latestCriticFeedback: "" },
        undefined,
        new AbortController().signal,
        "off",
      );
      expect(proposerPrompts[1]).toContain("Use zod schemas");
      const run = store.get("run_forum")!;
      expect(run.tasksPlan[0]!.parts).toHaveLength(2);
      const debatePosts = run.forum.posts.filter((p) => p.threadId === DEBATE_THREAD_ID);
      const proposals = debatePosts.filter((p) => p.kind === "proposal");
      const critiques = debatePosts.filter((p) => p.kind === "critique");
      expect(proposals).toHaveLength(2);
      expect(critiques).toHaveLength(2);
      expect(critiques[0]!.parentId).toBe(proposals[0]!.id);
      expect(critiques.map((c) => c.verdict)).toEqual(["CONCERNS", "CONSENSUS"]);
      expect(debatePosts.filter((p) => p.kind !== "reply").every((p) => p.status === "completed")).toBe(true);
      expect(debatePosts.find((p) => p.authorRole === "human")!.consumedAt).toBeTypeOf("string");
      // Legacy debateMessages are still recorded.
      expect(run.debateMessages).toHaveLength(4);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("rejects replies on terminal runs and unknown threads", async () => {
    const dir = await makeTmpDir();
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(dir, async () => "ok") as never,
      store,
      settings: makeSettingsPlugin(),
      notifications,
    });
    store.upsert(makeRun(dir, { status: "completed" }));
    store.ensureForumThread("run_forum", { id: DEBATE_THREAD_ID, kind: "debate", title: "Debate" });
    expect(() => engine.postHumanReply({ runId: "run_forum", threadId: DEBATE_THREAD_ID, body: "hi" })).toThrow(/active runs/);
    store.mutate("run_forum", (r) => {
      r.status = "executing";
    });
    expect(() => engine.postHumanReply({ runId: "run_forum", threadId: "thread-nope", body: "hi" })).toThrow(/does not exist/);
    const post = engine.postHumanReply({ runId: "run_forum", threadId: DEBATE_THREAD_ID, body: " hi " });
    expect(post.authorRole).toBe("human");
    expect(post.body).toBe("hi");
    engine.dispose();
    await store.flush();
  });
});
