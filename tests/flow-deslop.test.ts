import { describe, expect, it } from "vitest";
import { checkTests } from "../server/flows/checks";
import { code } from "../server/flows/code";
import { answer, update } from "../server/flows/context";
import { createContext } from "../server/flows/runner";
import { world } from "./support/flow-world";

type World = ReturnType<typeof world>;

const LINE = "long-file src/L1.ts: src/L1.ts";
const JOBS = [{ id: "L1" }, { id: "L2" }];

const contextOf = (w: World, signal = new AbortController().signal) => createContext(w.deps, { signal, formal: false, formalDir: "formal", maxAgents: 4 });

/** Both flows passed their contract tests and wait for their check; `holding` are the flows that keep their files. */
async function checking(holding: readonly string[] = ["L1"], jobs = JOBS): Promise<World> {
  const first = world(jobs);
  await first.start();
  const board = structuredClone(first.board);
  delete board.final;
  board.batches = [];
  for (const flow of board.flows) Object.assign(flow, { phase: "checking", holdsFiles: holding.includes(flow.id), commits: [] });
  return world(jobs, { board });
}

/** The deslop gate answers `findings(n)` at its n-th check; the flows it was asked about are returned in order. */
function deslop(w: World, findings: (call: number) => string[]): string[] {
  const asked: string[] = [];
  w.deps.flowDeslop = async (id) => {
    asked.push(id);
    return findings(asked.length - 1);
  };
  return asked;
}

