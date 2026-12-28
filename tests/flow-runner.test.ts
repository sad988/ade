import { describe, expect, it, vi } from "vitest";
import { answer, sendBack, update } from "../server/flows/context";
import { concernFixPrompt, contractText, draftPrompt, redraftPrompt, reviewEvidencePrompt, reviewPrompt } from "../server/flows/prompts";
import { createContext, newFlow } from "../server/flows/runner";
import { isCoded } from "../server/flows/schedule";
import type { CommandResult } from "../server/flows/workspace/command";
import type { FlowDifficulty, FlowState } from "../shared/flows";
import { block, QUESTION, testReviewReply } from "./support/fake-job";
import { bad, failing, OK, world } from "./support/flow-world";

/** What the Critic weighs in a draft of L1; wording and the order of files, tests and covers weigh nothing. */
type Surface = "base" | "files" | "tests" | "rules";
interface Draft {
  surface: Surface;
  wording?: boolean;
  reordered?: boolean;
}
const DRAFTS: Draft[] = (["base", "files", "tests", "rules"] as const).flatMap((surface) =>
  [false, true].flatMap((wording) => [false, true].map((reordered) => ({ surface, wording, reordered }))),
);
const BLOCKED_CHANGES: Array<{ change: string; second: Draft; productive: number }> = [
  { change: "identical", second: { surface: "base" }, productive: 0 },
  { change: "only the wording", second: { surface: "base", wording: true }, productive: 0 },
  { change: "only the order of files, tests and covers", second: { surface: "base", reordered: true }, productive: 0 },
  { change: "a rule", second: { surface: "rules" }, productive: 1 },
  { change: "only the tests", second: { surface: "tests" }, productive: 1 },
  { change: "only the files", second: { surface: "files" }, productive: 1 },
];

function contractOf({ surface, wording = false, reordered = false }: Draft) {
  const files = surface === "files" ? ["src/L1.ts", "src/L1.extra.ts"] : ["src/L1.ts", "src/L1.helper.ts"];
  const tests =
    surface === "tests"
      ? [
          { selector: "tests/L1.test.ts", covers: ["R1"] },
          { selector: "tests/L1.more.test.ts", covers: ["R2"] },
        ]
      : [{ selector: "tests/L1.test.ts", covers: ["R1", "R2"] }];
  return {
    answer: wording ? "answer L1, reworded" : "answer L1",
    rules: [
      { id: "R1", text: surface === "rules" ? "rule, now pinned" : "rule" },
      { id: "R2", text: "second rule" },
    ],
    files: reordered ? [...files].reverse() : files,
    tests: reordered ? tests.map(({ selector, covers }) => ({ selector, covers: [...covers].reverse() })).reverse() : tests,
  };
}

const blocking = block("ade_contract_review", { summary: "R1 is not covered", concerns: [{ text: "rule unchecked", where: "R1" }] });
const agreeing = block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });

