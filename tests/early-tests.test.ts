import { describe, expect, it } from "vitest";
import type { FlowCheckStep } from "../shared/flows";
import { createContext } from "../server/flows/runner";
import type { CommandResult } from "../server/flows/workspace/command";
import { askPerson } from "../server/flows/context";
import { cutEarly, openEarly, runEarlyTests } from "../server/flows/whole-job/early-tests";
import { block } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

type World = ReturnType<typeof world>;
type Tree = "fake" | "hang" | "none";
interface Options {
  count?: number;
  /** `hang`: the early run's command runs until the run is cut. `none`: no worktree can be made. */
  tree?: Tree;
  /** The final tests fail once with these lines. */
  finalFails?: string;
  /** The flows the reviewer blames for the failed final tests. */
  blame?: readonly { id: string; evidence: string }[];
  /** Runs when the early run's first command starts. */
  whenEarly?: (w: World) => void;
  /** Changes the board before the job starts. */
  prepare?: (w: World) => void;
}
interface Played {
  w: World;
  /** Statuses of the early runs when each early worktree was asked for. */
  seen: string[][];
  calls: { argv: string; cwd: string }[];
  /** Commands at work: early unit runs, final tests, and the most at once of the two. */
  flight: { early: number; final: number; peak: number };
}

const GO_STRAIGHT = "Đi thẳng tới test cuối";
const EPOCH = "1970-01-01T00:00:00.000Z";
const jobOf = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `L${index + 1}` }));
const step = (name: string, argv: string[], kind: FlowCheckStep["kind"] = "unit"): FlowCheckStep => ({ name, argv, cwd: "", timeoutMinutes: 15, kind });
/** A command that ends only when its run is cut, as a real one does. */
const stoppedBy = (signal: AbortSignal) => new Promise<CommandResult>((resolve) => signal.addEventListener("abort", () => resolve(bad("killed")), { once: true }));
const directContext = (w: World, signal = new AbortController().signal) => createContext(w.deps, { signal, formal: false, formalDir: "formal", maxAgents: 1 });

/** A job of flows whose coder for L6 waits until the early run has started: five flows pass before it, and it finishes beside the run. */
async function runJob({ count = 6, tree = "fake", finalFails, blame = [], whenEarly, prepare }: Options = {}): Promise<Played> {
  const w = world(jobOf(count));
  w.board.checks.final = [step("unit", ["final:unit"]), step("e2e", ["final:e2e"], "e2e"), step("it", ["final:it"], "integration")];
  prepare?.(w);
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  w.reply.executor = (turn) => (turn.flowId === "L6" ? gate.then(() => "done") : "done");
  const seen: string[][] = [];
  w.deps.earlyWorktree = async () => {
    seen.push(w.board.earlyTests.map(({ status }) => status));
    w.events.push("early tree");
    open();
    return tree === "none" ? null : { dir: "/early", repoRoot: "/early", commit: "abcdef0123", remove: async () => void w.events.push("early removed") };
  };

  const calls: Played["calls"] = [];
  const flight = { early: 0, final: 0, peak: 0 };
  let broken = finalFails;
  const base = w.deps.command;
  w.deps.command = async (argv, options) => {
    if (argv[0] === "git") return argv[2] === "--show-toplevel" ? { ...OK, output: options.cwd } : OK;
    const text = argv.join(" ");
    calls.push({ argv: text, cwd: options.cwd });
    const kind = options.cwd === "/early" ? "early" : text.startsWith("final:") ? "final" : undefined;
    if (kind === "early") whenEarly?.(w);
    if (kind) {
      flight[kind] += 1;
      flight.peak = Math.max(flight.peak, flight.early + flight.final);
    }
    try {
      if (kind === "early" && tree === "hang") return await stoppedBy(options.signal);
      if (broken !== undefined && text === "final:unit" && options.cwd === "/work") {
        const output = broken;
        broken = undefined;
        return bad(output);
      }
      return await base(argv, options);
    } finally {
      if (kind) flight[kind] -= 1;
    }
  };

  let pending = blame;
  w.reply.reviewer = () => {
    const flows = pending;
    pending = [];
    return block("ade_assign", {
      flows: flows.map(({ id, evidence }) => ({ id, reason: "breaks the final tests", evidence, root: true })),
      open: flows.length > 0 ? [] : ["nobody"],
    });
  };

  await w.start();
  return { w, seen, calls, flight };
}

