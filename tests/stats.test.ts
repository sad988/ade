import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { type ExecFn, defaultExec } from "../server/continuous-extras";
import { newFlow } from "../server/flows/runner";
import { type FlowStat, flowStats, measureFlow, modelStats, pairStats, unmeasuredFlows } from "../server/model-stats";
import { type AdeRun, type ModelStatRow, modelStatsRpc } from "../shared/contracts";
import { FlowBoardSchema, type FlowState } from "../shared/flows";
import { type JobEngine, jobEngine, waitUntil } from "./support/job-engine";

const NOW = "2026-01-01T00:00:00Z";
const execFileAsync = promisify(execFile);

type Exec = Parameters<typeof measureFlow>[1];

const commit = (sha: string) => ({ cwd: "/repo", sha });

function flow(changes: Partial<FlowState> = {}): FlowState {
  return {
    ...newFlow("L1", NOW),
    models: [{ role: "proposer", providerModel: "a/x", at: NOW }],
    commits: [commit("s1")],
    ...changes,
  };
}

function runWith(status: AdeRun["status"], flows: FlowState[]): AdeRun {
  return { status, flows: FlowBoardSchema.parse({ checks: { groups: [], final: [] }, flows }) } as unknown as AdeRun;
}

/** The switches that make git print one record per file, unrenamed, with no commit header. */
const GIT_SWITCHES = ["--numstat", "-z", "--no-renames", "--format="];

/** Git answers with the given numstat per commit; a commit without an answer is a git error. */
function fakeGit(replies: Record<string, string>): Exec {
  return async (_cmd, args) => {
    if (!GIT_SWITCHES.every((flag) => args.includes(flag))) throw new Error("git switches missing");
    const sha = args.at(-1) ?? "";
    const reply = replies[sha];
    if (typeof reply !== "string") throw new Error(`git failed for ${sha}`);
    return { stdout: reply, stderr: "" };
  };
}

const numstat = (rows: [string, string, string][]) => rows.map(([added, deleted, file]) => `${added}\t${deleted}\t${file}\0`).join("");

