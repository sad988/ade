import { describe, expect, it } from "vitest";
import type { FlowCheckStep } from "../shared/flows";
import type { FlowContext } from "../server/flows/context";
import { createContext } from "../server/flows/runner";
import { handleFailures } from "../server/flows/whole-job/early-blame";
import { block } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

const ROOT = "root0000";
/** The commit the early run tested: not HEAD, so the old code is taken from here. */
const TESTED = "tested0000";
const RUN_START = "2026-06-01T00:00:00.000Z";
const PREVIOUS_START = "2026-02-01T00:00:00.000Z";
const SINCE_BEFORE = "2026-01-01T00:00:00.000Z";
const SINCE_AFTER = "2026-07-01T00:00:00.000Z";
const EARLY_RUN = "early-1";
/** A second repository of the job: a submodule, with its own commit before the job and its own tested commit. */
const SUB = "sub0000";
const SUB_ROOT = "subroot0";
const SUB_TESTED = "subtested";
const SUB_FOLDER = "/work/lib";
const OTHER = "other0000";
const OTHER_FOLDER = "/work/other";
const UNIT: FlowCheckStep = { name: "unit", argv: ["final:unit"], cwd: "", timeoutMinutes: 15, kind: "unit" };

const lineOf = (id: string): string => `FAIL tests/${id}.test.ts breaks`;

type Root = { kind: "none" } | { kind: "stall" } | { kind: "pass" } | { kind: "fail"; output: string };

interface Previous {
  flowIds: string[];
  status: "passed" | "skipped";
}

interface Options {
  root?: Root;
  /** False: git cannot tell the commit before the job. */
  git?: boolean;
  previous?: Previous;
  /** The flows of the early run; all of them when left out. */
  runIds?: string[];
  reviewer?: (prompt: string) => string;
  /** The folder of a flow's commit, when it is not the job's own. */
  homes?: Record<string, string>;
}

interface Scene {
  w: ReturnType<typeof world>;
  ctx: FlowContext;
  controller: AbortController;
  logs: string[];
  trees: { commit: string; steps: string[]; repo?: string }[];
  rootRuns: string[];
  prompts: string[];
  gitCalls: string[];
  removed: () => number;
  check: (output: string, repo?: string, tested?: Record<string, string>) => Promise<void>;
}

/** A job of flows that passed, with an early run that failed. Git and the folder at the commit before the job are faked. */
function scene(ids: readonly string[], options: Options = {}): Scene {
  const { root = { kind: "pass" }, git = true, previous, runIds = [...ids], reviewer, homes = {} } = options;
  const w = world(ids.map((id) => ({ id })));
  const logs: string[] = [];
  const trees: Scene["trees"] = [];
  const rootRuns: string[] = [];
  const gitCalls: string[] = [];
  const prompts: string[] = [];
  let removed = 0;
  w.deps.log = (level, message) => void logs.push(`${level} ${message}`);
  for (const id of ids) {
    Object.assign(w.flow(id), { phase: "passed", since: SINCE_BEFORE, commits: [{ cwd: homes[id] ?? "/work", sha: `c-${id}` }] });
  }
  // A folder under the submodule is in the submodule's repository, one under OTHER_FOLDER in a repository that no tree tested; every other one is in the job's.
  const repoAt = (cwd: string): string => (cwd === SUB || cwd.startsWith(SUB_FOLDER) ? SUB : cwd.startsWith(OTHER_FOLDER) ? OTHER : ROOT);
  w.deps.command = async (argv, { cwd }) => {
    if (argv[0] === "git") {
      gitCalls.push(argv.join(" "));
      if (!git) return bad("fatal: not a git repository");
      if (argv[2] === "--show-toplevel") return { ...OK, output: repoAt(cwd) };
      if (argv[1] === "merge-base") return { ...OK, output: cwd === SUB ? "subbase" : "base0000" };
      if (argv[2] === "--verify") return { ...OK, output: cwd === SUB ? SUB_ROOT : ROOT };
      return OK;
    }
    rootRuns.push(`${cwd} ${argv.join(" ")}`);
    if (root.kind === "stall") return { ...bad(""), stalled: true };
    if (root.kind === "fail") return bad(root.output);
    return OK;
  };
  w.deps.oldTree = async (steps, _signal, commit, repo) => {
    trees.push({ commit: commit ?? "HEAD", steps: steps.map(({ name }) => name), repo });
    if (root.kind === "none") return { reason: "không có cây trong test" };
    return { tree: { dir: "/root", repoRoot: "/root", commit: commit ?? "HEAD", remove: async () => void (removed += 1) } };
  };
  w.reply.reviewer = (_turn, prompt) => {
    prompts.push(prompt);
    return reviewer?.(prompt) ?? block("ade_assign", { flows: [], open: ["nobody"] });
  };
  w.board.earlyTests = [
    ...(previous ? [{ id: "early-0", flowIds: previous.flowIds, startedAt: PREVIOUS_START, finishedAt: PREVIOUS_START, status: previous.status, returned: [] }] : []),
    { id: EARLY_RUN, flowIds: runIds, startedAt: RUN_START, status: "failed", note: 'Lỗi ở "unit".', returned: [] },
  ];
  const controller = new AbortController();
  const ctx = createContext(w.deps, { signal: controller.signal, formal: false, formalDir: "formal", maxAgents: 1 });
  return {
    w,
    ctx,
    controller,
    logs,
    trees,
    rootRuns,
    prompts,
    gitCalls,
    removed: () => removed,
    check: (output, repo = ROOT, tested = { [ROOT]: TESTED, [SUB]: SUB_TESTED }) =>
      handleFailures(ctx, EARLY_RUN, [{ step: UNIT, output, dir: "/early", repo, tested }]),
  };
}