describe("a job of flows", () => {
  it("debates, codes, tests together and finishes with the final tests", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    await w.start();
    expect(w.board.final).toMatchObject({ status: "passed", round: 1, steps: [{ status: "passed" }, { status: "passed" }] });
    expect(w.board.batches).toMatchObject([{ flowIds: ["L1", "L2"], failedIds: [] }]);
    expect(w.events.slice(-2)).toEqual(["unit", "e2e"]);
    expect(w.run.executions.map(({ status }) => status)).toEqual(["completed", "completed"]);
    expect(w.flow("L1")).toMatchObject({ holdsFiles: false, commits: [{ sha: "abcdef0123" }] });
  });

  it("codes a shared file only after the tests of the flow before it passed", async () => {
    const files = ["src/shared.ts"];
    const w = world([{ id: "L1", files }, { id: "L2", files }]);
    await w.start();
    expect(w.events.indexOf("executor:L2")).toBeGreaterThan(w.events.indexOf("commit L1"));
  });

  it("sends only the failed flow back and tests the others again without it", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    failing(w, "L1", 1);
    const prompts: string[] = [];
    const propose = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      if (turn.flowId === "L1") prompts.push(prompt);
      return propose(turn, prompt);
    };
    await w.start();
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.count("proposer:L1")).toBe(2);
    expect(prompts[1]).toContain("FAIL tests/L1.test.ts > rule");
    expect(w.count("aside L1")).toBe(1);
    expect(w.count("aside L2")).toBe(0);
    expect(w.board.batches[0]).toMatchObject({ failedIds: ["L1"] });
    expect(w.events).toContain("vitest tests/L2.test.ts");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 1 });
    expect(w.board.final?.status).toBe("passed");
  });

  it("records a deterministic payoff score per flow", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    failing(w, "L1", 1);
    await w.start();
    expect(w.flow("L1").score).toMatchObject({ value: 52 });
    expect(w.flow("L1").score!.parts.map(({ id }) => id)).toEqual(["contract-pass", "returns", "guarded-bugs", "final"]);
    expect(w.flow("L2").score).toMatchObject({ value: 60 });
  });

  it("makes a critic that agrees without evidence name what it checked", async () => {
    const w = world([{ id: "L1" }]);
    w.reply.critic = () => block("ade_contract_review", { summary: "fine", concerns: [] });
    await w.start();
    expect(w.count("critic:L1")).toBe(2);
    expect(w.flow("L1").consensusStrikes).toBe(1);
    expect(w.flow("L1").phase).toBe("passed");
  });

  it("accepts the evidence on the second review without a strike", async () => {
    const w = world([{ id: "L1" }]);
    let reviews = 0;
    w.reply.critic = ({ flowId }) =>
      block("ade_contract_review", flowId === "L1" && ++reviews === 1 ? { summary: "fine", concerns: [] } : { summary: "R1 covered by tests/L1.test.ts", concerns: [] });
    await w.start();
    expect(w.count("critic:L1")).toBe(2);
    expect(w.flow("L1").consensusStrikes).toBe(0);
  });

  it.each(BLOCKED_CHANGES)("scores a blocking finding by whether the next draft changes the contract: $change", async ({ second, productive }) => {
    const w = world([{ id: "L1" }]);
    let reviews = 0;
    w.reply.critic = ({ flowId }) => (flowId === "L1" && ++reviews === 1 ? blocking : agreeing);
    const drafts = [contractOf({ surface: "base" }), contractOf(second)];
    const propose = w.reply.proposer!;
    let l1Drafts = 0;
    w.reply.proposer = (turn, prompt) => (turn.flowId === "L1" ? block("ade_contract", drafts[l1Drafts++]!) : propose(turn, prompt));
    await w.start();
    expect(w.flow("L1")).toMatchObject({ blockingFindings: 1, productiveFindings: productive, phase: "passed" });
  });

  it("counts every productive round of a contract that goes back and forth", async () => {
    // Hard, so that a second blocking finding is still debated rather than put to a person.
    const w = world([{ id: "L1" }], { board: { flows: [{ ...newFlow("L1", "2026-01-01T00:00:00Z"), difficulty: "hard" }] } });
    let reviews = 0;
    w.reply.critic = () => (++reviews <= 2 ? blocking : agreeing);
    const drafts = [contractOf({ surface: "base" }), contractOf({ surface: "rules" }), contractOf({ surface: "base" })];
    const propose = w.reply.proposer!;
    let l1Drafts = 0;
    w.reply.proposer = (turn, prompt) => (turn.flowId === "L1" ? block("ade_contract", drafts[l1Drafts++]!) : propose(turn, prompt));
    await w.start();
    expect(w.flow("L1")).toMatchObject({ blockingFindings: 2, productiveFindings: 2, phase: "passed" });
  });

  it("scores each blocking finding at most once, and only when the next draft differs from the one criticized", async () => {
    let state = 20261227;
    const pick = (n: number) => {
      state = (state * 16807) % 2147483647;
      return state % n;
    };
    for (let round = 0; round < 40; round++) {
      const blocks = pick(4);
      const sequence = Array.from({ length: blocks + 1 }, () => DRAFTS[pick(DRAFTS.length)]!);
      const w = world([{ id: "L1" }], { board: { flows: [{ ...newFlow("L1", "2026-01-01T00:00:00Z"), difficulty: "hard" }] } });
      let reviews = 0;
      w.reply.critic = () => (reviews++ < blocks ? blocking : agreeing);
      const propose = w.reply.proposer!;
      const seen: Array<{ productiveFindings: number; pending: boolean }> = [];
      let drafts = 0;
      w.reply.proposer = (turn, prompt) => {
        if (turn.flowId !== "L1") return propose(turn, prompt);
        const flow = w.flow("L1");
        seen.push({ productiveFindings: flow.productiveFindings, pending: flow.pendingFindingKey !== undefined });
        return block("ade_contract", contractOf(sequence[drafts++]!));
      };
      await w.start();
      // Draft i answers a blocking finding on draft i-1; it is productive when the surface the Critic weighs changed.
      const productiveBefore = (count: number) => sequence.slice(1, count).filter((draft, i) => draft.surface !== sequence[i]!.surface).length;
      expect(seen).toEqual(Array.from({ length: blocks + 1 }, (_, count) => ({ productiveFindings: productiveBefore(count), pending: count > 0 })));
      expect(w.flow("L1")).toMatchObject({ blockingFindings: blocks, productiveFindings: productiveBefore(blocks + 1), phase: "passed" });
      expect(w.flow("L1").pendingFindingKey).toBeUndefined();
    }
  });

  it.each([
    { change: "a rule", relock: { rules: [{ id: "R1", text: "rule, now aligned" }], files: ["src/L1.ts"] }, hits: 1, misses: 0 },
    { change: "only its files", relock: { rules: [{ id: "R1", text: "rule" }], files: ["src/L1.extra.ts"] }, hits: 0, misses: 1 },
  ])("judges a reopen claim by whether the other contract changed: $change", async ({ relock, hits, misses }) => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let reopened = false;
    let l1Drafts = 0;
    const propose = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      if (turn.flowId === "L1" && ++l1Drafts === 2) {
        return block("ade_contract", { answer: "answer L1", ...relock, tests: [{ selector: "tests/L1.test.ts", covers: ["R1"] }] });
      }
      return propose(turn, prompt);
    };
    w.reply.critic = async ({ flowId }) => {
      if (flowId !== "L2" || reopened) return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
      while (w.flow("L1").version === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      reopened = true;
      return block("ade_contract_review", { concerns: [], reopen: [{ id: "L1", reason: "other status code" }] });
    };
    await w.start();
    expect(w.flow("L2")).toMatchObject({ reopenHits: hits, reopenMisses: misses });
    expect(w.flow("L1").version).toBe(2);
    expect(w.board.final?.status).toBe("passed");
  });

  it("tests one by one when the output names nobody", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "vitest" || !argv.includes("tests/L2.test.ts") || !broken) return OK;
      if (argv.length === 2) broken = false;
      return bad("something failed");
    };
    await w.start();
    expect(w.flow("L1").returns).toBe(0);
    expect(w.flow("L2").returns).toBe(1);
  });

  it("asks the person when the same failure keeps coming, lets the others go on and continues with the answer", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    failing(w, "L1", 3);
    w.deps.ask = (id, question) => {
      w.asked.push(id);
      expect(question.text).toBe("Cùng một lỗi lặp lại 3 lần (Test contract lỗi). Làm tiếp thế nào?");
      expect(question.options.map(({ answer }) => answer)).toContain(question.recommended);
      expect(question.details).toContain("FAIL tests/L1.test.ts > rule");
      setTimeout(() => w.answers.set(id, "use the old rule"), 20);
    };
    await w.start();
    expect(w.asked).toEqual(["L1"]);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.events).toContain("idle");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.flow("L1").answers[0]).toContain("use the old rule");
  });

  it("goes on by itself while the failures change, but not for ever", async () => {
    const w = world([{ id: "L1" }]);
    let runs = 0;
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    w.command.run = (argv) => (argv[0] === "vitest" ? bad(`FAIL tests/L1.test.ts > ${names[runs++]} took ${runs} ms`) : OK);
    const controller = new AbortController();
    w.deps.ask = (_id, question) => {
      expect(question.text).toContain("Đã sửa 8 lần");
      controller.abort();
    };
    await expect(w.start({ signal: controller.signal })).rejects.toThrow("canceled");
    expect(runs).toBe(9);
  });

  it("does not blame a flow for tests that hang", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let hung = false;
    const prompts: string[] = [];
    const propose = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      prompts.push(prompt);
      return propose(turn, prompt);
    };
    w.command.run = (argv) => {
      if (argv[0] !== "vitest" || !argv.includes("tests/L1.test.ts") || hung) return OK;
      hung = argv.length === 2;
      return { ...bad("error: vitest hung"), stalled: true };
    };
    await w.start();
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(prompts.at(-1)).toContain("The contract tests hung");
  });

  it("lets the tests decide when a coder only objects to the read-only model", async () => {
    const w = world([{ id: "L1" }]);
    w.reply.executor = () => block("ade_code", { contractProblem: "formal/flows/L1/ is read-only" });
    await w.start();
    expect(w.count("proposer:L1")).toBe(1);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0, remarks: ["formal/flows/L1/ is read-only"] });
  });

  it("goes on when every flow waits for another one", async () => {
    // ADE lost the means to put code aside after L2 was coded: L2 holds the file of L1, and L1 has to be coded before L2 is tested.
    const now = "2026-01-01T00:00:00Z";
    const contract = { answer: "a", inputs: [], outputs: [], errors: [], rules: [], files: ["src/a.ts"], tests: [{ selector: "tests/x.test.ts", covers: [] }], untestedBugs: [], reuse: [] };
    const w = world([{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }], {
      checkpoints: false,
      board: {
        setupDone: true,
        checkpoints: false,
        flows: [
          { ...newFlow("L1", now), phase: "ready", version: 1, contract },
          { ...newFlow("L2", now), phase: "queued", holdsFiles: true, version: 1, contract },
        ] as FlowState[],
      },
    });
    await w.start();
    expect(w.events.filter((event) => /^executor:L\d$/.test(event))).toEqual(["executor:L1"]);
    expect(w.board).toMatchObject({ unblocked: 1, final: { status: "passed" } });
  });

  it("returns a flow the final tests blame, then runs all of them again", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "unit" || !broken) return OK;
      broken = false;
      return bad("FAIL old.test.ts");
    };
    w.reply.reviewer = (_turn, prompt) => {
      expect(prompt).toContain("FAIL old.test.ts");
      return block("ade_assign", { flows: [{ id: "L2", reason: "breaks old.test.ts", evidence: "FAIL old.test.ts", root: true }], open: [] });
    };
    await w.start();
    expect(w.count("proposer:L1")).toBe(1);
    expect(w.count("proposer:L2")).toBe(2);
    expect(w.count("e2e")).toBe(2);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
    expect(w.board.finalRounds).toEqual([{ round: 1, at: expect.any(String), returned: ["L2"] }]);
  });

  it("does not start the full end-to-end tests while something is red, and repeats only the red part first", async () => {
    const w = world([{ id: "L1" }]);
    const step = (name: string, argv: string[], more = {}) => ({ name, argv, cwd: "", timeoutMinutes: 15, kind: "e2e" as const, ...more });
    w.board.checks.final = [
      { ...step("unit", ["unit"]), kind: "unit" },
      step("sample A", ["e2e", "A", "--only", "1"]),
      step("sample B", ["e2e", "B", "--only", "1"]),
      step("full A", ["e2e", "A"], { retryArgs: ["--red"] }),
      step("full B", ["e2e", "B"]),
    ];
    const red = ["e2e A --only 1", "e2e A"];
    const rounds: string[][] = [];
    w.command.run = (argv) => {
      const command = argv.join(" ");
      if (command === "unit") rounds.push([]);
      if (/^(unit|e2e)/.test(command)) rounds.at(-1)?.push(command);
      if (red[0] !== command) return OK;
      red.shift();
      return bad(`FAIL ${command}`);
    };
    w.reply.reviewer = (_turn, prompt) =>
      block("ade_assign", { flows: [{ id: "L1", reason: "broken", evidence: /FAIL e2e A.*/.exec(prompt)![0], root: true }], open: [] });
    await w.start();
    const samples = ["unit", "e2e A --only 1", "e2e B --only 1"];
    // Red sample: no full run. Red full A: full B waits. Then the red part of A, all of A, all of B.
    expect(rounds).toEqual([samples, [...samples, "e2e A"], [...samples, "e2e A --red", "e2e A", "e2e B"]]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 3 });
  });

  it("runs every end-to-end command after a failure when the job has no sample", async () => {
    const w = world([{ id: "L1" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "unit" || !broken) return OK;
      broken = false;
      return bad("FAIL unit");
    };
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "broken", evidence: "FAIL unit", root: true }], open: [] });
    await w.start();
    expect(w.count("e2e")).toBe(2);
  });

  it("keeps a test for every bug it fixed, from the contract tests, the final tests and the person", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    const prompts: string[] = [];
    const propose = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      if (turn.flowId === "L1") prompts.push(prompt);
      return propose(turn, prompt);
    };
    let contractBroken = true;
    let finalBroken = true;
    w.command.run = (argv) => {
      if (contractBroken && argv.includes("tests/L1.test.ts")) {
        contractBroken = false;
        return bad("FAIL tests/L1.test.ts > rejects another unit");
      }
      if (finalBroken && argv[0] === "unit") {
        finalBroken = false;
        return bad("FAIL old.test.ts");
      }
      return OK;
    };
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "breaks old.test.ts", evidence: "FAIL old.test.ts", root: true }], open: [] });
    await w.start();
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "keeps the old permission" }], open: [] });
    await w.start({ revisionNote: "still wrong" });
    expect(w.asked).toEqual([]);
    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toContain("- BUG-1: FAIL tests/L1.test.ts > rejects another unit");
    expect(prompts[2]).toContain("- BUG-1 (fixed, tested by tests/L1.test.ts)");
    expect(w.flow("L1").bugs.map(({ text, tests, fixedAt }) => [text, tests, Boolean(fixedAt)])).toEqual(
      ["FAIL tests/L1.test.ts > rejects another unit", "breaks old.test.ts", "keeps the old permission"].map((text) => [text, ["tests/L1.test.ts"], true]),
    );
    expect(w.flow("L2").bugs).toEqual([]);
  });

  it("does not take code that does not compile for a bug", async () => {
    const w = world([{ id: "L1" }]);
    let runs = 0;
    w.command.run = (argv) => {
      runs += 1;
      if (argv[0] === "tsc" && runs === 2) return bad("tests/L1.test.ts(3,1): error TS2304: no such name");
      if (argv[0] === "vitest" && runs === 4) return bad("[ERROR] COMPILATION ERROR :\n[ERROR] tests/L1.test.ts cannot find symbol");
      return OK;
    };
    await w.start();
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 2, bugs: [] });
  });

  it("goes on when the agents give no test for a bug", async () => {
    const w = world([{ id: "L1" }]);
    failing(w, "L1", 1);
    w.reply.proposer = () => block("ade_contract", { answer: "a", files: ["src/L1.ts"], tests: [{ selector: "tests/L1.test.ts", covers: [] }] });
    await w.start();
    expect(w.asked).toEqual([]);
    expect(w.count("proposer:L1")).toBe(3);
    expect(w.flow("L1").bugs).toMatchObject([{ tests: [], fixedAt: expect.any(String) }]);
  });

  it("leaves failures no flow caused to the person", async () => {
    const w = world([{ id: "L1" }]);
    w.command.run = (argv) => (argv[0] === "e2e" ? bad("port in use") : OK);
    await w.start();
    expect(w.board.final).toMatchObject({ status: "failed", open: ["nobody"] });
    expect(w.count("e2e")).toBe(1);
  });

  it("puts a flow aside whose extra file is busy, and finishes it later", async () => {
    const w = world([{ id: "L1", files: ["src/a.ts"] }, { id: "L2", files: ["src/b.ts"] }]);
    let asked = false;
    w.reply.executor = async ({ flowId }) => {
      if (flowId === "L1") await new Promise((resolve) => setTimeout(resolve, 20));
      if (flowId !== "L2" || asked) return "done";
      asked = true;
      return block("ade_code", { needFiles: ["src/a.ts"] });
    };
    await w.start();
    expect(w.count("aside L2")).toBe(1);
    expect(w.events.lastIndexOf("executor:L2")).toBeGreaterThan(w.events.indexOf("commit L1"));
    expect(w.flow("L2").contract?.files).toEqual(["src/b.ts", "src/a.ts"]);
    expect(w.flow("L2").phase).toBe("passed");
  });

  it("tests a flow again when a contract it builds on changed", async () => {
    const w = world([{ id: "L1" }, { id: "L2", dependsOn: ["L1"] }, { id: "L3" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "unit" || !broken) return OK;
      broken = false;
      return bad("FAIL unit suite: old rule broke");
    };
    w.reply.reviewer = () =>
      block("ade_assign", { flows: [{ id: "L1", reason: "wrong rule", evidence: "FAIL unit suite: old rule broke", root: true }], open: [] });
    const propose = w.reply.proposer!;
    w.reply.proposer = async (turn, prompt) => {
      const text = await propose(turn, prompt);
      return turn.flowId === "L1" && !broken ? text.replace('"rule"', '"other rule"') : text;
    };
    await w.start();
    const tested = (id: string) => w.board.batches.filter(({ flowIds }) => flowIds.includes(id)).length;
    expect([tested("L1"), tested("L2"), tested("L3")]).toEqual([2, 2, 1]);
    expect(w.count("executor:L2")).toBe(1);
  });

  it("reopens a locked contract that contradicts another flow", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let reopened = false;
    w.reply.critic = async ({ flowId }) => {
      if (flowId !== "L2" || reopened) return block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
      while (w.flow("L1").version === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      reopened = true;
      return block("ade_contract_review", { concerns: [], reopen: [{ id: "L1", reason: "other status code" }] });
    };
    await w.start();
    expect(w.flow("L1").version).toBe(2);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.count("critic:L2")).toBe(2);
    expect(w.board.final?.status).toBe("passed");
  });

  it("goes on when a coded flow blocks the one it builds on", async () => {
    // As stored by a version that let L10 code first: it holds the file L3 needs, and breaks the tests of L1.
    const now = "2026-01-01T00:00:00Z";
    const contract = { answer: "a", inputs: [], outputs: [], errors: [], rules: [], files: ["src/shared.ts"], tests: [{ selector: "tests/x.test.ts", covers: [] }], untestedBugs: [], reuse: [] };
    const w = world([{ id: "L1" }, { id: "L3", files: ["src/shared.ts"] }, { id: "L10", files: ["src/shared.ts"], dependsOn: ["L3"] }], {
      board: {
        setupDone: true,
        flows: [
          { ...newFlow("L1", now), phase: "queued", holdsFiles: true, version: 1, contract: { ...contract, files: ["src/L1.ts"] }, blockedBy: ["L10"] },
          { ...newFlow("L3", now), phase: "ready", version: 1, contract },
          { ...newFlow("L10", now), phase: "queued", holdsFiles: true, version: 1, contract },
        ] as FlowState[],
      },
    });
    await w.start();
    // L1 and L3 are independent, so the order of their commits is not fixed.
    const steps = w.events.filter((event) => /^(aside|commit|executor:L\d+$)/.test(event));
    expect(steps.filter((event) => event !== "commit L1")).toEqual(["aside L10", "executor:L3", "commit L3", "executor:L10", "commit L10"]);
    expect(steps.filter((event) => event === "commit L1")).toHaveLength(1);
    expect(steps.indexOf("commit L1")).toBeGreaterThan(steps.indexOf("aside L10"));
  });

  it("finishes whatever flows build on each other, share files and break each other's build", async () => {
    let seed = Number(process.env.ADE_FLOW_SEED ?? 7);
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < Number(process.env.ADE_FLOW_ROUNDS ?? 60); round += 1) {
      const jobs = Array.from({ length: 6 }, (_, index) => ({
        id: `L${index}`,
        files: [...new Set([`src/L${index}.ts`, `src/s${random(4)}.ts`])],
        dependsOn: Array.from({ length: index }, (_, before) => `L${before}`).filter(() => random(3) === 0),
      })).sort(() => random(3) - 1);
      const w = world(jobs, { checkpoints: random(4) > 0 });
      const uncoded = (id: string): boolean =>
        jobs.find((job) => job.id === id)!.dependsOn.some((base) => !isCoded(w.flow(base)) || uncoded(base));
      const returns = new Map(jobs.map(({ id }) => [id, random(3)]));
      let runs = 0;
      w.command.run = (argv) => {
        if ((runs += 1) > 400) throw new Error("The same tests run forever.");
        // Code that uses what does not exist yet does not compile, for anyone in the folder.
        const broken = w.board.flows.find((flow) => flow.holdsFiles && uncoded(flow.id));
        if (argv[0] === "tsc" && broken) return bad(`src/${broken.id}.ts: error TS2304`);
        const guilty = argv[0] === "vitest" && jobs.find(({ id }) => argv.includes(`tests/${id}.test.ts`) && returns.get(id)! > 0);
        if (!guilty) return OK;
        returns.set(guilty.id, returns.get(guilty.id)! - 1);
        return bad(`FAIL tests/${guilty.id}.test.ts > rule`);
      };
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 5000);
      const done = w.start({ signal: stop.signal }).finally(() => clearTimeout(timer));
      await done.catch((error: unknown) => {
        throw new Error(`round ${round}: ${String(error)} ${JSON.stringify(jobs)} ${w.events.slice(-30).join(" | ")}`, { cause: error });
      });
      expect(w.board.flows.map(({ phase }) => phase), `round ${round}: ${JSON.stringify(jobs)}`).toEqual(jobs.map(() => "passed"));
    }
  }, 60_000);

  it("ignores build errors that were there before the job", async () => {
    const w = world([{ id: "L1" }]);
    w.command.run = (argv) => (argv[0] === "tsc" ? bad("src/old.ts(3,1): error TS1: old") : OK);
    await w.start();
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
  });

  it("keeps the files of a failed flow locked where nothing may be undone", async () => {
    const files = ["src/shared.ts"];
    const w = world([{ id: "L1", files }, { id: "L2", files }], { checkpoints: false });
    failing(w, "L1", 1);
    await w.start();
    expect(w.events.indexOf("executor:L2")).toBeGreaterThan(w.events.lastIndexOf("executor:L1 end"));
    expect(w.board.final?.status).toBe("passed");
  });

  it("goes on where a restart cut it off", async () => {
    const first = world([{ id: "L1" }, { id: "L2" }, { id: "L3" }]);
    await first.start();
    const board = structuredClone(first.board);
    delete board.final;
    Object.assign(board.flows[1]!, { phase: "coding", holdsFiles: true });
    Object.assign(board.flows[2]!, { phase: "testing", holdsFiles: true });
    const w = world([{ id: "L1" }, { id: "L2" }, { id: "L3" }], { board });
    await w.start();
    expect(w.events.filter((event) => /^(proposer|critic|executor):\w+$/.test(event))).toEqual(["executor:L2"]);
    expect(w.board.final?.status).toBe("passed");
  });

  it("turns a person's note into work for a flow and a new flow", async () => {
    const first = world([{ id: "L1" }, { id: "L2" }]);
    await first.start();
    const w = world([{ id: "L1" }, { id: "L2" }], { board: structuredClone(first.board) });
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L2", reason: "blue" }], open: [], newFlow: "Add an export?" });
    await w.start({ revisionNote: "make it blue and add an export" });
    expect(w.count("proposer:L1")).toBe(0);
    expect(w.flow("L2")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.flow("L3").phase).toBe("passed");
    expect(w.run.executions).toHaveLength(3);
    expect(w.board.checks.groups[0]!.flows).toContain("L3");
    expect(w.board.final).toMatchObject({ status: "passed", round: 1 });
  });

  it("asks about a flow whose agent broke down and stops when canceled", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    w.reply.executor = ({ flowId }) => {
      if (flowId === "L1") throw new Error("agent crashed");
      return "done";
    };
    const controller = new AbortController();
    w.deps.ask = (id) => {
      w.asked.push(id);
      setTimeout(() => controller.abort(), 30);
    };
    await expect(w.start({ signal: controller.signal })).rejects.toThrow("canceled");
    expect(w.asked).toEqual(["L1"]);
    expect(w.flow("L2").phase).toBe("passed");
  });

  it("stops before anybody codes when a check command does not exist", async () => {
    const w = world([{ id: "L1" }]);
    w.board.checks.final[1]!.argv = ["missing"];
    await expect(w.start()).rejects.toThrow('không có chương trình của lệnh kiểm tra "e2e"');
    expect(w.count("executor:L1")).toBe(0);
  });
});

