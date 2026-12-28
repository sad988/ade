import { afterEach, describe, expect, it } from "vitest";
import { modelDirectory } from "../server/flows/job";
import { forumThreadIdForTask } from "../shared/forum";
import { block, contractReply, type FakeFlow, flowsReply, QUESTION } from "./support/fake-job";
import { type JobEngine, jobEngine, type JobEngineOptions } from "./support/job-engine";

const jobs: JobEngine[] = [];
afterEach(() => Promise.all(jobs.splice(0).map((job) => job.close())));

async function open(options: JobEngineOptions) {
  const job = await jobEngine(options);
  jobs.push(job);
  return job;
}

const flows = (count: number): FakeFlow[] => Array.from({ length: count }, (_, index) => ({ id: `L${index + 1}`, title: `Question ${index + 1}` }));

describe("a job with flows", () => {
  it("asks the person about one flow while the others go on, and continues with the answer", async () => {
    const job = await open({
      flows: flows(3),
      onStep: ({ step, title, prompt }) =>
        step === "contract" && title.includes("L2 ·") && !prompt.includes("Level 2 decides")
          ? contractReply(["src/L2.ts"], { businessQuestion: QUESTION })
          : undefined,
    });
    const id = await job.start();
    const waiting = await job.waitFor(id, (run) => run.flows?.flows.map(({ phase }) => phase).join() === "passed,asking,passed", "the question");
    expect(waiting.status).toBe("executing");
    expect(waiting.flows!.flows[1]!.question!.text).toBe("Who may reject?");
    expect(job.store.listSummaries()[0]).toMatchObject({ askingCount: 1, flowPhases: ["passed", "asking", "passed"], projects: [waiting.targets[0]!.projectName] });
    // Nothing is left to do, so another job may run meanwhile.
    expect(job.engine.getQueueState().activeRunIds).not.toContain(id);

    const threadId = forumThreadIdForTask("L2");
    expect(waiting.forum.posts.filter((post) => post.threadId === threadId).at(-1)).toMatchObject({ authorRole: "system", body: "Who may reject?\n\n- Level 1: faster\n- **Level 2** (đề xuất): safer\n\nVì sao: Like approval" });
    job.engine.postHumanReply({ runId: id, threadId, body: "Level 2 decides" });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(done.flows!.flows[1]).toMatchObject({ phase: "passed", answers: ["(Who may reject?) Level 2 decides"] });
    expect(job.turns.filter(({ step }) => step === "code")).toHaveLength(3);
    expect(job.commands.runs.at(-1)).toBe("final-tests");
  });

  it("asks what only the person can decide while the other flows go on", async () => {
    const [first, second] = flows(2) as [FakeFlow, FakeFlow];
    const job = await open({ flows: [first, second], onStep: ({ step }, appDir) => (step === "split" ? flowsReply(appDir, [first, second], { questions: [{ flow: "L1", ...QUESTION }] }) : undefined) });
    const id = await job.start();
    const asked = await job.waitFor(id, (run) => run.flows?.flows[1]?.phase === "passed", "the flow without a question");
    expect(asked.flows!.flows[0]!.phase).toBe("asking");
    expect(asked.pendingGate).toBeNull();
    expect(asked.forum.posts.some(({ threadId, body }) => threadId === forumThreadIdForTask("L1") && body.includes("Who may reject?"))).toBe(true);
    expect(job.turns.some(({ step, title }) => step === "contract" && title.includes("L1"))).toBe(false);

    job.engine.postHumanReply({ runId: id, threadId: forumThreadIdForTask("L1"), body: "Managers may reject too" });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(job.turns.find(({ step, title }) => step === "contract" && title.includes("L1"))?.prompt).toContain("Managers may reject too");
  });

  it.each([
    { parallel: 2, limit: 2 },
    { parallel: undefined, limit: 6 },
  ])("keeps at most $limit agents at work when the analysis says $parallel", async ({ parallel, limit }) => {
    let working = 0;
    let most = 0;
    const job = await open({
      flows: flows(8),
      onStep: async ({ step }, appDir) => {
        working += 1;
        most = Math.max(most, working);
        await new Promise((resolve) => setImmediate(resolve));
        working -= 1;
        if (step === "split") return flowsReply(appDir, flows(8), { parallel });
        return step === "review" ? block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] }) : undefined;
      },
    });
    const done = await job.settled(await job.start());
    expect(done.status).toBe("completed");
    expect(most).toBe(limit);
  });
});