/** A reviewer that names every flow whose failing line it was given, each with that line as evidence. */
function citing(ids: readonly string[]): (prompt: string) => string {
  return (prompt) => {
    const flows = ids
      .filter((id) => prompt.includes(lineOf(id)))
      .map((id) => ({ id, reason: "breaks the early tests", evidence: lineOf(id), root: true }));
    return block("ade_assign", { flows, open: flows.length > 0 ? [] : ["nobody"] });
  };
}

const returned = (s: Scene): string[] => s.w.board.earlyTests.find(({ id }) => id === EARLY_RUN)!.returned;
const noteOf = (s: Scene): string => s.w.board.earlyTests.find(({ id }) => id === EARLY_RUN)!.note ?? "";
const bothLines = `${lineOf("ALPHA")}\n${lineOf("BETA")}`;

/** The state of one flow of the property test: 5 bits. */
interface Shape {
  inRun: boolean;
  passed: boolean;
  recalled: boolean;
  /** Since before the run began. */
  early: boolean;
  /** Seen by the earlier run. */
  seen: boolean;
}
const shapeOf = (bits: number): Shape => ({
  inRun: Boolean(bits & 1),
  passed: Boolean(bits & 2),
  recalled: Boolean(bits & 4),
  early: Boolean(bits & 8),
  seen: Boolean(bits & 16),
});

/** The root commit has no error lines of its own, or passes, or fails with one or both of the lines. `fresh`: the lines that are new. */
const CASES: { root: Root; fresh: readonly string[] }[] = [
  { root: { kind: "none" }, fresh: [] },
  { root: { kind: "pass" }, fresh: ["ALPHA", "BETA"] },
  { root: { kind: "fail", output: lineOf("ALPHA") }, fresh: ["BETA"] },
  { root: { kind: "fail", output: bothLines }, fresh: [] },
];

describe("handleFailures: R1, the failed step runs alone at the commit before the job", () => {
  it("makes a tree at that commit for the failed step only, runs the step there and removes the tree", async () => {
    const s = scene(["ALPHA", "BETA"]);
    await s.check(lineOf("ALPHA"));
    expect(s.trees).toEqual([{ commit: ROOT, steps: ["unit"], repo: ROOT }]);
    expect(s.rootRuns).toEqual(["/root final:unit"]);
    expect(s.removed()).toBe(1);
  });

  it("keeps the baseline of the commit before the job for the step: empty when it passed, its error lines when it failed", async () => {
    const passed = scene(["ALPHA", "BETA"], { root: { kind: "pass" } });
    await passed.check(lineOf("ALPHA"));
    expect(passed.w.board.baseline["early:unit"]).toEqual([]);

    const failed = scene(["ALPHA", "BETA"], { root: { kind: "fail", output: lineOf("ALPHA") } });
    await failed.check(lineOf("ALPHA"));
    expect(failed.w.board.baseline["early:unit"]).toEqual([lineOf("ALPHA")]);
  });

  it("puts the tested commit, not HEAD, into the old code of the bug it sends back", async () => {
    const s = scene(["ALPHA", "BETA"], { reviewer: citing(["ALPHA"]) });
    await s.check(lineOf("ALPHA"));
    const withOld = s.w.flow("ALPHA").bugs.filter((bug) => bug.oldCode);
    expect(withOld).toHaveLength(1);
    expect(withOld[0]!.oldCode!.commit).toBe(TESTED);
    expect(withOld[0]!.oldCode!.commit).not.toBe(ROOT);
  });
});