describe("directions of the person while the job runs", () => {
  const say = (w: ReturnType<typeof world>, text: string, flowId?: string) => {
    w.run.directives = [...(w.run.directives ?? []), { id: `dir${w.run.directives?.length ?? 0}`, at: "2026-01-01T00:00:00Z", text, ...(flowId ? { flowId } : {}) }];
  };
  const promptsOf = (w: ReturnType<typeof world>) => {
    const prompts: { id: string; role: string; text: string }[] = [];
    for (const role of ["proposer", "critic", "executor"]) {
      const usual = w.reply[role]!;
      w.reply[role] = (turn, text) => {
        prompts.push({ id: turn.flowId!, role, text });
        return usual(turn, text);
      };
    }
    return prompts;
  };

  it("stops the coder of the flow it is for and sends the flow back, without counting it", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    const prompts = promptsOf(w);
    const code = w.reply.executor!;
    let said = false;
    w.reply.executor = async (turn, prompt) => {
      if (turn.flowId === "L1" && !said) {
        said = true;
        say(w, "Only managers", "L1");
        return new Promise<string>(() => {});
      }
      return code(turn, prompt);
    };
    await w.start();
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.count("executor:L1 stopped")).toBe(1);
    expect(w.count("aside L1")).toBe(1);
    expect(w.asked).toEqual([]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(prompts.filter(({ id, role }) => id === "L1" && role === "proposer").at(-1)!.text).toContain("Only managers");
    expect(prompts.some(({ id, text }) => id === "L2" && text.includes("Only managers"))).toBe(false);
    expect(w.run.directives![0]).toMatchObject({ outcome: "L1 làm lại theo chỉ đạo.", appliedAt: expect.any(String) });
  });

  it("asks which flows go against a direction for the whole job, and tells everybody", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }, { id: "L3", dependsOn: ["L2"] }]);
    const prompts = promptsOf(w);
    w.reply.reviewer = (_turn, prompt) => {
      expect(prompt).toContain("No vehicles");
      return block("ade_assign", { flows: [{ id: "L2", reason: "handles vehicles" }], open: [], newFlow: "Hide the menu?" });
    };
    say(w, "No vehicles");
    await w.start();
    expect(w.count("reviewer:job")).toBe(1);
    expect(w.run.directives![0]!.outcome).toBe("L2 làm lại. Thêm luồng L4.");
    expect(w.flow("L4").phase).toBe("passed");
    expect(prompts.filter(({ role }) => role === "executor").every(({ text }) => text.includes("No vehicles"))).toBe(true);
    expect(w.board.final?.status).toBe("passed");
  });

  it("takes a direction as the answer of a flow that asks", async () => {
    const w = world([{ id: "L1" }], {});
    failing(w, "L1", 3);
    w.deps.ask = () => setTimeout(() => say(w, "Use the old rule", "L1"), 10);
    await w.start();
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.flow("L1").answers[0]).toContain("Use the old rule");
  });

  /** `program` never ends by itself the first time; the person speaks then. */
  const speakDuring = (w: ReturnType<typeof world>, program: string, speak: () => void) => {
    let said = false;
    w.command.run = (argv) => {
      if (argv[0] !== program || said) return OK;
      said = true;
      speak();
      return new Promise<CommandResult>(() => {});
    };
  };

  it("stops the final tests for a flow that goes back, and starts them again afterwards", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    speakDuring(w, "e2e", () => say(w, "Blue", "L2"));
    await w.start();
    expect(w.count("e2e stopped")).toBe(1);
    expect(w.count("proposer:L2")).toBe(2);
    expect(w.count("unit")).toBe(2);
    expect(w.count("e2e")).toBe(2);
    expect(w.board.final).toMatchObject({ status: "passed", round: 1 });
  });

  it("stops the final tests when the whole job is directed and a flow goes against it", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "red" }], open: [] });
    speakDuring(w, "e2e", () => say(w, "Blue"));
    await w.start();
    expect(w.count("e2e stopped")).toBe(1);
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.board.final?.status).toBe("passed");
  });

  it("runs what the person asks for at once, reports it and goes on with the final tests", async () => {
    const w = world([{ id: "L1" }]);
    const prompts: string[] = [];
    w.reply.reviewer = (_turn, prompt) => {
      prompts.push(prompt);
      return block("ade_assign", prompts.length === 1 ? { flows: [], open: [], run: ["unit"] } : { flows: [], open: ["Thiếu biến DB_URL."] });
    };
    let units = 0;
    let said = false;
    w.command.run = (argv) => {
      if (argv[0] === "unit") return (units += 1) === 2 ? bad("DB_URL is not set") : OK;
      if (argv[0] !== "e2e" || said) return OK;
      said = true;
      say(w, "Run unit again and report");
      return new Promise<CommandResult>(() => {});
    };
    await w.start();
    expect(prompts[1]).toContain("DB_URL is not set");
    expect(w.run.directives![0]!.outcome).toBe("unit: lỗi. Thiếu biến DB_URL.");
    // The step that had passed is not run a third time.
    expect(w.events.filter((event) => /^(unit|e2e)/.test(event))).toEqual(["unit", "e2e", "e2e stopped", "unit", "e2e"]);
    expect(w.count("proposer:L1")).toBe(1);
    expect(w.board.final).toMatchObject({ status: "passed", round: 1, steps: [{ status: "passed" }, { status: "passed" }] });
  });

  it("stops a shared test run and tests the other flow again", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    speakDuring(w, "vitest", () => say(w, "Blue", "L1"));
    await w.start();
    expect(w.events.filter((event) => event.endsWith("stopped"))).toEqual(["vitest tests/L1.test.ts tests/L2.test.ts stopped"]);
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.board.batches.every(({ finishedAt }) => finishedAt)).toBe(true);
    expect(w.board.batches.flatMap(({ failedIds }) => failedIds)).toEqual([]);
    expect(w.board.final?.status).toBe("passed");
  });

  it("starts a contract over that is being written", async () => {
    const w = world([{ id: "L1" }]);
    const prompts = promptsOf(w);
    const propose = w.reply.proposer!;
    let said = false;
    w.reply.proposer = (turn, prompt) => {
      if (said) return propose(turn, prompt);
      said = true;
      say(w, "Only managers", "L1");
      return new Promise<string>(() => {});
    };
    await w.start();
    expect(w.count("proposer:L1 stopped")).toBe(1);
    expect(w.count("proposer:L1")).toBe(2);
    expect(prompts.find(({ role }) => role === "proposer")!.text).toContain("Only managers");
  });

  it("does not wait for a free agent", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    const propose = w.reply.proposer!;
    let free = () => {};
    let said = false;
    w.reply.proposer = async (turn, prompt) => {
      if (!said) {
        said = true;
        say(w, "No vehicles");
        await new Promise<void>((resolve) => (free = resolve));
      }
      return propose(turn, prompt);
    };
    w.reply.reviewer = () => {
      free();
      return block("ade_assign", { flows: [], open: ["Đã đúng sẵn."] });
    };
    await w.start({ maxAgents: 1 });
    expect(w.events.indexOf("reviewer:job end")).toBeLessThan(w.events.indexOf("proposer:L1 end"));
    expect(w.board.final?.status).toBe("passed");
  });

  it("ends everything when the job is canceled", async () => {
    const w = world([{ id: "L1" }]);
    const job = new AbortController();
    w.reply.executor = () => {
      job.abort();
      return new Promise<string>(() => {});
    };
    await expect(w.start({ signal: job.signal })).rejects.toThrow("Run canceled.");
    expect(w.count("executor:L1 stopped")).toBe(1);
    expect(w.asked).toEqual([]);
  });

  it("keeps the finished result when nothing goes against it", async () => {
    const w = world([{ id: "L1" }]);
    w.reply.reviewer = () => block("ade_assign", { flows: [], open: ["Đã đúng sẵn."] });
    let said = false;
    w.command.run = (argv) => {
      if (argv[0] === "e2e" && !said) {
        said = true;
        say(w, "No vehicles");
      }
      return OK;
    };
    await w.start();
    expect(w.count("e2e")).toBe(1);
    expect(w.run.directives![0]!.outcome).toBe("Đã đúng sẵn.");
  });
});

