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
        tests: [{ selector: `tests/${flowId}.test.ts`, covers: ["R1"] }],
      }),
    critic: () => block("ade_contract_review", { summary: "fine", concerns: [] }),
    executor: () => "done",
    reviewer: () => block("ade_assign", { flows: [], open: ["nobody"] }),
  };
  const command = { run: (_argv: readonly string[]): CommandResult => OK };
  let clock = 0;
  const deps: FlowDeps = {
    getRun: () => run,
    mutate: (fn) => fn(run),
    log: () => {},
    now: () => new Date((clock += 1000)).toISOString(),
    turn: async (turn) => {
      const name = `${turn.role}:${turn.flowId ?? "job"}`;
      events.push(name);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const text = await reply[turn.role]!(turn, turn.prompt(true));
      events.push(`${name} end`);
      return text;
    },
    directory: async () => "/work",
    command: async (argv) => {
      events.push(argv.join(" "));
      await new Promise((resolve) => setTimeout(resolve, 1));
      return command.run(argv);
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
  const start = (more: { revisionNote?: string; signal?: AbortSignal } = {}) => {
    const { signal = new AbortController().signal, revisionNote } = more;
    const ctx = createContext(deps, { signal, formal: false, formalDir: "formal", maxAgents: 4 });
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

  it("asks the person after two returns, lets the others go on and continues with the answer", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    failing(w, "L1", 3);
    w.deps.ask = (id, question) => {
      w.asked.push(id);
      expect(question).toContain("2 lần");
      setTimeout(() => w.answers.set(id, "use the old rule"), 20);
    };
    await w.start();
    expect(w.asked).toEqual(["L1"]);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.events).toContain("idle");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.flow("L1").answers[0]).toContain("use the old rule");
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
      if (flowId !== "L2" || reopened) return block("ade_contract_review", { concerns: [] });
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
    const contract = { answer: "a", inputs: [], outputs: [], errors: [], rules: [], files: ["src/shared.ts"], tests: [{ selector: "tests/x.test.ts", covers: [] }] };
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