describe("a person at the job", () => {
  it("directs a running job and refuses what cannot be directed", async () => {
    const job = await open({
      flows: flows(2),
      onStep: ({ step, title, prompt }) => (step === "contract" && title.includes("L2 ·") && !prompt.includes("Level 2 decides") ? contractReply(["src/L2.ts"], { businessQuestion: QUESTION }) : undefined),
    });
    const id = await job.start();
    await job.waitFor(id, (run) => run.flows?.flows.map(({ phase }) => phase).join() === "passed,asking", "the question");
    expect(() => job.engine.directRun({ runId: id, flowId: "L9", text: "x" })).toThrow("L9");
    expect(job.engine.directRun({ runId: id, flowId: "L2", text: "Level 2 decides" }).directives).toMatchObject([{ flowId: "L2", text: "Level 2 decides" }]);
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(done.directives![0]!.appliedAt).toBeDefined();
    expect(() => job.engine.directRun({ runId: id, text: "more" })).toThrow("đã kết thúc");
  });

  it("cuts the job again when it is directed while it is being cut", async () => {
    const prompts: string[] = [];
    const job = await open({
      flows: flows(1),
      onStep: ({ step, prompt }) => {
        if (step !== "split") return undefined;
        prompts.push(prompt);
        return prompts.length === 1 ? new Promise<string>(() => {}) : undefined;
      },
    });
    const id = await job.start();
    await job.waitFor(id, () => prompts.length === 1, "the first cut");
    job.engine.directRun({ runId: id, text: "Only managers" });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Only managers");
    expect(done.directives![0]).toMatchObject({ appliedAt: expect.any(String), outcome: "Đã cắt luồng theo chỉ đạo này." });
    expect(job.turns.filter(({ step }) => step === "assign")).toHaveLength(0);
  });

  it("changes a result that waits for a decision", async () => {
    let broken = true;
    const job = await open({
      flows: flows(1),
      onCommand: ([program]) => (program === "final-tests" && broken ? "port in use" : undefined),
      onStep: ({ step, prompt }) => (step === "assign" && prompt.includes("The person looked") ? block("ade_assign", { flows: [{ id: "L1", reason: "blue" }], open: [] }) : undefined),
    });
    const id = await job.start();
    await job.waitFor(id, ({ pendingGate }) => pendingGate !== null, "the decision");
    broken = false;
    job.engine.directRun({ runId: id, text: "Make it blue" });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(job.turns.filter(({ step }) => step === "assign")).toHaveLength(2);
    expect(job.turns.filter(({ step }) => step === "contract").at(-1)!.prompt).toContain("Make it blue");
  });

  it("goes on with a failed job and keeps the flows that passed", async () => {
    let missing = true;
    const job = await open({
      flows: flows(2),
      onCommand: ([program]) => {
        if (program === "final-tests" && missing) throw new Error("no such program");
        return undefined;
      },
    });
    const id = await job.start();
    expect((await job.settled(id)).status).toBe("failed");
    expect(() => job.engine.directRun({ runId: id, text: "x" })).toThrow("Chạy tiếp");
    missing = false;
    job.store.setPutAway(id, true);
    job.engine.continueRun(id);
    const done = await job.settled(id);
    expect(done.archivedAt).toBeUndefined();
    expect(done).toMatchObject({ status: "completed", resumeCount: 0 });
    expect(done.error).toBeUndefined();
    expect(job.turns.filter(({ step }) => step === "code")).toHaveLength(2);
    expect(() => job.engine.continueRun(id)).toThrow("dừng vì lỗi");
  });
});

it("keeps the models inside the project", () => {
  expect(["formal", "docs/formal/", "./models", "/abs", "..", "../x", ".", "a/../../x"].map(modelDirectory)).toEqual([
    "formal",
    "docs/formal",
    "models",
    "formal",
    "formal",
    "formal",
    "formal",
    "formal",
  ]);
});