describe("send-backs and the check of the tests", () => {
  const contextOf = (w: ReturnType<typeof world>) =>
    createContext(w.deps, { signal: new AbortController().signal, formal: false, formalDir: "formal", maxAgents: 4 });

  it("records every send-back, also one that does not count and one that asks the person", async () => {
    const w = world([{ id: "L1" }]);
    const ctx = contextOf(w);
    const flow = w.flow("L1");
    flow.weakCaught = 2;
    flow.weakTests = [{ id: "R1", advice: "checks the title only" }];
    flow.testFixes = 1;
    const sent: [why: string, counts: boolean][] = [
      ["the tests failed", true],
      ["the tests hung", false],
      ["the tests failed", true],
      ["the tests failed", true],
      ["the tests failed", true],
    ];
    for (const [why, counts] of sent) {
      const before = w.flow("L1").sendBacks.length;
      await sendBack(ctx, "L1", `evidence: ${why}`, { why, counts, failure: [why] });
      expect(w.flow("L1").sendBacks).toHaveLength(before + 1);
      expect(w.flow("L1").sendBacks.at(-1)).toEqual({ at: expect.any(String), why, counts });
      expect(w.flow("L1").weakCaught).toBe(2);
      expect(w.flow("L1").weakTests).toEqual([]);
      expect(w.flow("L1").testFixes).toBe(0);
    }
    expect(w.flow("L1").phase).toBe("asking");
    expect(w.asked).toEqual(["L1"]);
  });

  it("clears the test fixes when a person answers and keeps the weak tests caught", () => {
    const w = world([{ id: "L1" }]);
    const flow = w.flow("L1");
    flow.weakCaught = 3;
    flow.testFixes = 1;
    flow.weakTests = [{ id: "R1", advice: "checks the title only" }];
    answer(contextOf(w), "L1", "Kiểm cả tiêu đề và nội dung.");
    expect(flow).toMatchObject({ phase: "drafting", testFixes: 0, weakTests: [], weakCaught: 3 });
  });

  it("counts a flow whose tests are checked as reviewing", () => {
    const w = world([{ id: "L1" }]);
    update(contextOf(w), "L1", (flow) => {
      flow.phase = "checking";
    });
    expect(w.flow("L1").phase).toBe("checking");
    expect(w.run.executions.find(({ taskId }) => taskId === "L1")).toMatchObject({ status: "reviewing" });
  });
});