describe("handleFailures: R2, only an error line that the commit before the job did not have is new", () => {
  it("treats an error the commit before the job already had as old, so nothing is blamed", async () => {
    const s = scene(["ALPHA", "BETA"], { root: { kind: "fail", output: lineOf("ALPHA") }, reviewer: citing(["ALPHA", "BETA"]) });
    await s.check(lineOf("ALPHA"));
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(returned(s)).toEqual([]);
    expect(s.w.flow("ALPHA").phase).toBe("passed");
  });

  it("compares the lines without the folder of each run, so the same error in two folders reads the same", async () => {
    const s = scene(["ALPHA", "BETA"], { root: { kind: "fail", output: "FAIL /root/tests/ALPHA.test.ts breaks" } });
    await s.check("FAIL /early/tests/ALPHA.test.ts breaks");
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(returned(s)).toEqual([]);
  });

  it("cannot compare when the commit before the job fails without an error line: no baseline is kept and nothing is blamed", async () => {
    const s = scene(["ALPHA", "BETA"], { root: { kind: "fail", output: "exit code 1" } });
    await s.check(lineOf("ALPHA"));
    expect(s.w.board.baseline["early:unit"]).toBeUndefined();
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(noteOf(s)).toContain("không so được");
  });

  it("a failure without an error line is blamed on its excerpt when the commit before the job passed", async () => {
    const s = scene(["ALPHA", "BETA"], { root: { kind: "pass" } });
    await s.check("something went wrong with the setup");
    expect(s.w.count("reviewer:job")).toBe(1);
    expect(s.prompts[0]).toContain("something went wrong with the setup");
  });

  it("cannot compare when the commit before the job has error lines but the early run has none: nothing is blamed", async () => {
    const s = scene(["ALPHA", "BETA"], { root: { kind: "fail", output: lineOf("ALPHA") } });
    await s.check("something went wrong with the setup");
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(noteOf(s)).toContain("không so được");
  });

  it.each<[string, Root]>([
    ["no tree at the commit before the job", { kind: "none" }],
    ["a run at the commit before the job that hangs", { kind: "stall" }],
  ])("blames nothing with %s, and the job goes on", async (_name, root) => {
    const s = scene(["ALPHA", "BETA"], { root, reviewer: citing(["ALPHA", "BETA"]) });
    await expect(s.check(bothLines)).resolves.toBeUndefined();
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(returned(s)).toEqual([]);
  });

  it("blames nothing when git cannot find the commit before the job, and makes no tree", async () => {
    const s = scene(["ALPHA", "BETA"], { git: false });
    await s.check(lineOf("ALPHA"));
    expect(s.trees).toEqual([]);
    expect(s.w.count("reviewer:job")).toBe(0);
    expect(noteOf(s)).toContain("Không tìm được commit gốc");
  });
});

describe("handleFailures: R1, the commit before the job comes from every flow on the board", () => {
  it("puts the commits of flows outside the early run into the merge base", async () => {
    const s = scene(["ALPHA", "BETA"], { runIds: ["ALPHA"] });
    await s.check(lineOf("ALPHA"));
    expect(s.gitCalls).toContain("git merge-base --octopus c-ALPHA c-BETA");
    expect(s.trees).toEqual([{ commit: ROOT, steps: ["unit"], repo: ROOT }]);
  });
});

describe("handleFailures: R3, only a new error line asks the reviewer, with the flows passed since the last run as suspects", () => {
  it("names as suspects the flows passed since the last run that was not skipped", async () => {
    const s = scene(["ALPHA", "BETA"], { previous: { flowIds: ["ALPHA"], status: "passed" } });
    await s.check(bothLines);
    expect(s.prompts[0]).toContain("Check these flows first: BETA.");
  });

  it("does not count a skipped earlier run as having seen a flow", async () => {
    const s = scene(["ALPHA", "BETA"], { previous: { flowIds: ["ALPHA"], status: "skipped" } });
    await s.check(bothLines);
    expect(s.prompts[0]).toContain("Check these flows first: ALPHA, BETA.");
  });
});

