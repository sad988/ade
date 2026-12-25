import { afterEach, describe, expect, it } from "vitest";
import { modelDirectory } from "../server/flows/job";
import { forumThreadIdForTask } from "../shared/forum";
import { block, contractReply, type FakeFlow } from "./support/fake-job";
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

  it("does only the flows the person chose and passes the note on", async () => {
    const [first, second, third] = flows(3) as [FakeFlow, FakeFlow, FakeFlow];
    const job = await open({ flows: [first, second, { ...third, dependsOn: ["L1"] }] });
    const id = await job.start({ requirePlanApproval: true });
    const gated = await job.waitFor(id, (run) => run.pendingGate?.kind === "plan", "the list of flows");
    expect(gated.pendingGate!.summary).toContain("**L3 · Question 3** · sau L1");
    expect(gated.pendingGate!.summary).toContain("unit: `final-tests`");
    expect(job.turns.some(({ step }) => step === "contract")).toBe(false);

    job.engine.resolveApproval({ runId: id, decision: "approve", note: "Managers may reject too", selectedTaskIds: ["L2", "L3"] });
    const done = await job.settled(id);
    expect(done.status).toBe("completed");
    expect(done.flows!.flows.map(({ id: flow, phase }) => [flow, phase])).toEqual([["L2", "passed"], ["L3", "passed"]]);
    expect(done.executions.map(({ taskId }) => taskId)).toEqual(["L2", "L3"]);
    const contracts = job.turns.filter(({ step }) => step === "contract");
    expect(contracts).toHaveLength(2);
    for (const { prompt } of contracts) expect(prompt).toContain("Managers may reject too");
  });

  it.each([
    { config: { scalingMode: "fixed", maxConcurrentTasks: 2 }, limit: 2 },
    { config: { scalingMode: "auto", maxAutoConcurrency: 3 }, limit: 3 },
  ] as const)("keeps at most $limit agents at work ($config.scalingMode)", async ({ config, limit }) => {
    let working = 0;
    let most = 0;
    const job = await open({
      flows: flows(6),
      onStep: async ({ step }) => {
        working += 1;
        most = Math.max(most, working);
        await new Promise((resolve) => setImmediate(resolve));
        working -= 1;
        return step === "review" ? block("ade_contract_review", { summary: "fine", concerns: [] }) : undefined;
      },
    });
    const done = await job.settled(await job.start(config));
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