describe("the check of the tests before a flow passes", () => {
  it.each<FlowDifficulty>(["normal", "hard", "very_hard"])("reads the tests of a %s flow before it commits and passes it", async (difficulty) => {
    const w = world([{ id: "L1" }]);
    w.flow("L1").difficulty = difficulty;
    const seen: FlowState["phase"][] = [];
    w.reply["test-review"] = (_turn, prompt) => {
      seen.push(w.flow("L1").phase);
      return testReviewReply(prompt);
    };
    await w.start();
    expect(seen).toEqual(["checking"]);
    expect(w.events.indexOf("test-review:L1")).toBeLessThan(w.events.indexOf("commit L1"));
    expect(w.flow("L1")).toMatchObject({ phase: "passed", commits: [{ sha: "abcdef0123" }] });
  });

  it("goes on where a restart cut off a check: no coding, no tests again, one commit", async () => {
    const first = world([{ id: "L1" }]);
    await first.start();
    const board = structuredClone(first.board);
    delete board.final;
    Object.assign(board.flows[0]!, { phase: "checking", holdsFiles: true, commits: [] });
    const w = world([{ id: "L1" }], { board });
    await w.start();
    expect(w.events.filter((event) => /^(proposer|executor|critic|vitest|tsc)/.test(event))).toEqual([]);
    expect(w.count("test-review:L1")).toBe(1);
    expect(w.count("commit L1")).toBe(1);
    expect(w.board.final?.status).toBe("passed");
  });
});