describe("handleFailures: R4, a flow goes back only if it is passed, not recalled, unchanged since the run began, and its own line is new", () => {
  it("spares a flow that cites the line of a returned root and tells it why", async () => {
    const s = scene(["ALPHA", "BETA"], {
      reviewer: () =>
        block("ade_assign", {
          flows: [
            { id: "ALPHA", reason: "breaks", evidence: lineOf("ALPHA"), root: true },
            { id: "BETA", reason: "also breaks", evidence: lineOf("ALPHA") },
          ],
          open: [],
        }),
    });
    await s.check(lineOf("ALPHA"));
    expect(returned(s)).toEqual(["ALPHA"]);
    expect(s.w.flow("ALPHA").sendBacks.at(-1)?.why).toBe("Unit test sớm lỗi");
    expect(s.w.flow("BETA").phase).toBe("passed");
    expect(s.w.flow("BETA").history.at(-1)?.text).toContain("Unit test sớm lỗi do ALPHA");
  });

  it("drops a spared flow whose root is not returned", async () => {
    const s = scene(["ALPHA", "BETA"], {
      reviewer: () =>
        block("ade_assign", {
          flows: [
            { id: "ALPHA", reason: "breaks", evidence: lineOf("ALPHA"), root: true },
            { id: "BETA", reason: "also breaks", evidence: lineOf("ALPHA") },
          ],
          open: [],
        }),
    });
    s.w.flow("ALPHA").recall = "Contract trái với luồng khác.";
    await s.check(lineOf("ALPHA"));
    expect(returned(s)).toEqual([]);
    expect(s.w.flow("BETA").history.some(({ text }) => text.includes("Unit test sớm lỗi do ALPHA"))).toBe(false);
    expect(noteOf(s)).toContain("ALPHA không bị trả về: không còn đạt");
  });

  it("returns no flow that is not passed, is recalled or changed after the run began, even when it cites its own new line", async () => {
    const s = scene(["ALPHA", "BETA", "GAMMA"], { reviewer: citing(["ALPHA", "BETA", "GAMMA"]) });
    s.w.flow("ALPHA").recall = "Contract trái với luồng khác.";
    s.w.flow("BETA").since = SINCE_AFTER;
    s.w.flow("GAMMA").phase = "queued";
    await s.check(`${lineOf("ALPHA")}\n${lineOf("BETA")}\n${lineOf("GAMMA")}`);
    expect(returned(s)).toEqual([]);
    expect(noteOf(s)).toContain("BETA không bị trả về: đã đổi sau khi lượt này bắt đầu");
    expect(noteOf(s)).toContain("GAMMA không bị trả về: không còn đạt");
  });
});

describe("handleFailures: R5, what is open or dropped goes into the note; the final tests are left alone", () => {
  it("puts the open lines in the note and the log, and does not touch the final tests", async () => {
    const s = scene(["ALPHA", "BETA"], {
      reviewer: () => block("ade_assign", { flows: [{ id: "ALPHA", reason: "breaks", evidence: lineOf("ALPHA"), root: true }], open: ["Máy này thiếu công cụ"] }),
    });
    s.w.board.final = { status: "passed", round: 1, steps: [{ name: "unit", status: "passed" }], open: [] };
    const before = structuredClone(s.w.board.final);
    await s.check(bothLines);
    expect(noteOf(s)).toContain("Chưa quy được: Máy này thiếu công cụ");
    expect(s.logs.some((line) => line.includes("Máy này thiếu công cụ"))).toBe(true);
    expect(s.w.board.final).toEqual(before);
  });
});

describe("handleFailures: errors and cuts", () => {
  it("a blame that breaks down returns nothing, keeps its reason and the new lines in the note, and the job goes on", async () => {
    const s = scene(["ALPHA", "BETA"], { reviewer: () => "không có khối trả lời" });
    await expect(s.check(bothLines)).resolves.toBeUndefined();
    expect(returned(s)).toEqual([]);
    expect(s.w.flow("ALPHA").phase).toBe("passed");
    expect(noteOf(s)).toContain("Chưa quy lỗi được");
    expect(noteOf(s)).toContain(lineOf("ALPHA"));
  });

  it("a cut during the blame throws and returns no flow", async () => {
    let cut = (): void => {};
    const s = scene(["ALPHA", "BETA"], {
      reviewer: (prompt) => {
        cut();
        return citing(["ALPHA", "BETA"])(prompt);
      },
    });
    cut = () => s.controller.abort();
    await expect(s.check(bothLines)).rejects.toThrow();
    expect(s.w.flow("ALPHA").sendBacks).toEqual([]);
    expect(s.w.flow("BETA").sendBacks).toEqual([]);
    expect(returned(s)).toEqual([]);
  });
});

