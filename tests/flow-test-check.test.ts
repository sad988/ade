import { describe, expect, it } from "vitest";
import type { FlowPhase } from "../shared/flows";
import { checkTests, cutBatch, testBatch } from "../server/flows/checks";
import { lockContract, plansOf, sendBack, update } from "../server/flows/context";
import { createContext } from "../server/flows/runner";
import { nextBatch } from "../server/flows/schedule";
import { testReviewReply } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

type World = ReturnType<typeof world>;

const contextOf = (w: World) =>
  createContext(w.deps, { signal: new AbortController().signal, formal: false, formalDir: "formal", maxAgents: 4 });

/** Lets the other steps run, a few milliseconds at a time, until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

const indexes = (events: readonly string[], pattern: (event: string) => boolean): number[] =>
  events.flatMap((event, index) => (pattern(event) ? [index] : []));

const JOBS = [{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }];

/** A job as a first run left it, with the phases given; `holding` are the flows that keep their files. */
async function stored(phases: Record<string, FlowPhase>, holding: string[] = [], jobs = JOBS): Promise<World> {
  const first = world(jobs);
  await first.start();
  const board = structuredClone(first.board);
  delete board.final;
  board.batches = [];
  for (const flow of board.flows) Object.assign(flow, { phase: phases[flow.id], holdsFiles: holding.includes(flow.id), commits: [] });
  return world(jobs, { board });
}

/** L2 waits in the queue for L1: no send-back, no commit. */
function expectWaiting(w: World): void {
  expect(w.flow("L2")).toMatchObject({ phase: "queued", blockedBy: ["L1"], returns: 0, sendBacks: [] });
  expect(w.events).not.toContain("commit L2");
}

/** What happens to L1, the flow L2 builds on, while L2 is tested or checked. */
const moves: [string, (w: World) => Promise<void>][] = [
  ["goes back", (w) => sendBack(contextOf(w), "L1", "The contract changed.", { why: "Test cuối lỗi" })],
  [
    "goes back and is coded again",
    async (w) => {
      await sendBack(contextOf(w), "L1", "The contract changed.", { why: "Test cuối lỗi" });
      update(contextOf(w), "L1", (flow) => {
        flow.phase = "queued";
      });
    },
  ],
  [
    "is recalled",
    async (w) => {
      w.flow("L1").recall = "Contract này trái với L3: rule";
    },
  ],
  [
    "has weak tests",
    async (w) => {
      w.flow("L1").weakTests = [{ id: "R1", advice: "checks the title only" }];
    },
  ],
];

/** A checkpoint in memory: the files a coder wrote and did not commit yet, and what was committed or set aside. */
function repo() {
  const pending = new Set<string>();
  const committed: string[][] = [];
  const asides: string[][] = [];
  const checkpoints = async () => ({
    commit: async () => {
      const files = [...pending];
      pending.clear();
      if (files.length === 0) return [];
      committed.push(files);
      return [{ cwd: "/work", sha: `sha${committed.length}` }];
    },
    putAside: async (_owner: unknown, name: string) => {
      const files = [...pending];
      pending.clear();
      if (files.length === 0) return [];
      asides.push(files);
      return [`/patches/${name}`];
    },
    bringBack: async () => [],
  });
  return { pending, committed, asides, checkpoints };
}