describe("measureFlow", () => {
  it("counts added and deleted lines of code and tests apart", async () => {
    const reply = `\n${numstat([["3", "1", "src/a.ts"], ["2", "0", "tests/a.test.ts"]])}`;
    const lines = await measureFlow(flow({ commits: [commit("s1")] }), fakeGit({ s1: reply }));
    expect(lines).toEqual({ codeLines: 4, testLines: 2 });
  });

  it("counts a binary file as no lines", async () => {
    const lines = await measureFlow(flow(), fakeGit({ s1: numstat([["-", "-", "logo.png"], ["5", "0", "src/b.ts"]]) }));
    expect(lines).toEqual({ codeLines: 5, testLines: 0 });
  });

  it("adds up all commits of a flow", async () => {
    const replies = { s1: numstat([["1", "1", "src/a.ts"]]), s2: numstat([["4", "0", "src/a.test.ts"]]) };
    const lines = await measureFlow(flow({ commits: [commit("s1"), commit("s2")] }), fakeGit(replies));
    expect(lines).toEqual({ codeLines: 2, testLines: 4 });
  });

  it("counts a renamed file as removed and added, with real git", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ade-stats-"));
    try {
      await gitRepo(dir, { "src/a.ts": "1\n2\n" });
      await execFileAsync("git", ["mv", "src/a.ts", "src/b.ts"], { cwd: dir });
      await execFileAsync("git", ["-c", "user.name=ADE", "-c", "user.email=ade@example.invalid", "commit", "-qm", "rename"], { cwd: dir });
      const sha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
      expect(await measureFlow(flow({ commits: [{ cwd: dir, sha }] }), defaultExec)).toEqual({ codeLines: 4, testLines: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives no count for a flow without commits", async () => {
    expect(await measureFlow(flow({ commits: [] }), fakeGit({}))).toBeNull();
  });

  it("gives no count, not zero, when one commit cannot be read", async () => {
    const lines = await measureFlow(flow({ commits: [commit("s1"), commit("s2")] }), fakeGit({ s1: numstat([["1", "0", "src/a.ts"]]) }));
    expect(lines).toBeNull();
  });

  it("gives no count when a line is not a numstat record", async () => {
    expect(await measureFlow(flow(), fakeGit({ s1: "garbage line\0" }))).toBeNull();
  });

  it("has a count exactly when every commit is read, and code plus tests is all the lines (FP-1)", async () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const files = ["src/a.ts", "tests/b.test.ts", "logo.png"];
    for (let round = 0; round < 300; round += 1) {
      const shas = Array.from({ length: random(4) }, (_, index) => `r${round}-${index}`);
      const replies: Record<string, string> = {};
      let broken = false;
      let code = 0;
      let test = 0;
      for (const sha of shas) {
        if (random(5) === 0) {
          broken = true;
          continue;
        }
        const rows: [string, string, string][] = [];
        for (let count = random(4); count > 0; count -= 1) {
          const file = files[random(files.length)]!;
          const added = file.endsWith(".png") ? "-" : String(random(10));
          const deleted = file.endsWith(".png") ? "-" : String(random(10));
          rows.push([added, deleted, file]);
          const changed = added === "-" ? 0 : Number(added) + Number(deleted);
          if (file.includes("test")) test += changed;
          else code += changed;
        }
        replies[sha] = numstat(rows);
      }
      const lines = await measureFlow(flow({ commits: shas.map(commit) }), fakeGit(replies));
      const readable = shas.length > 0 && !broken;
      expect(lines !== null).toBe(readable);
      if (lines) {
        expect(lines.codeLines).toBe(code);
        expect(lines.testLines).toBe(test);
        expect(lines.codeLines + lines.testLines).toBe(code + test);
      }
    }
  });
});

describe("flowStats", () => {
  it("reports returns, weak tests, flags, score and lines of each flow", () => {
    const stats = flowStats(
      runWith("completed", [
        flow({
          pastReturns: 2,
          returns: 1,
          weakCaught: 3,
          falseClaims: [{ at: NOW, model: "b/y", ids: ["R1", "R2"] }],
          strayFiles: ["x.ts"],
          weakenedTests: ["T1"],
          score: { value: 80, parts: [], at: NOW },
          measure: { at: NOW, codeLines: 10, testLines: 4 },
        }),
      ]),
    );
    expect(stats).toEqual([
      {
        flowId: "L1",
        models: [{ role: "proposer", providerModel: "a/x", at: NOW }],
        difficulty: "normal",
        score: 80,
        returns: 3,
        weakTests: 3,
        falseClaims: [{ model: "b/y", items: 2 }],
        flags: 2,
        codeLines: 10,
        testLines: 4,
      },
    ]);
  });

  it("gives nothing while the job still runs", () => {
    expect(flowStats(runWith("executing", [flow()]))).toEqual([]);
  });

  it("reports finished jobs of every end status", () => {
    for (const status of ["completed", "failed", "canceled"] as const) {
      expect(flowStats(runWith(status, [flow()]))).toHaveLength(1);
    }
  });

  it("drops flows without models, as in old jobs", () => {
    expect(flowStats(runWith("completed", [flow({ models: [] })]))).toEqual([]);
  });
});

describe("unmeasuredFlows", () => {
  it("picks only flows with a model and a commit that have no measure yet", () => {
    const run = runWith("completed", [
      flow({ id: "L1" }),
      flow({ id: "L2", commits: [] }),
      flow({ id: "L3", models: [] }),
      flow({ id: "L4", measure: { at: NOW, codeLines: 1, testLines: 1 } }),
    ]);
    expect(unmeasuredFlows(run).map(({ id }) => id)).toEqual(["L1"]);
  });
});

const stat = (changes: Partial<FlowStat> = {}): FlowStat => ({
  flowId: "L1",
  models: [{ role: "proposer", providerModel: "a/x", at: NOW }],
  difficulty: "normal",
  returns: 0,
  weakTests: 0,
  falseClaims: [],
  flags: 0,
  ...changes,
});

describe("modelStats", () => {
  const find = (rows: ModelStatRow[], role: string, model: string, difficulty = "normal") =>
    rows.find((row) => row.role === role && row.model === model && row.difficulty === difficulty);

  it("averages returns, weak tests and flags over every flow, lines only over the flows that have them", () => {
    const rows = modelStats([
      stat({ returns: 2, weakTests: 1, flags: 0, codeLines: 10, testLines: 4 }),
      stat({ flowId: "L2", returns: 0, weakTests: 0, flags: 3 }),
    ]);
    expect(rows).toEqual([
      { role: "proposer", model: "a/x", difficulty: "normal", flows: 2, score: null, returns: 1, weakTests: 0.5, falseClaims: 0, flags: 1.5, codeLines: 10, testLines: 4 },
    ]);
  });

  it("adds up the false claims under the Critic model that made them, and under no other role or model", () => {
    const models: FlowStat["models"] = [
      { role: "proposer", providerModel: "b/y", at: NOW },
      { role: "critic", providerModel: "b/y", at: NOW },
      { role: "critic", providerModel: "c/z", at: NOW },
    ];
    const rows = modelStats([
      stat({ models, falseClaims: [{ model: "b/y", items: 2 }, { model: "b/y", items: 1 }, { items: 4 }] }),
      stat({ flowId: "L2", models, falseClaims: [{ model: "c/z", items: 1 }, { model: "b/y", items: 1 }] }),
    ]);
    expect(rows.map(({ role, model, falseClaims }) => [role, model, falseClaims])).toEqual([
      ["proposer", "b/y", 0],
      ["critic", "b/y", 4],
      ["critic", "c/z", 1],
    ]);
  });

  it("averages the score over the flows that have one", () => {
    const row = find(modelStats([stat({ score: 80 }), stat({ flowId: "L2", score: 60 }), stat({ flowId: "L3" })]), "proposer", "a/x");
    expect(row).toMatchObject({ flows: 3, score: 70 });
  });

  it("gives null, not zero, for lines and score when no flow has them", () => {
    const row = find(modelStats([stat()]), "proposer", "a/x");
    expect(row).toMatchObject({ flows: 1, score: null, codeLines: null, testLines: null });
  });

  it("counts a flow once in a group however often it answered there, and in every group it answered", () => {
    const rows = modelStats([
      stat({
        models: [
          { role: "proposer", providerModel: "a/x", at: NOW },
          { role: "proposer", providerModel: "a/x", at: NOW },
          { role: "critic", providerModel: "b/y", at: NOW },
        ],
      }),
    ]);
    expect(rows.map(({ role, model, flows }) => ({ role, model, flows }))).toEqual([
      { role: "proposer", model: "a/x", flows: 1 },
      { role: "critic", model: "b/y", flows: 1 },
    ]);
  });

  it("keeps each difficulty apart", () => {
    const rows = modelStats([stat({ difficulty: "hard" }), stat({ flowId: "L2" })]);
    expect(find(rows, "proposer", "a/x", "hard")?.flows).toBe(1);
    expect(find(rows, "proposer", "a/x", "normal")?.flows).toBe(1);
  });

  it("orders by role, difficulty and model, never by score", () => {
    const rows = modelStats([
      stat({ models: [{ role: "critic", providerModel: "z/z", at: NOW }], difficulty: "very_hard", score: 99 }),
      stat({ flowId: "L2", models: [{ role: "proposer", providerModel: "b/b", at: NOW }], score: 1 }),
      stat({ flowId: "L3", models: [{ role: "proposer", providerModel: "a/a", at: NOW }], difficulty: "very_hard", score: 50 }),
      stat({ flowId: "L4", models: [{ role: "proposer", providerModel: "a/a", at: NOW }], score: 10 }),
      stat({ flowId: "L5", models: [{ role: "proposer", providerModel: "c/c", at: NOW }], score: 90 }),
      stat({ flowId: "L6", models: [{ role: "proposer", providerModel: "d/d", at: NOW }], difficulty: "hard", score: 5 }),
    ]);
    expect(rows.map(({ role, model, difficulty }) => [role, model, difficulty])).toEqual([
      ["proposer", "a/a", "normal"],
      ["proposer", "b/b", "normal"],
      ["proposer", "c/c", "normal"],
      ["proposer", "d/d", "hard"],
      ["proposer", "a/a", "very_hard"],
      ["critic", "z/z", "very_hard"],
    ]);
  });

  it("gives no rows without flows", () => {
    expect(modelStats([])).toEqual([]);
  });

  it("counts each flow once per group and averages lines over measured flows only (FP-1)", () => {
    let seed = 11;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const roles = ["proposer", "critic"] as const;
    const providers = ["a/x", "b/y", "c/z"];
    const difficulties = ["normal", "hard"] as const;
    const key = (row: { role: string; model: string; difficulty: string }) => `${row.role}|${row.model}|${row.difficulty}`;
    for (let round = 0; round < 300; round += 1) {
      const stats = Array.from({ length: random(6) }, (_, index) =>
        stat({
          flowId: `F${index}`,
          models: Array.from({ length: random(4) }, () => ({ role: roles[random(2)]!, providerModel: providers[random(3)]!, at: NOW })),
          difficulty: difficulties[random(2)]!,
          returns: random(4),
          weakTests: random(3),
          flags: random(3),
          ...(random(2) === 0 ? { score: random(100) } : {}),
          ...(random(2) === 0 ? { codeLines: random(50), testLines: random(50) } : {}),
        }),
      );
      const rows = modelStats(stats);
      const groups = new Set(stats.flatMap((s) => s.models.map(({ role, providerModel }) => `${role}|${providerModel}|${s.difficulty}`)));
      expect(rows.length).toBe(groups.size);
      for (const row of rows) {
        const touching = stats.filter((s) => s.difficulty === row.difficulty && s.models.some((m) => m.role === row.role && m.providerModel === row.model));
        const measured = touching.filter((s) => s.codeLines !== undefined && s.testLines !== undefined);
        expect(row.flows).toBe(touching.length);
        expect(row.returns).toBeCloseTo(touching.reduce((sum, s) => sum + s.returns, 0) / touching.length, 9);
        if (measured.length === 0) {
          expect(row.codeLines).toBeNull();
          expect(row.testLines).toBeNull();
        } else {
          expect(row.codeLines).toBeCloseTo(measured.reduce((sum, s) => sum + s.codeLines!, 0) / measured.length, 9);
          expect(row.testLines).toBeCloseTo(measured.reduce((sum, s) => sum + s.testLines!, 0) / measured.length, 9);
        }
      }

      const extra = stat({ flowId: "X", models: [{ role: "proposer", providerModel: "a/x", at: NOW }] });
      const before = new Map(rows.map((row) => [key(row), row]));
      for (const row of modelStats([...stats, extra])) {
        const old = before.get(key(row));
        const touched = row.role === "proposer" && row.model === "a/x" && row.difficulty === "normal";
        if (!old) {
          expect(touched).toBe(true);
          expect(row.flows).toBe(1);
          continue;
        }
        expect(row.flows).toBe(old.flows + (touched ? 1 : 0));
        expect(row.codeLines).toEqual(old.codeLines);
        expect(row.testLines).toEqual(old.testLines);
      }
    }
  });
});

describe("pairStats", () => {
  const answered = (proposers: string[], critics: string[]): FlowStat["models"] => [
    ...proposers.map((providerModel) => ({ role: "proposer" as const, providerModel, at: NOW })),
    ...critics.map((providerModel) => ({ role: "critic" as const, providerModel, at: NOW })),
  ];

  it("puts a flow in same-provider when a proposer and a critic model share a provider, whatever the order (R1)", () => {
    const rows = pairStats([stat({ models: answered(["a/x"], ["b/y", "a/z"]) })]);
    expect(rows).toEqual([{ pair: "same-provider", difficulty: "normal", flows: 1, score: null, returns: 0, weakTests: 0 }]);
  });

  it("puts a flow with the same model on both roles in same-provider (R1)", () => {
    expect(pairStats([stat({ models: answered(["a/x"], ["a/x"]) })])).toMatchObject([{ pair: "same-provider" }]);
  });

  it("puts a flow in different-provider when every pair differs (R1)", () => {
    expect(pairStats([stat({ models: answered(["a/x"], ["b/y", "c/z"]) })])).toMatchObject([{ pair: "different-provider", flows: 1 }]);
  });

  it("puts a flow that switched provider mid-way in same-provider when any answered pair shares (R1)", () => {
    expect(pairStats([stat({ models: answered(["a/x", "b/y"], ["c/z", "b/w"]) })])).toMatchObject([{ pair: "same-provider" }]);
  });

  it("leaves out a flow without a proposer or without a critic model (R2)", () => {
    const flows = [
      stat({ models: answered([], ["b/y"]) }),
      stat({ models: answered(["a/x"], []) }),
      stat({ models: [{ role: "executor", providerModel: "a/x", at: NOW }] }),
      stat({ models: [] }),
    ];
    expect(pairStats(flows)).toEqual([]);
  });

  it("averages per flow, the score only over the flows that have one, and keeps difficulties apart (R3)", () => {
    const rows = pairStats([
      stat({ models: answered(["a/x"], ["a/x"]), returns: 2, weakTests: 1, score: 80 }),
      stat({ flowId: "L2", models: answered(["a/x"], ["a/x"]), returns: 0, weakTests: 0 }),
      stat({ flowId: "L3", models: answered(["a/x"], ["b/y"]), returns: 1, weakTests: 2, score: 60 }),
      stat({ flowId: "L4", models: answered(["a/x"], ["a/x"]), difficulty: "hard", returns: 5, weakTests: 4 }),
    ]);
    expect(rows).toEqual([
      { pair: "same-provider", difficulty: "normal", flows: 2, score: 80, returns: 1, weakTests: 0.5 },
      { pair: "different-provider", difficulty: "normal", flows: 1, score: 60, returns: 1, weakTests: 2 },
      { pair: "same-provider", difficulty: "hard", flows: 1, score: null, returns: 5, weakTests: 4 },
    ]);
  });

  it("gives null, not zero, for the score when no flow of a group has one (R3)", () => {
    expect(pairStats([stat({ models: answered(["a/x"], ["b/y"]) })])).toMatchObject([{ score: null }]);
  });

  it("gives rows only for groups with flows, ordered by difficulty and then same before different (R4)", () => {
    const rows = pairStats([
      stat({ flowId: "L1", models: answered(["a/x"], ["b/y"]), difficulty: "very_hard" }),
      stat({ flowId: "L2", models: answered(["a/x"], ["a/x"]), difficulty: "hard" }),
      stat({ flowId: "L3", models: answered(["a/x"], ["b/y"]) }),
      stat({ flowId: "L4", models: answered(["a/x"], ["a/x"]) }),
    ]);
    expect(rows.map(({ pair, difficulty }) => [pair, difficulty])).toEqual([
      ["same-provider", "normal"],
      ["different-provider", "normal"],
      ["same-provider", "hard"],
      ["different-provider", "very_hard"],
    ]);
  });

  it("gives no rows without flows (R4)", () => {
    expect(pairStats([])).toEqual([]);
  });

  it("puts every flow with both roles in exactly one group, different only when no pair shares a provider (FP-1)", () => {
    let seed = 23;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const models = ["a/x", "a/y", "b/x", "c"];
    const difficulties = ["normal", "hard", "very_hard"] as const;
    const providerName = (id: string) => (id.includes("/") ? id.slice(0, id.indexOf("/")) : id);
    const pick = (count: number) => Array.from({ length: count }, () => models[random(models.length)]!);
    for (let round = 0; round < 300; round += 1) {
      const stats = Array.from({ length: random(8) }, (_, index) =>
        stat({ flowId: `F${index}`, models: answered(pick(random(3)), pick(random(3))), difficulty: difficulties[random(3)]!, returns: random(4) }),
      );

      const expected = new Map<string, { flows: number; returns: number }>();
      let eligible = 0;
      for (const s of stats) {
        const proposers = s.models.filter((m) => m.role === "proposer").map((m) => m.providerModel);
        const critics = s.models.filter((m) => m.role === "critic").map((m) => m.providerModel);
        if (proposers.length === 0 || critics.length === 0) continue;
        eligible += 1;
        const shares = proposers.some((p) => critics.some((c) => providerName(p) === providerName(c)));
        const key = `${shares ? "same-provider" : "different-provider"}|${s.difficulty}`;
        const group = expected.get(key) ?? { flows: 0, returns: 0 };
        expected.set(key, { flows: group.flows + 1, returns: group.returns + s.returns });
      }

      const rows = pairStats(stats);
      expect(rows.reduce((sum, row) => sum + row.flows, 0)).toBe(eligible);
      expect(rows.length).toBe(expected.size);
      for (const row of rows) {
        const key = `${row.pair}|${row.difficulty}`;
        expect(expected.has(key)).toBe(true);
        const want = expected.get(key)!;
        expect(row.flows).toBe(want.flows);
        expect(row.returns).toBeCloseTo(want.returns / want.flows, 9);
      }
    }
  });
});

describe("modelStatsRpc output", () => {
  it("fails to parse without the pairs next to the rows (R5)", () => {
    expect(modelStatsRpc.output.safeParse({ rows: [] }).success).toBe(false);
    expect(modelStatsRpc.output.safeParse({ rows: [], pairs: [] }).success).toBe(true);
  });
});

async function gitRepo(dir: string, files: Record<string, string>): Promise<string> {
  const git = (args: string[]) => execFileAsync("git", args, { cwd: dir }).then(({ stdout }) => stdout.trim());
  await mkdir(dir, { recursive: true });
  await git(["init", "-q"]);
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), body, "utf8");
  }
  await git(["add", "-A"]);
  await git(["-c", "user.name=ADE", "-c", "user.email=ade@example.invalid", "commit", "-qm", "flow"]);
  return git(["rev-parse", "HEAD"]);
}