describe("handleFailures: per repository, a flow goes back only by the tree of a repository it has a commit in", () => {
  it("blames a submodule's failure on the submodule's commit before the job and its tested commit, and spares a flow with no commit in it", async () => {
    const s = scene(["ALPHA", "BETA"], {
      homes: { BETA: SUB_FOLDER },
      reviewer: () =>
        block("ade_assign", {
          flows: [
            { id: "ALPHA", reason: "breaks", evidence: lineOf("ALPHA"), root: true },
            { id: "BETA", reason: "breaks", evidence: lineOf("BETA"), root: true },
          ],
          open: [],
        }),
    });
    await s.check(bothLines, SUB, { [SUB]: SUB_TESTED });
    expect(s.trees).toEqual([{ commit: SUB_ROOT, steps: ["unit"], repo: SUB }]);
    expect(returned(s)).toEqual(["BETA"]);
    expect(s.w.flow("BETA").bugs.filter((bug) => bug.oldCode).map((bug) => bug.oldCode!.commit)).toEqual([SUB_TESTED]);
    expect(s.w.flow("ALPHA").sendBacks).toEqual([]);
    expect(noteOf(s)).toContain("ALPHA không bị trả về: không có commit trong cây đã test.");
  });

  it("sends a flow committed in a submodule of the failed tree back at that submodule's tested commit", async () => {
    const s = scene(["ALPHA", "BETA"], { homes: { BETA: SUB_FOLDER }, reviewer: citing(["BETA"]) });
    await s.check(lineOf("BETA"));
    expect(s.trees).toEqual([{ commit: ROOT, steps: ["unit"], repo: ROOT }]);
    expect(returned(s)).toEqual(["BETA"]);
    expect(s.w.flow("BETA").bugs.filter((bug) => bug.oldCode).map((bug) => bug.oldCode!.commit)).toEqual([SUB_TESTED]);
    expect(s.w.flow("ALPHA").sendBacks).toEqual([]);
  });

  it("refuses a flow whose commit lies in a repository the failed tree did not test", async () => {
    const s = scene(["ALPHA", "BETA"], { homes: { BETA: OTHER_FOLDER }, reviewer: citing(["BETA"]) });
    await s.check(lineOf("BETA"));
    expect(returned(s)).toEqual([]);
    expect(s.w.flow("BETA").sendBacks).toEqual([]);
    expect(noteOf(s)).toContain("BETA không bị trả về: không có commit trong cây đã test.");
  });
});

describe("handleFailures: FP-1, a flow goes back only if a new error line exists and it has not changed since the run began", () => {
  it("holds for every combination of the flows' states and of the commit before the job", async () => {
    const ids = ["ALPHA", "BETA"];
    // Two flows of five bits each, and four cases of the commit before the job: 4096 runs.
    for (let index = 0; index < 4096; index += 1) {
      const shapes = ids.map((_id, position) => shapeOf((index >> (5 * position)) & 31));
      const { root, fresh } = CASES[(index >> 10) & 3]!;
      const s = scene(ids, {
        root,
        previous: { flowIds: ids.filter((_id, position) => shapes[position]!.seen), status: "passed" },
        runIds: ids.filter((_id, position) => shapes[position]!.inRun),
        reviewer: citing(ids),
      });
      ids.forEach((id, position) => {
        const shape = shapes[position]!;
        Object.assign(s.w.flow(id), { phase: shape.passed ? "passed" : "queued", since: shape.early ? SINCE_BEFORE : SINCE_AFTER });
        if (shape.recalled) s.w.flow(id).recall = "Contract trái với luồng khác.";
      });
      const before = structuredClone(s.w.board.flows);
      await s.check(bothLines);

      const eligible = ids.filter((_id, position) => {
        const shape = shapes[position]!;
        return shape.inRun && shape.passed && !shape.recalled && shape.early;
      });
      const expected = ids.filter((id) => eligible.includes(id) && fresh.includes(id));
      expect(returned(s).slice().sort()).toEqual(expected.slice().sort());
      for (const id of returned(s)) {
        const flow = before.find((other) => other.id === id)!;
        expect(flow.phase).toBe("passed");
        expect(flow.recall).toBeFalsy();
        expect(Date.parse(flow.since)).toBeLessThanOrEqual(Date.parse(RUN_START));
        expect(fresh.length).toBeGreaterThan(0);
      }
      for (const id of ids) expect(s.w.flow(id).sendBacks.length > 0).toBe(returned(s).includes(id));
    }
  }, 120_000);
});