describe("the Critic checks the tests before a flow passes", () => {
  it("checks each flow beside the others, several at once", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    w.reply["test-review"] = async (turn, prompt) => {
      if (turn.flowId === "L1") await until(() => w.count("test-review:L2") > 0);
      return testReviewReply(prompt);
    };
    await w.start();
    expect(w.count("test-review:L2")).toBe(1);
    expect(w.events.indexOf("test-review:L2")).toBeLessThan(w.events.indexOf("test-review:L1 end"));
    expect(w.board.final?.status).toBe("passed");
  });

  it("waits to be checked until the flow it builds on has passed", async () => {
    const w = world(JOBS);
    w.reply["test-review"] = async (turn, prompt) => {
      if (turn.flowId === "L1") await until(() => w.flow("L2").phase === "checking");
      return testReviewReply(prompt);
    };
    await w.start();
    expect(w.events.indexOf("test-review:L2")).toBeGreaterThan(w.events.indexOf("test-review:L1 end"));
    expect(w.flow("L2")).toMatchObject({ phase: "passed" });
  });

  it("asks about a flow whose Critic broke down, and the others go on", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    w.reply["test-review"] = (turn, prompt) => {
      if (turn.flowId === "L1") throw new Error("quota exhausted");
      return testReviewReply(prompt);
    };
    const controller = new AbortController();
    w.deps.ask = (id) => {
      w.asked.push(id);
      setTimeout(() => controller.abort(), 30);
    };
    await expect(w.start({ signal: controller.signal })).rejects.toThrow("canceled");
    expect(w.asked).toEqual(["L1"]);
    expect(w.flow("L1")).toMatchObject({ phase: "asking", holdsFiles: true });
    expect(w.events).not.toContain("commit L1");
    expect(w.flow("L2").phase).toBe("passed");
  });

  it("keeps the files of a flow locked until its check is over", async () => {
    const w = world([{ id: "L1" }]);
    const seen: { phase: FlowPhase; holdsFiles: boolean }[] = [];
    w.reply["test-review"] = (_turn, prompt) => {
      seen.push({ phase: w.flow("L1").phase, holdsFiles: w.flow("L1").holdsFiles });
      return testReviewReply(prompt);
    };
    await w.start();
    expect(seen).toEqual([{ phase: "checking", holdsFiles: true }]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", holdsFiles: false });
  });

  it("stops the Critic when a direction comes, and sends the flow back without counting it", async () => {
    const w = world([{ id: "L1" }]);
    let said = false;
    w.reply["test-review"] = (_turn, prompt) => {
      if (said) return testReviewReply(prompt);
      said = true;
      w.run.directives = [{ id: "dir0", at: "2026-01-01T00:00:00Z", text: "Check the title too", flowId: "L1" }];
      return new Promise<string>(() => {});
    };
    await w.start();
    expect(w.count("test-review:L1 stopped")).toBe(1);
    expect(w.asked).toEqual([]);
    expect(w.flow("L1").sendBacks).toEqual([{ at: expect.any(String), why: "Bạn chỉ đạo", counts: false }]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.events.indexOf("commit L1")).toBeGreaterThan(w.events.indexOf("test-review:L1 stopped"));
  });

  it("sends a flow back when another contract goes against it during its check, and ignores the Critic's answer", async () => {
    const w = world([{ id: "L1" }]);
    let clashed = false;
    w.reply["test-review"] = (_turn, prompt) => {
      if (!clashed) {
        clashed = true;
        w.flow("L1").recall = "Contract này trái với L2: rule";
      }
      return testReviewReply(prompt);
    };
    await w.start();
    expect(w.flow("L1").sendBacks).toEqual([{ at: expect.any(String), why: "Contract trái với luồng khác", counts: true }]);
    expect(w.count("commit L1")).toBe(1);
    expect(w.events.lastIndexOf("test-review:L1")).toBeLessThan(w.events.indexOf("commit L1"));
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 1 });
  });

  it("sends a flow back to the queue when a contract it builds on changes during its check", async () => {
    const w = await stored({ L1: "passed", L2: "checking" }, ["L2"]);
    w.reply["test-review"] = (_turn, prompt) => {
      w.flow("L1").lockedKey = "an older contract";
      lockContract(contextOf(w), "L1");
      return testReviewReply(prompt);
    };
    await checkTests(contextOf(w), "L2");
    expect(w.flow("L2")).toMatchObject({ phase: "queued", returns: 0, sendBacks: [] });
    expect(w.events).not.toContain("commit L2");
  });

  it("keeps a flow that is being checked when a run is cut off, and leaves it out of the failed ones", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }], { board: { batches: [{ id: "test-1", flowIds: ["L1", "L2"], startedAt: "2026-01-01T00:00:00Z", failedIds: [] }] } });
    w.flow("L1").phase = "checking";
    w.flow("L1").holdsFiles = true;
    w.flow("L2").phase = "testing";
    cutBatch(contextOf(w), "test-1", ["L1", "L2"]);
    expect(w.flow("L1").phase).toBe("checking");
    expect(w.flow("L2").phase).toBe("queued");
    expect(w.board.batches[0]).toMatchObject({ flowIds: ["L1"], failedIds: [] });
  });

  describe("a flow waits while the code it builds on is not settled", () => {
    it.each(moves)("while its tests run, if the flow it builds on %s, it waits without a send-back", async (_name, move) => {
      const w = await stored({ L1: "passed", L2: "queued" }, ["L2"]);
      w.command.run = async (argv) => {
        if (argv.includes("tests/L2.test.ts")) await move(w);
        return OK;
      };
      await testBatch(contextOf(w), "test-1", ["L2"]);
      expectWaiting(w);
    });

    it.each(moves)("while the Critic checks it, if the flow it builds on %s, it waits without a pass", async (_name, move) => {
      const w = await stored({ L1: "passed", L2: "checking" }, ["L2"]);
      w.reply["test-review"] = async (_turn, prompt) => {
        await move(w);
        return testReviewReply(prompt);
      };
      await checkTests(contextOf(w), "L2");
      expectWaiting(w);
    });
  });

  it("reruns only the flows that have nothing to wait for when a failed run is void", async () => {
    const jobs = [{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }, { id: "L3" }];
    const w = await stored({ L1: "passed", L2: "queued", L3: "queued" }, ["L2", "L3"], jobs);
    const ctx = contextOf(w);
    w.command.run = async (argv) => {
      if (!argv.includes("tests/L2.test.ts") || !argv.includes("tests/L3.test.ts")) return OK;
      await sendBack(ctx, "L1", "The contract changed.", { why: "Test cuối lỗi" });
      return bad("FAIL tests/L3.test.ts > rule");
    };
    await testBatch(ctx, "test-1", ["L2", "L3"]);
    expect(w.flow("L2")).toMatchObject({ phase: "queued", blockedBy: ["L1"], returns: 0, sendBacks: [] });
    expect(w.flow("L3")).toMatchObject({ phase: "checking", returns: 0, sendBacks: [] });
    expect(w.events.filter((event) => event === "vitest tests/L3.test.ts")).toHaveLength(1);
  });

  const wrongBase: [string, FlowPhase, (w: World) => void][] = [
    ["checked with weak tests", "checking", (w: World) => (w.flow("L1").weakTests = [{ id: "R1", advice: "checks the title only" }])],
    ["passed and recalled", "passed", (w: World) => (w.flow("L1").recall = "Contract này trái với L3: rule")],
  ];
  it.each(wrongBase)("does not test a flow while the flow it builds on is %s", async (_name, phase, change) => {
    const w = await stored({ L1: phase, L2: "queued" });
    change(w);
    expect(nextBatch(w.board, plansOf(contextOf(w)))).toEqual([]);
  });

  it("tests a flow whose base is checked and clean", async () => {
    const w = await stored({ L1: "checking", L2: "queued" });
    expect(nextBatch(w.board, plansOf(contextOf(w))).map(({ id }) => id)).toEqual(["L2"]);
  });

  it("tests a flow again only after the flow it builds on was coded again, when that one was recalled during its check", async () => {
    const w = world([{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }]);
    let clashed = -1;
    w.reply["test-review"] = (turn, prompt) => {
      if (turn.flowId === "L1" && clashed < 0) {
        clashed = w.events.length;
        w.flow("L1").recall = "Contract này trái với L2: rule";
      }
      return testReviewReply(prompt);
    };
    await w.start();
    const tested = indexes(w.events, (event) => event.includes("tests/L2.test.ts"));
    const coded = indexes(w.events, (event) => event === "executor:L1");
    expect(clashed).toBeGreaterThanOrEqual(0);
    expect(coded.length).toBeGreaterThanOrEqual(2);
    expect(tested.filter((index) => index >= clashed && index < coded[1]!)).toEqual([]);
    expect(tested.at(-1)!).toBeGreaterThan(coded[1]!);
    expect(w.flow("L2")).toMatchObject({ phase: "passed" });
    expect(w.board.final?.status).toBe("passed");
  });

  // Property: over every sequence of answers, a commit happens only after a clean answer, and never with a recall.
  const scripts = [[], ["weak"], ["weak", "weak"], ["recall"], ["weak", "recall"], ["recall", "weak"], ["recall", "recall"]];
  it.each(scripts.map((script) => [script]))("commits a flow only after a clean answer, for the answers %j", async (script) => {
    const queue = [...script];
    const answers: string[] = [];
    const w = world([{ id: "L1" }]);
    const committed: { phase: FlowPhase; recall: string | undefined; answer: string | undefined }[] = [];
    const checkpoints = w.deps.checkpoints;
    w.deps.checkpoints = async (cwd) => {
      const real = await checkpoints(cwd);
      return (
        real && {
          ...real,
          commit: async (owner, message) => {
            committed.push({ phase: w.flow(message).phase, recall: w.flow(message).recall, answer: answers.at(-1) });
            return real.commit(owner, message);
          },
        }
      );
    };
    w.reply["test-review"] = (_turn, prompt) => {
      const next = queue.shift() ?? "ok";
      answers.push(next);
      if (next === "recall") w.flow("L1").recall = "Contract này trái với L9: rule";
      return testReviewReply(prompt, next === "weak" ? ["R1"] : []);
    };
    await w.start();
    expect(w.board.final?.status).toBe("passed");
    expect(committed).toEqual([{ phase: "checking", recall: undefined, answer: "ok" }]);
  });

  it("commits the code of a flow once, also when a restart came between the commit and the save", async () => {
    const code = repo();
    const w = world([{ id: "L1" }]);
    w.deps.checkpoints = code.checkpoints;
    w.reply.executor = ({ flowId }) => {
      code.pending.add(`src/${flowId}.ts`);
      return "done";
    };
    let weak = true;
    w.reply["test-review"] = (_turn, prompt) => {
      const wrong = weak ? ["R1"] : [];
      weak = false;
      return testReviewReply(prompt, wrong);
    };
    await w.start();
    expect(code.asides).toEqual([["src/L1.ts"]]);
    expect(code.committed).toEqual([["src/L1.ts"]]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", holdsFiles: false });

    // The restart comes after the commit but before the flow was saved as passed: the check runs again and commits nothing new.
    const board = structuredClone(w.board);
    delete board.final;
    Object.assign(board.flows[0]!, { phase: "checking", holdsFiles: true, commits: [] });
    const again = world([{ id: "L1" }], { board });
    again.deps.checkpoints = code.checkpoints;
    await again.start();
    expect(code.committed).toEqual([["src/L1.ts"]]);
    expect(again.flow("L1")).toMatchObject({ phase: "passed" });
  });
});
