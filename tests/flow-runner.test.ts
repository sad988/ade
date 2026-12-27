import { describe, expect, it } from "vitest";
import type { FlowDeps, FlowTurn } from "../server/flows/context";
import { createContext, newFlow, runFlows } from "../server/flows/runner";
import type { CommandResult } from "../server/flows/workspace/command";
import type { AdeRun } from "../shared/contracts";
import { type FlowBoard, FlowBoardSchema, type FlowState } from "../shared/flows";

const block = (tag: string, value: unknown) => `<${tag}>${JSON.stringify(value)}</${tag}>`;
const OK: CommandResult = { ok: true, output: "", unavailable: false, durationMs: 1 };
const bad = (output: string): CommandResult => ({ ...OK, ok: false, output });

interface Job {
  id: string;
  files?: string[];
  dependsOn?: string[];
}

/** A job whose agents always agree and whose commands always pass, until a test says otherwise. */
function world(jobs: Job[], options: { board?: Partial<FlowBoard>; checkpoints?: boolean } = {}) {
  const board = FlowBoardSchema.parse({
    checks: {
      groups: [
        {
          id: "unit",
          flows: jobs.map(({ id }) => id),
          build: [{ name: "compile", argv: ["tsc"] }],
          test: { name: "contract", argv: ["vitest", "{tests}"] },
        },
      ],
      final: [
        { name: "unit", argv: ["unit"] },
        { name: "e2e", argv: ["e2e"] },
      ],
    },
    flows: jobs.map(({ id }) => newFlow(id, "2026-01-01T00:00:00Z")),
    ...options.board,
  });
  const run = {
    flows: board,
    tasksPlan: jobs.map(({ id, files, dependsOn }) => ({
      id,
      title: `Question ${id}`,
      description: "",
      targetCwd: "/repo",
      useWorktree: false,
      acceptanceCriteria: [],
      dependsOn: dependsOn ?? [],
      files: files ?? [`src/${id}.ts`],
    })),
    executions: jobs.map(({ id }) => ({ taskId: id, title: id, description: "", targetCwd: "/repo", executionCwd: "/work", status: "pending", reviewCycles: 0 })),
    targets: [{ cwd: "/repo" }],
    goal: "goal",
    config: {},
  } as unknown as AdeRun;

  const events: string[] = [];
  const answers = new Map<string, string>();
  const asked: string[] = [];
  const reply: Record<string, (turn: FlowTurn, prompt: string) => string | Promise<string>> = {
    proposer: ({ flowId }) =>
      block("ade_contract", {
        answer: `answer ${flowId}`,
        rules: [{ id: "R1", text: "rule" }],
        files: jobs.find(({ id }) => id === flowId)?.files ?? [`src/${flowId}.ts`],
        tests: [{ selector: `tests/${flowId}.test.ts`, covers: ["R1", ...board.flows.find(({ id }) => id === flowId)!.bugs.map(({ id }) => id)] }],
      }),
    critic: () => block("ade_contract_review", { summary: "R1 is covered by its test", concerns: [] }),
    executor: () => "done",
    reviewer: () => block("ade_assign", { flows: [], open: ["nobody"] }),
  };
  const command = { run: (_argv: readonly string[]): CommandResult | Promise<CommandResult> => OK };
  /** Like the real ones, agents and commands end when their step is stopped. */
  const untilStopped = async <T>(work: T | Promise<T>, signal: AbortSignal, stopped: () => T): Promise<T> => {
    let stop = () => {};
    const end = new Promise<"stopped">((resolve) => (stop = () => resolve("stopped")));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const first = await Promise.race([Promise.resolve(work).then((value) => ({ value })), end]);
    signal.removeEventListener("abort", stop);
    return first === "stopped" ? stopped() : first.value;
  };
  let clock = 0;
  const deps: FlowDeps = {
    getRun: () => run,
    mutate: (fn) => fn(run),
    log: () => {},
    now: () => new Date((clock += 1000)).toISOString(),
    turn: async (turn, signal) => {
      const name = `${turn.role}:${turn.flowId ?? "job"}`;
      events.push(name);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const text = await untilStopped(reply[turn.role]!(turn, turn.prompt(true)), signal, () => {
        events.push(`${name} stopped`);
        throw new Error("stopped");
      });
      events.push(`${name} end`);
      return text;
    },
    directory: async () => "/work",
    command: async (argv, { signal }) => {
      events.push(argv.join(" "));
      await new Promise((resolve) => setTimeout(resolve, 1));
      return untilStopped(command.run(argv), signal, () => {
        events.push(`${argv.join(" ")} stopped`);
        return bad("killed");
      });
    },
    programExists: async (program) => program !== "missing",
    checkpoints: async () =>
      options.checkpoints === false
        ? null
        : {
            commit: async (_owner, message) => {
              events.push(`commit ${message}`);
              return [{ cwd: "/work", sha: "abcdef0123" }];
            },
            putAside: async (_owner, name) => {
              events.push(`aside ${name.split("-")[0]}`);
              return [`/patches/${name}`];
            },
            bringBack: async () => [],
          },
    formalState: async () => {
      throw new Error("not used");
    },
    prove: async () => [],
    prepareGates: async () => {
      events.push("gates noted");
    },
    qualityGates: async () => [],
    ask: (id) => {
      asked.push(id);
    },
    takeAnswers: (id) => {
      const text = answers.get(id) ?? "";
      answers.delete(id);
      return text;
    },
    whileIdle: (wait) => {
      events.push("idle");
      return wait();
    },
    commitMessage: (id) => id,
  };
  const start = (more: { revisionNote?: string; signal?: AbortSignal; maxAgents?: number } = {}) => {
    const { signal = new AbortController().signal, revisionNote, maxAgents = 4 } = more;
    const ctx = createContext(deps, { signal, formal: false, formalDir: "formal", maxAgents });
    return runFlows(ctx, { revisionNote, answerPollMs: 1 });
  };
  const flow = (id: string): FlowState => board.flows.find((candidate) => candidate.id === id)!;
  const count = (event: string) => events.filter((candidate) => candidate === event).length;
  return { run, board, events, answers, asked, reply, command, deps, start, flow, count };
}

/** The contract tests of `id` fail the first `times` times. */
function failing(w: ReturnType<typeof world>, id: string, times: number, output = `FAIL tests/${id}.test.ts > rule`) {
  let left = times;
  w.command.run = (argv) => {
    if (argv[0] !== "vitest" || !argv.includes(`tests/${id}.test.ts`) || left === 0) return OK;
    left -= 1;
    return bad(output);
  };
}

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

const blocking = block("ade_contract_review", { summary: "R1 is not covered", concerns: [{ text: "rule unchecked" }] });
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
      return block("ade_assign", { flows: [{ id: "L2", reason: "breaks old.test.ts" }], open: [] });
    };
    await w.start();
    expect(w.count("proposer:L1")).toBe(1);
    expect(w.count("proposer:L2")).toBe(2);
    expect(w.count("e2e")).toBe(2);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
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
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "breaks old.test.ts" }], open: [] });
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
      return bad("FAIL");
    };
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "wrong rule" }], open: [] });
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
    expect(w.events.filter((event) => /^(aside|commit|executor:L\d+$)/.test(event))).toEqual([
      "aside L10",
      "executor:L3",
      "commit L3",
      "commit L1",
      "executor:L10",
      "commit L10",
    ]);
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
        jobs.find((job) => job.id === id)!.dependsOn.some((base) => !["queued", "testing", "passed"].includes(w.flow(base).phase) || uncoded(base));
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