describe("the early unit tests of a job", () => {
  it("opens one run once five flows passed, writes it as running first, and runs only the unit steps", async () => {
    const { w, seen, calls } = await runJob();
    expect(seen).toEqual([["running"]]);
    expect(calls.filter(({ cwd }) => cwd === "/early").map(({ argv }) => argv)).toEqual(["final:unit"]);
    expect(w.board.final?.status).toBe("passed");
  });

  it("does not hold the flows back while the early run is still going", async () => {
    const { w } = await runJob({ tree: "hang" });
    expect(w.flow("L6").phase).toBe("passed");
    expect(w.board.final?.status).toBe("passed");
    expect(w.board.earlyTests[0]).toMatchObject({ status: "skipped", note: GO_STRAIGHT });
  });

  it("waits for a cut run to clean up before the final tests", async () => {
    const { w } = await runJob({ tree: "hang" });
    expect(w.events.indexOf("early removed")).toBeGreaterThan(-1);
    expect(w.events.indexOf("early removed")).toBeLessThan(w.events.indexOf("final:unit"));
  });

  it("marks the passed flows that no early run has seen as going straight to the final tests", async () => {
    const { w } = await runJob();
    expect(w.board.earlyTests.at(-1)).toMatchObject({ status: "skipped", note: GO_STRAIGHT });
    expect(w.board.earlyTests.at(-1)?.flowIds).toHaveLength(6);
  });

  it("opens no run below five flows", async () => {
    const { w, seen } = await runJob({ count: 4 });
    expect(seen).toEqual([]);
    expect(w.board.earlyTests).toEqual([]);
    expect(w.board.final?.status).toBe("passed");
  });

  it("goes on without an early run when no worktree can be made", async () => {
    const { w } = await runJob({ tree: "none" });
    expect(w.board.earlyTests[0]).toMatchObject({ status: "skipped" });
    expect(w.board.final?.status).toBe("passed");
  });

  it("opens no early run after the final tests return one flow", async () => {
    const { w, seen } = await runJob({ finalFails: "FAIL final L6", blame: [{ id: "L6", evidence: "FAIL final L6" }] });
    expect(seen).toHaveLength(1);
    expect(w.count("proposer:L6")).toBe(2);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("forgets a run a restart cut short, so its unit tests run again", async () => {
    const { w, seen } = await runJob({
      prepare: (w) => {
        // The clock of the world starts at the epoch: the dates of the flows and the run must follow it.
        for (const id of ["L1", "L2", "L3", "L4", "L5"]) Object.assign(w.flow(id), { phase: "passed", since: EPOCH });
        w.board.earlyTests = [{ id: "early-1", flowIds: ["L1", "L2", "L3", "L4", "L5"], startedAt: EPOCH, status: "running", returned: [] }];
      },
    });
    expect(seen).toEqual([["running"]]);
    expect(w.board.earlyTests.map(({ status }) => status)).not.toContain("running");
    expect(w.board.final?.status).toBe("passed");
  });

  it("waits for the early run, not for idle, while a question waits beside it", async () => {
    const { w } = await runJob({
      tree: "hang",
      // The answer comes while the early run hangs.
      whenEarly: (w) => w.answers.set("L6", "Cách A"),
      prepare: (w) => {
        for (const id of ["L1", "L2", "L3", "L4", "L5"]) Object.assign(w.flow(id), { phase: "passed", since: EPOCH });
        askPerson(directContext(w), "L6", { text: "Làm theo cách nào?", options: [{ answer: "Cách A", effect: "" }], recommended: "Cách A" });
      },
    });
    const removed = w.events.indexOf("early removed");
    expect(removed).toBeGreaterThan(-1);
    expect(w.events.indexOf("idle")).toBe(-1);
    expect(w.flow("L6").phase).toBe("passed");
    expect(w.board.final?.status).toBe("passed");
  });

  it.each<[string, Options]>([
    ["the usual run", {}],
    [
      "a final run that returns two flows",
      { finalFails: "FAIL final L5\nFAIL final L6", blame: [{ id: "L5", evidence: "FAIL final L5" }, { id: "L6", evidence: "FAIL final L6" }] },
    ],
    ["an early run that hangs until the job is cut", { tree: "hang" }],
  ])("never has two unit runs at once, nor an early run beside the final tests: %s", async (_name, options) => {
    const { w, flight } = await runJob(options);
    expect(flight.peak).toBeLessThanOrEqual(1);
    expect(w.board.final?.status).toBe("passed");
  });
});

describe("runEarlyTests", () => {
  const unit = [step("a", ["final:a"]), step("b", ["final:b"])];

  function setup(answer: (argv: string) => CommandResult | undefined, signal = new AbortController().signal) {
    const w = world(jobOf(1));
    const logs: string[] = [];
    w.deps.log = (level, message) => void logs.push(`${level} ${message}`);
    w.deps.earlyWorktree = async () => ({ dir: "/early", repoRoot: "/early", commit: "abcdef0123", remove: async () => void w.events.push("early removed") });
    const base = w.deps.command;
    const calls: string[] = [];
    w.deps.command = async (argv, options) => {
      if (argv[0] === "git") return argv[2] === "--show-toplevel" ? { ...OK, output: options.cwd } : base(argv, options);
      calls.push(`${options.cwd} ${argv.join(" ")}`);
      return answer(argv.join(" ")) ?? base(argv, options);
    };
    return { w, logs, calls, ctx: directContext(w, signal) };
  }

  it("runs every step in the temporary tree, removes the tree and marks the run failed", async () => {
    const { w, logs, calls, ctx } = setup((argv) => (argv === "final:a" ? bad("FAIL a") : undefined));
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    expect(calls).toEqual(["/early final:a", "/early final:b"]);
    expect(w.events).toContain("early removed");
    expect(w.board.earlyTests).toEqual([expect.objectContaining({ id, status: "failed" })]);
    expect(logs.some((line) => line.startsWith("warn") && line.includes('Lỗi ở "a"'))).toBe(true);
  });

  it("keeps a failure that came before a hung step, and skips the run when nothing failed", async () => {
    const { w, ctx } = setup((argv) => (argv === "final:a" ? bad("FAIL a") : argv === "final:b" ? { ...bad(""), stalled: true } : undefined));
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    expect(w.board.earlyTests[0]).toMatchObject({ status: "failed" });
    expect(w.board.earlyTests[0]?.note).toContain("treo");
  });

  it("skips the run when a command cannot run, without any failure, and still runs the other steps", async () => {
    const { w, calls, ctx } = setup((argv) => (argv === "final:a" ? { ...OK, ok: false, unavailable: true, output: "not installed" } : undefined));
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    expect(w.board.earlyTests[0]).toMatchObject({ id, status: "skipped" });
    expect(w.board.earlyTests[0]?.note).toContain('"a" không chạy được');
    expect(calls).toEqual(["/early final:a", "/early final:b"]);
  });

  it("reports a failure that comes after a hung step as failed, with both problems", async () => {
    const { w, ctx } = setup((argv) => (argv === "final:a" ? { ...bad(""), stalled: true } : argv === "final:b" ? bad("FAIL b") : undefined));
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    expect(w.board.earlyTests[0]).toMatchObject({ status: "failed" });
    expect(w.board.earlyTests[0]?.note).toContain('"a" treo');
    expect(w.board.earlyTests[0]?.note).toContain('"b"');
  });

  it("keeps a failed run failed when it is cut afterwards", async () => {
    const { w, ctx } = setup((argv) => (argv === "final:a" ? bad("FAIL a") : undefined));
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    cutEarly(ctx, id);
    expect(w.board.earlyTests[0]).toMatchObject({ status: "failed" });
  });

  it("removes the tree of a cut run and leaves the run running for cutEarly to settle", async () => {
    const controller = new AbortController();
    const { w, ctx } = setup(() => {
      controller.abort();
      return bad("killed");
    }, controller.signal);
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await expect(runEarlyTests(ctx, id, unit)).rejects.toThrow("Run canceled.");
    expect(w.events).toContain("early removed");
    expect(w.board.earlyTests[0]).toMatchObject({ status: "running" });
  });

  it("never reads or writes the final tests", async () => {
    const { w, ctx } = setup(() => undefined);
    w.board.final = { status: "failed", round: 3, steps: [{ name: "unit", status: "failed" }], open: ["kept"] };
    const before = structuredClone(w.board.final);
    const id = openEarly(ctx, { steps: unit, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, unit);
    expect(w.board.final).toEqual(before);
  });
});

describe("runEarlyTests in the repository each folder is in", () => {
  /** The folder `lib` of the job is a submodule with a repository of its own. */
  const repoAt = (cwd: string): string => (cwd === "/work/lib" || cwd.startsWith("/work/lib/") ? "/work/lib" : "/work");
  const treeOf: Record<string, string> = { "/work": "/tree-root", "/work/lib": "/tree-lib" };
  const commitOf: Record<string, string> = { "/work": "rootsha", "/work/lib": "libsha" };
  const rootOf: Record<string, string> = { "/work": "rootsha", "/work/lib": "libroot" };
  /** HEAD of each folder: the job's own, and the submodule inside the tree of the job's repository. */
  const headOf: Record<string, string> = { "/work": "rootHEAD", "/tree-root/lib": "libsha" };
  const inFolder = (name: string, argv: string[], cwd: string): FlowCheckStep => ({ ...step(name, argv), cwd });

  /**
   * A job whose early trees are made per repository. Each command is answered by `answer` (its argv and folder); git answers the
   * repository of a folder. `events` keeps what happened in order: the trees, the commands and the removals.
   */
  function repos(answer: (argv: string, cwd: string) => CommandResult | undefined, options: { noTree?: string[]; signal?: AbortSignal } = {}) {
    const w = world(jobOf(1));
    const logs: string[] = [];
    w.deps.log = (level, message) => void logs.push(`${level} ${message}`);
    w.deps.earlyWorktree = async (_steps, _signal, _commit, repo) => {
      if (!repo || options.noTree?.includes(repo)) return null;
      const dir = treeOf[repo]!;
      w.events.push(`tree ${repo}`);
      return { dir, repoRoot: dir, commit: commitOf[repo]!, remove: async () => void w.events.push(`removed ${dir}`) };
    };
    w.deps.command = async (argv, options) => {
      if (argv[0] === "git") {
        if (argv[2] === "--show-toplevel") return { ...OK, output: repoAt(options.cwd) };
        if (argv[1] === "merge-base") return { ...OK, output: "base" };
        if (argv[2] === "--verify") return { ...OK, output: rootOf[repoAt(options.cwd)]! };
        if (argv[2] === "HEAD") return { ...OK, output: headOf[options.cwd] ?? "" };
        return OK;
      }
      w.events.push(`${options.cwd} ${argv.join(" ")}`);
      return answer(argv.join(" "), options.cwd) ?? OK;
    };
    return { w, logs, ctx: directContext(w, options.signal ?? new AbortController().signal) };
  }

  it("makes one tree per repository before the first command, and runs each step in the tree of its own folder", async () => {
    const { w, ctx } = repos(() => undefined);
    const steps = [step("a", ["final:a"]), inFolder("b", ["final:b"], "lib/pkg"), step("c", ["final:c"])];
    const id = openEarly(ctx, { steps, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, steps);
    expect(w.events).toEqual([
      "tree /work",
      "tree /work/lib",
      "/tree-root final:a",
      "/tree-root final:c",
      "/tree-lib/pkg final:b",
      "removed /tree-root",
      "removed /tree-lib",
    ]);
    expect(w.board.earlyTests[0]).toMatchObject({ id, status: "passed", note: "Đạt: a, b, c." });
  });

  it("skips only the steps of a repository with no tree, and says why", async () => {
    const { w, ctx } = repos(() => undefined, { noTree: ["/work/lib"] });
    const steps = [step("a", ["final:a"]), inFolder("b", ["final:b"], "lib")];
    const id = openEarly(ctx, { steps, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, steps);
    expect(w.events).toEqual(["tree /work", "/tree-root final:a", "removed /tree-root"]);
    expect(w.board.earlyTests[0]).toMatchObject({ id, status: "skipped", note: 'Không tạo được worktree tạm của repo nên bỏ qua "b".' });
  });

  it("removes the tree of every repository when the run is cut, and the cut reaches the caller", async () => {
    const controller = new AbortController();
    const { w, ctx } = repos(
      (argv) => {
        if (argv !== "final:b") return undefined;
        controller.abort();
        return bad("killed");
      },
      { signal: controller.signal },
    );
    const steps = [step("a", ["final:a"]), inFolder("b", ["final:b"], "lib")];
    const id = openEarly(ctx, { steps, flowIds: ["L1"] });
    await expect(runEarlyTests(ctx, id, steps)).rejects.toThrow("Run canceled.");
    expect(w.events).toEqual(["tree /work", "tree /work/lib", "/tree-root final:a", "/tree-lib final:b", "removed /tree-root", "removed /tree-lib"]);
  });

  it("blames a failure in a submodule on that submodule's tree, and compares it with the submodule's commit before the job", async () => {
    const line = "FAIL tests/L1.test.ts breaks";
    const { w, ctx } = repos((_argv, cwd) => (cwd === "/tree-lib" ? bad(line) : undefined));
    Object.assign(w.flow("L1"), { phase: "passed", since: EPOCH, commits: [{ cwd: "/work/lib", sha: "c-lib" }] });
    const old: { commit: string | undefined; repo: string | undefined }[] = [];
    w.deps.oldTree = async (_steps, _signal, commit, repo) => {
      old.push({ commit, repo });
      return { tree: { dir: "/old-lib", repoRoot: "/old-lib", commit, remove: async () => void w.events.push("old removed") } };
    };
    w.reply.reviewer = (_turn, prompt) =>
      block("ade_assign", prompt.includes(line) ? { flows: [{ id: "L1", reason: "breaks the tests", evidence: line, root: true }], open: [] } : { flows: [], open: ["nobody"] });
    const steps = [step("a", ["final:a"]), inFolder("b", ["final:b"], "lib")];
    const id = openEarly(ctx, { steps, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, steps);
    expect(old).toEqual([{ commit: "libroot", repo: "/work/lib" }]);
    expect(w.flow("L1").bugs.filter((bug) => bug.oldCode).map((bug) => bug.oldCode!.commit)).toEqual(["libsha"]);
    expect(w.events).toContain("old removed");
    expect(w.board.earlyTests[0]).toMatchObject({ id, status: "failed", returned: ["L1"] });
  });

  it("blames a failure in the job's repository on a flow committed only in its submodule, at the submodule's commit in that tree", async () => {
    const line = "FAIL tests/L1.test.ts breaks";
    const { w, ctx } = repos((_argv, cwd) => (cwd === "/tree-root" ? bad(line) : undefined));
    Object.assign(w.flow("L1"), { phase: "passed", since: EPOCH, commits: [{ cwd: "/work/lib", sha: "c-lib" }] });
    const old: { commit: string | undefined; repo: string | undefined }[] = [];
    w.deps.oldTree = async (_steps, _signal, commit, repo) => {
      old.push({ commit, repo });
      return { tree: { dir: "/old-root", repoRoot: "/old-root", commit, remove: async () => void w.events.push("old removed") } };
    };
    w.reply.reviewer = (_turn, prompt) =>
      block("ade_assign", prompt.includes(line) ? { flows: [{ id: "L1", reason: "breaks the tests", evidence: line, root: true }], open: [] } : { flows: [], open: ["nobody"] });
    const steps = [step("a", ["final:a"])];
    const id = openEarly(ctx, { steps, flowIds: ["L1"] });
    await runEarlyTests(ctx, id, steps);
    expect(old).toEqual([{ commit: "rootHEAD", repo: "/work" }]);
    expect(w.flow("L1").bugs.filter((bug) => bug.oldCode).map((bug) => bug.oldCode!.commit)).toEqual(["libsha"]);
    expect(w.board.earlyTests[0]).toMatchObject({ id, status: "failed", returned: ["L1"] });
  });
});

describe("cutEarly", () => {
  const FIVE = ["L1", "L2", "L3", "L4", "L5"];
  const running = (flowIds: string[]) => [{ id: "early-1", flowIds, startedAt: "2026-01-02T00:00:00.000Z", status: "running" as const, returned: [] }];

  it("forgets a cut run that did not see every flow, so it runs again", () => {
    const w = world(jobOf(6));
    for (const id of FIVE) w.flow(id).phase = "passed";
    w.board.earlyTests = running(FIVE);
    cutEarly(directContext(w), "early-1");
    expect(w.board.earlyTests).toEqual([]);
  });

  it("marks a cut run skipped, so the final tests go straight on, once every flow passed", () => {
    const w = world(jobOf(6));
    for (const id of [...FIVE, "L6"]) w.flow(id).phase = "passed";
    w.board.earlyTests = running(FIVE);
    cutEarly(directContext(w), "early-1");
    expect(w.board.earlyTests).toEqual([expect.objectContaining({ id: "early-1", status: "skipped", note: GO_STRAIGHT })]);
  });
});