describe("the fake job of the tests", () => {
  it("lets an agent turn and a command finish without a timer of their own", async () => {
    const w = world([{ id: "L1" }]);
    const signal = new AbortController().signal;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const turn = w.deps.turn({ role: "proposer", flowId: "L1", label: "L1 · Vòng 1", prompt: () => "draft" }, signal);
      expect(vi.getTimerCount()).toBe(0);
      const command = w.deps.command(["vitest", "tests/L1.test.ts"], { cwd: "/work", timeoutMs: 1000, signal });
      expect(vi.getTimerCount()).toBe(0);
      await expect(turn).resolves.toContain("<ade_contract>");
      await expect(command).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the case or the place of a blocking concern", () => {
  const NOW = "2026-01-01T00:00:00Z";
  const OBJECTIONS = [
    { text: "objection alpha", case: { input: "empty list", wrong: "returns 0", right: "returns []" } },
    { text: "objection beta", where: "src/L1.ts" },
    { text: "objection gamma", where: "contract" },
    { text: "objection delta", case: { input: "empty list", wrong: "", right: "returns []" } },
    { text: "objection epsilon" },
    { text: "objection zeta" },
  ];
  /** Only epsilon gets a place when the Critic is asked once. */
  const FIXES = new Map<string, Record<string, string>>([["objection epsilon", { where: "R1" }]]);
  const BLOCKING = new Set(["objection alpha", "objection beta", "objection epsilon"]);
  const INCOMPLETE = new Set(["objection gamma", "objection delta", "objection epsilon", "objection zeta"]);

  it("asks once for the missing case or place, and puts each blocking concern in exactly one place, for every mix", async () => {
    for (let mask = 0; mask < 1 << OBJECTIONS.length; mask++) {
      const chosen = OBJECTIONS.filter((_, index) => (mask >> index) & 1);
      const w = world([{ id: "L1" }]);
      const prompts: string[] = [];
      let reviews = 0;
      let asks = 0;
      w.reply.proposer = (_turn, prompt) => {
        prompts.push(prompt);
        const cases = [...new Set(prompt.match(/CASE-\d+/g) ?? [])];
        return block("ade_contract", {
          answer: "answer L1",
          rules: [{ id: "R1", text: "rule" }],
          files: ["src/L1.ts"],
          tests: [{ selector: "tests/L1.test.ts", covers: ["R1", ...cases] }],
        });
      };
      w.reply.critic = (turn, prompt) => {
        if (turn.label.endsWith("· Ca cụ thể")) {
          asks += 1;
          const fixes = [...prompt.matchAll(/^(\d+)\. (.+)$/gm)].flatMap(([, n, text]) => (FIXES.has(text!) ? [{ n: Number(n), ...FIXES.get(text!) }] : []));
          return block("ade_concern_fix", { concerns: fixes });
        }
        reviews += 1;
        return reviews === 1
          ? block("ade_contract_review", { summary: "R1 is not covered", concerns: chosen })
          : block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] });
      };
      await w.start();
      const flow = w.flow("L1");
      expect({ chosen: chosen.map(({ text }) => text), asks, phase: flow.phase }).toEqual({
        chosen: chosen.map(({ text }) => text),
        asks: chosen.some(({ text }) => INCOMPLETE.has(text)) ? 1 : 0,
        phase: "passed",
      });
      expect(flow.cases).toHaveLength(chosen.some(({ text }) => text === "objection alpha") ? 1 : 0);
      expect(flow.blockingFindings).toBe(chosen.some(({ text }) => BLOCKING.has(text)) ? 1 : 0);
      expect(flow.remarks).toEqual(expect.arrayContaining(flow.softened));
      for (const { text } of chosen) {
        const blocked = prompts.some((prompt) => prompt.includes(text));
        const softened = flow.softened.includes(text);
        expect({ text, blocked, softened }).toEqual({ text, blocked: BLOCKING.has(text), softened: !BLOCKING.has(text) });
      }
    }
  });

  it("asks the Critic once for a missing case or place, and softens the concern when the answer has no block", async () => {
    const w = world([{ id: "L1" }]);
    let asks = 0;
    let reviews = 0;
    w.reply.critic = (turn) => {
      if (turn.label.endsWith("· Ca cụ thể")) {
        asks += 1;
        return "Tôi không chắc, xin lỗi.";
      }
      return reviews++ === 0
        ? block("ade_contract_review", {
            summary: "R1 is not covered",
            concerns: [{ text: "objection plain" }, { text: "objection placed", where: "src/L1.ts" }],
          })
        : agreeing;
    };
    await w.start();
    expect(asks).toBe(1);
    expect(w.asked).toEqual([]);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", softened: ["objection plain"] });
  });

  it("keeps a concern without a case or a place as a remark when the Critic also asks the person", async () => {
    const w = world([{ id: "L1" }]);
    let reviews = 0;
    w.reply.critic = (turn) => {
      if (turn.label.endsWith("· Ca cụ thể")) return block("ade_concern_fix", { concerns: [] });
      return reviews++ === 0
        ? block("ade_contract_review", { summary: "unclear", concerns: [{ text: "objection question" }], businessQuestion: QUESTION })
        : agreeing;
    };
    const stop = new AbortController();
    w.deps.ask = (id) => {
      w.asked.push(id);
      stop.abort();
    };
    await expect(w.start({ signal: stop.signal })).rejects.toThrow("canceled");
    expect(w.asked).toEqual(["L1"]);
    expect(w.flow("L1")).toMatchObject({ phase: "asking", softened: ["objection question"], blockingFindings: 0 });
  });

  it("asks the Proposer again when a case the Critic raised has no test in covers, and passes the case once it has one", async () => {
    const w = world([{ id: "L1" }]);
    const prompts: string[] = [];
    let reviews = 0;
    w.reply.proposer = (_turn, prompt) => {
      prompts.push(prompt);
      const answered = prompt.includes("No test covers CASE-1");
      return block("ade_contract", {
        answer: "answer L1",
        rules: [{ id: "R1", text: "rule" }],
        files: ["src/L1.ts"],
        tests: [{ selector: "tests/L1.test.ts", covers: answered ? ["R1", "CASE-1"] : ["R1"] }],
      });
    };
    w.reply.critic = () =>
      reviews++ === 0
        ? block("ade_contract_review", {
            summary: "R1 is not covered",
            concerns: [{ text: "objection alpha", case: { input: "empty list", wrong: "returns 0", right: "returns []" } }],
          })
        : agreeing;
    await w.start();
    expect(prompts.filter((prompt) => prompt.includes("No test covers CASE-1"))).toHaveLength(1);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", cases: [{ id: "CASE-1" }] });
    expect(w.flow("L1").contract!.tests[0]!.covers).toContain("CASE-1");
  });

  it("tells the Critic that a blocking concern needs a case or a place, in every prompt that asks for one", () => {
    const w = world([{ id: "L1" }]);
    const flow = w.flow("L1");
    const plans = new Map(w.run.tasksPlan.map((plan) => [plan.id, plan] as const));
    const input = { run: w.run, board: w.board, plans, flow, cwd: "/work" };
    for (const prompt of [
      reviewPrompt({ ...input, formal: false, fresh: true }),
      reviewPrompt({ ...input, formal: false, fresh: false }),
      reviewEvidencePrompt(flow),
      concernFixPrompt(flow, [{ n: 1, text: "objection" }]),
    ]) {
      expect(prompt).toContain("For a wrong behaviour give `case`: {input, wrong, right}");
      expect(prompt).toContain("For any other error (a missing file, code that exists already, a clash with a direction or another contract) give `where`");
    }
  });

  it("gives the Proposer every case with its id and results, and leaves the declined ones out of the contract text", () => {
    const w = world([{ id: "L1" }]);
    const flow = w.flow("L1");
    flow.cases.push(
      { id: "CASE-1", at: NOW, input: "empty list", wrong: "returns 0", right: "returns []" },
      { id: "CASE-2", at: NOW, input: "null id", wrong: "throws", right: "409" },
    );
    flow.contract = {
      answer: "answer L1",
      inputs: [],
      outputs: [],
      errors: [],
      rules: [{ id: "R1", text: "rule" }],
      files: ["src/L1.ts"],
      reuse: [],
      tests: [{ selector: "tests/L1.test.ts", covers: ["R1", "CASE-1"] }],
      untestedBugs: [],
      declinedCases: [{ id: "CASE-2", reason: "out of scope" }],
    };
    const input = { run: w.run, board: w.board, plans: new Map(w.run.tasksPlan.map((plan) => [plan.id, plan] as const)), flow, cwd: "/work" };
    for (const prompt of [draftPrompt({ ...input, formal: false }), redraftPrompt(input)]) {
      for (const text of ["CASE-1", "empty list", "returns 0", "returns []", "CASE-2", "null id", "throws", "409", "declinedCases"]) {
        expect(prompt).toContain(text);
      }
    }
    expect(reviewPrompt({ ...input, formal: false, fresh: false })).toContain("declined because: out of scope");
    expect(JSON.parse(contractText(flow)).cases).toEqual([{ id: "CASE-1", input: "empty list", wrong: "returns 0", right: "returns []" }]);
    expect(contractText(flow)).not.toContain("CASE-2");
    expect(contractText(flow)).not.toContain("out of scope");
  });
});