/** Puts a flow of a finished job in the state the counting reads: a model, its commits, and no counts yet. */
function plantLines(je: JobEngine, id: string, commits: { cwd: string; sha: string }[]): void {
  je.store.mutate(id, (r) => {
    const first = r.flows!.flows[0]!;
    first.models = [{ role: "proposer", providerModel: "fake/m", at: NOW }];
    first.commits = commits;
    delete first.measure;
  });
}

type EngineInternals = {
  measureFlows(runId: string, report: (message: string) => void): Promise<void>;
  dependencies: { wakeDependencyWaiters(runId: string): void };
};

/**
 * Holds the first `git show` (the count) until the test opens the gate, and says when that count has started.
 * With `fails`, the count then fails, as git does for a commit it cannot read.
 */
function holdShow(fails: boolean): { exec: ExecFn; shown: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  let markShown: () => void = () => {};
  const shown = new Promise<void>((resolve) => {
    markShown = () => resolve();
  });
  const exec: ExecFn = async (cmd, args, opts) => {
    if (args.includes("show")) {
      markShown();
      await gate;
      if (fails) throw new Error("fatal: bad object");
    }
    return defaultExec(cmd, args, opts);
  };
  return { exec, shown, release };
}

describe("the engine counts lines of finished jobs", () => {
  it("writes the counts of a job that ends failed, when the final tests fail", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "ade-stats-"));
    const sha = await gitRepo(repo, { "src/a.ts": "1\n2\n", "tests/a.test.ts": "1\n2\n3\n" });
    let id = "";
    let failing = true;
    let plant = () => {};
    const je = await jobEngine({
      onCommand: ([program]) => {
        if (program !== "final-tests" || !failing) return undefined;
        failing = false;
        plant();
        throw new Error("no such program");
      },
    });
    plant = () => plantLines(je, id, [{ cwd: repo, sha }]);
    try {
      id = await je.start();
      expect((await je.settled(id)).status).toBe("failed");
      const run = await je.waitFor(id, (r) => Boolean(r.flows?.flows[0]?.measure), "the counts of the failed job");
      expect(run.flows!.flows[0]!.measure).toMatchObject({ codeLines: 2, testLines: 3 });
    } finally {
      await je.close();
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("writes the counts of a flow before its delivery settles", async () => {
    const je = await jobEngine();
    try {
      const id = await je.start();
      await je.settled(id);
      const repo = path.join(je.dir, "repo");
      const sha = await gitRepo(repo, { "src/a.ts": "1\n2\n", "tests/a.test.ts": "1\n2\n3\n" });
      je.store.mutate(id, (r) => {
        r.status = "failed";
        delete r.delivery;
        delete r.deliverySettledAt;
      });
      plantLines(je, id, [{ cwd: repo, sha }]);
      const settledWhenCounted: (string | undefined)[] = [];
      const unsubscribe = je.store.subscribe((event) => {
        if (event.type === "run_updated" && event.run.id === id && event.run.flows?.flows[0]?.measure) {
          settledWhenCounted.push(event.run.deliverySettledAt);
        }
      });
      try {
        je.engine.continueRun(id);
        const run = await je.waitFor(id, (r) => Boolean(r.flows?.flows[0]?.measure), "the counts of the ended job");
        expect(run.flows!.flows[0]!.measure).toMatchObject({ codeLines: 2, testLines: 3 });
        expect(settledWhenCounted.length).toBeGreaterThan(0);
        expect(settledWhenCounted[0]).toBeUndefined();
      } finally {
        unsubscribe();
      }
    } finally {
      await je.close();
    }
  });

  it.each(["start", "onRunFinished"] as const)("writes no counts and no log once the plugin stops while counting (%s)", async (lane) => {
    const repo = await mkdtemp(path.join(tmpdir(), "ade-stats-"));
    const sha = await gitRepo(repo, { "src/a.ts": "1\n2\n", "tests/a.test.ts": "1\n2\n3\n" });
    const hold = holdShow(lane === "onRunFinished");
    let id = "";
    let plant = () => {};
    const je = await jobEngine({
      exec: hold.exec,
      onCommand: ([program]) => {
        if (lane === "onRunFinished" && program === "final-tests") plant();
        return undefined;
      },
    });
    plant = () => plantLines(je, id, [{ cwd: repo, sha }]);
    const internals = je.engine as unknown as EngineInternals;
    const counting = vi.spyOn(internals, "measureFlows");
    const wakes = vi.spyOn(internals.dependencies, "wakeDependencyWaiters");
    try {
      id = await je.start();
      if (lane === "start") {
        await je.settled(id);
        await je.waitFor(id, (r) => Boolean(r.deliverySettledAt), "the delivery of the ended job");
        plantLines(je, id, [{ cwd: repo, sha }]);
        const logs = je.store.get(id)!.logs;
        await je.engine.start();
        await hold.shown;
        je.engine.dispose();
        hold.release();
        await counting.mock.results.at(-1)!.value;
        const run = je.store.get(id)!;
        expect(run.flows!.flows[0]!.measure).toBeUndefined();
        expect(run.logs).toEqual(logs);
      } else {
        await hold.shown;
        const logs = je.store.get(id)!.logs;
        je.engine.dispose();
        hold.release();
        await waitUntil(() => (wakes.mock.calls.length > 0 ? true : null), "the end of the job");
        const run = je.store.get(id)!;
        expect(run.flows!.flows[0]!.measure).toBeUndefined();
        expect(run.deliverySettledAt).toBeUndefined();
        expect(run.logs).toEqual(logs);
      }
    } finally {
      hold.release();
      await je.close();
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("counts a finished job that lacks counts when the engine starts", async () => {
    const je = await jobEngine();
    try {
      const id = await je.start();
      await je.settled(id);
      await je.waitFor(id, (r) => Boolean(r.deliverySettledAt), "the delivery of the ended job");
      const repo = path.join(je.dir, "repo");
      const sha = await gitRepo(repo, { "src/a.ts": "1\n2\n", "tests/a.test.ts": "1\n2\n3\n" });
      plantLines(je, id, [{ cwd: repo, sha }]);
      await je.engine.start();
      const run = await je.waitFor(id, (r) => Boolean(r.flows?.flows[0]?.measure), "the counts at start");
      expect(run.flows!.flows[0]!.measure).toMatchObject({ codeLines: 2, testLines: 3 });
    } finally {
      await je.close();
    }
  });

  it("keeps updatedAt and logs when start cannot count a flow", async () => {
    const je = await jobEngine();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const id = await je.start();
      await je.settled(id);
      await je.waitFor(id, (r) => Boolean(r.deliverySettledAt), "the delivery of the ended job");
      plantLines(je, id, [{ cwd: je.appDir, sha: "0".repeat(40) }]);
      const before = je.store.get(id)!;
      await je.engine.start();
      await waitUntil(() => (errors.mock.calls.some((call) => String(call[0]).includes("luồng")) ? true : null), "the count error");
      const after = je.store.get(id)!;
      expect(after.flows!.flows[0]!.measure).toBeUndefined();
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(after.logs).toEqual(before.logs);
    } finally {
      errors.mockRestore();
      await je.close();
    }
  });

  it("clears the counts before a job runs its flows again", async () => {
    let missing = true;
    let id = "";
    const seen: unknown[] = [];
    let read: () => unknown = () => undefined;
    const je = await jobEngine({
      onCommand: ([program]) => {
        if (program === "final-tests" && missing) throw new Error("no such program");
        if (program === "final-tests") seen.push(read());
        return undefined;
      },
    });
    read = () => je.store.get(id)?.flows?.flows[0]?.measure ?? null;
    try {
      id = await je.start();
      expect((await je.settled(id)).status).toBe("failed");
      je.store.mutate(id, (r) => {
        r.flows!.flows[0]!.measure = { at: NOW, codeLines: 1, testLines: 1 };
      });
      missing = false;
      je.engine.continueRun(id);
      await waitUntil(() => (seen.length > 0 ? true : null), "the final tests after the fix");
      expect(seen[0]).toBeNull();
    } finally {
      await je.close();
    }
  });
});