describe("deslop before a flow passes", () => {
  it("sends a flow with new findings back to its coder before the Critic reads it", async () => {
    const w = await checking();
    const asked = deslop(w, () => [LINE]);
    await checkTests(contextOf(w), "L1");
    expect(asked).toEqual(["L1"]);
    expect(w.flow("L1")).toMatchObject({ phase: "ready", holdsFiles: true, returns: 0, sendBacks: [], deslop: { fixes: 1, findings: [LINE] } });
    expect(w.events).toEqual([]);
  });

  it("leaves the other flows alone when one flow has new findings", async () => {
    const w = await checking(["L1", "L2"]);
    const asked: string[] = [];
    w.deps.flowDeslop = async (id) => {
      asked.push(id);
      return id === "L1" ? [LINE] : [];
    };
    await checkTests(contextOf(w), "L1");
    expect(asked).toEqual(["L1"]);
    expect(w.flow("L1")).toMatchObject({ phase: "ready", deslop: { fixes: 1, findings: [LINE] } });
    expect(w.flow("L2")).toMatchObject({ phase: "checking", holdsFiles: true, returns: 0, sendBacks: [] });
    expect(w.flow("L2").deslop).toBeUndefined();
    expect(w.events).toEqual([]);
  });

  it("counts the first fix and goes on to the second, without a send-back", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { deslop: { fixes: 1, findings: [LINE] } });
    deslop(w, () => [LINE]);
    await checkTests(contextOf(w), "L1");
    expect(w.flow("L1")).toMatchObject({ phase: "ready", returns: 0, sendBacks: [], deslop: { fixes: 2, findings: [LINE] } });
  });

  it("sends the flow back to its debate when the second fix still leaves new findings", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { deslop: { fixes: 2, findings: [LINE] } });
    deslop(w, () => [LINE]);
    await checkTests(contextOf(w), "L1");
    expect(w.flow("L1")).toMatchObject({
      phase: "drafting",
      returns: 1,
      sendBacks: [{ why: "Deslop còn lỗi mới", counts: true }],
      bugs: [],
      evidence: `The deslop gate still reports new findings after 2 fixes:\n${LINE}`,
    });
    expect(w.flow("L1").deslop).toBeUndefined();
    expect(w.count("test-review:L1")).toBe(0);
    expect(w.events).not.toContain("commit L1");
  });

  it("gives the coder the findings to fix and keeps the fixes made so far once the code is written", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { phase: "ready", deslop: { fixes: 1, findings: [LINE] } });
    let prompt = "";
    w.reply.executor = (_turn, text) => {
      prompt = text;
      return "done";
    };
    await code(contextOf(w), "L1", { hadCode: true });
    expect(prompt).toContain("## New deslop findings in your files\n");
    expect(prompt).toContain(`- ${LINE}\n`);
    expect(prompt).toContain("Do not turn the lint off");
    expect(w.flow("L1")).toMatchObject({ phase: "queued", holdsFiles: true, deslop: { fixes: 1, findings: [] } });
  });

  it("leaves the findings out of the coder's prompt when there are none", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { phase: "ready" });
    let prompt = "";
    w.reply.executor = (_turn, text) => {
      prompt = text;
      return "done";
    };
    await code(contextOf(w), "L1", { hadCode: true });
    expect(prompt).not.toContain("New deslop findings");
    expect(w.flow("L1").deslop).toBeUndefined();
  });

  it("forgets the findings when the person answers the flow", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { deslop: { fixes: 1, findings: [LINE] } });
    answer(contextOf(w), "L1", "Giữ nguyên cách làm.");
    expect(w.flow("L1")).toMatchObject({ phase: "drafting" });
    expect(w.flow("L1").deslop).toBeUndefined();
  });

  it("keeps the fixes made so far when a later check finds nothing new", async () => {
    const w = await checking();
    Object.assign(w.flow("L1"), { deslop: { fixes: 1, findings: [LINE] } });
    deslop(w, () => []);
    await checkTests(contextOf(w), "L1");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0, sendBacks: [], deslop: { fixes: 1, findings: [] } });
  });

  it("passes a flow whose deslop check finds nothing new, as it did before the check", async () => {
    const w = await checking();
    const asked = deslop(w, () => []);
    await checkTests(contextOf(w), "L1");
    expect(asked).toEqual(["L1"]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0, sendBacks: [] });
    expect(w.count("test-review:L1")).toBe(1);
    expect(w.count("commit L1")).toBe(1);
  });

  it("passes a flow when the deslop check cannot run, and says so in the log", async () => {
    const w = await checking();
    const logs: string[] = [];
    w.deps.log = (level, message) => logs.push(`${level}: ${message}`);
    w.deps.flowDeslop = async () => {
      throw new Error("deslop-please crashed");
    };
    await checkTests(contextOf(w), "L1");
    expect(logs.filter((line) => line.includes("deslop"))).toEqual([
      "warn: L1: không kiểm được deslop, đi tiếp như trước: deslop-please crashed",
    ]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0, sendBacks: [] });
    expect(w.count("test-review:L1")).toBe(1);
  });

  it("stops with the run when the run is cut during the deslop check", async () => {
    const w = await checking();
    const cut = new AbortController();
    w.deps.flowDeslop = async () => {
      cut.abort();
      throw new Error("killed");
    };
    await expect(checkTests(contextOf(w, cut.signal), "L1")).rejects.toThrow("Run canceled.");
    expect(w.flow("L1")).toMatchObject({ phase: "checking", holdsFiles: true, returns: 0 });
    expect(w.count("test-review:L1")).toBe(0);
  });

  describe("FP-1: new findings keep a flow from passing, and it is sent back after two fixes", () => {
    // true: the run that day finds new findings in the flow's files.
    const runs = [true, false].flatMap((first) => [true, false].flatMap((second) => [true, false].map((third) => [first, second, third])));

    it.each(runs)("runs with findings %j", async (...findingsOfRun: boolean[]) => {
      const w = await checking();
      const asked = deslop(w, (call) => (findingsOfRun[call] ? [LINE] : []));
      const ctx = contextOf(w);
      const readyFixes: number[] = [];
      for (let check = 0; check < findingsOfRun.length; check += 1) {
        const phase = w.flow("L1").phase;
        if (phase === "passed" || phase === "drafting") break;
        await checkTests(ctx, "L1");
        if (w.flow("L1").phase === "ready") {
          readyFixes.push(w.flow("L1").deslop!.fixes);
          // The coder fixed the code; the flow is checked again.
          update(ctx, "L1", (flow) => {
            flow.phase = "checking";
          });
        }
      }
      const cleanAt = findingsOfRun.indexOf(false);
      const fixesMade = Math.min(cleanAt === -1 ? findingsOfRun.length : cleanAt, 2);
      expect(readyFixes).toEqual(Array.from({ length: fixesMade }, (_, index) => index + 1));
      if (cleanAt === -1) {
        expect(w.flow("L1")).toMatchObject({ phase: "drafting", sendBacks: [{ why: "Deslop còn lỗi mới", counts: true }] });
        expect(w.count("test-review:L1")).toBe(0);
        expect(asked).toHaveLength(3);
      } else {
        expect(w.flow("L1").phase).toBe("passed");
        expect(w.count("test-review:L1")).toBe(1);
        expect(asked).toHaveLength(cleanAt + 1);
      }
    });
  });
});
