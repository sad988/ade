import { afterEach, describe, expect, it } from "vitest";
import { modelDirectory } from "../server/flows/job";
import { forumThreadIdForTask } from "../shared/forum";
import { block, contractReply, type FakeFlow, flowsReply } from "./support/fake-job";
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
          ? contractReply(["src/L2.ts"], { businessQuestion: "Who may reject?" })
          : undefined,
    });
    const id = await job.start();
    const waiting = await job.waitFor(id, (run) => run.flows?.flows.map(({ phase }) => phase).join() === "passed,asking,passed", "the question");
    expect(waiting.status).toBe("executing");
    expect(waiting.flows!.flows[1]!.question!.text).toBe("Who may reject?");
    expect(job.store.listSummaries()[0]!.askingCount).toBe(1);
    // Nothing is left to do, so another job may run meanwhile.
    expect(job.engine.getQueueState().activeRunIds).not.toContain(id);

    const threadId = forumThreadIdForTask("L2");
    expect(waiting.forum.posts.filter((post) => post.threadId === threadId).at(-1)).toMatchObject({ authorRole: "system", body: "Who may reject?" });
    job.engine.postHumanReply({ runId: id, threadId, body: "Level 2 decides" });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(done.flows!.flows[1]).toMatchObject({ phase: "passed", answers: ["(Who may reject?) Level 2 decides"] });
    expect(job.turns.filter(({ step }) => step === "code")).toHaveLength(3);
    expect(job.commands.runs.at(-1)).toBe("final-tests");
  });

  it("asks what only the person can decide while the other flows go on", async () => {
    const [first, second] = flows(2) as [FakeFlow, FakeFlow];
    const job = await open({ flows: [first, second], onStep: ({ step }, appDir) => (step === "split" ? flowsReply(appDir, [first, second], { questions: [{ flow: "L1", text: "Who may reject?" }] }) : undefined) });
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
        return step === "review" ? block("ade_contract_review", { summary: "fine", concerns: [] }) : undefined;
      },
    });
    const done = await job.settled(await job.start());
    expect(done.status).toBe("completed");
    expect(most).toBe(limit);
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
