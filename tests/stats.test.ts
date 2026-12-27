import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { defaultExec } from "../server/continuous-extras";
import { newFlow } from "../server/flows/runner";
import { flowStats, measureFlow, unmeasuredFlows } from "../server/model-stats";
import type { AdeRun } from "../shared/contracts";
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

  it("writes no counts once the plugin has stopped", async () => {
    const je = await jobEngine();
    try {
      const id = await je.start();
      await je.settled(id);
      await je.waitFor(id, (r) => Boolean(r.deliverySettledAt), "the delivery of the ended job");
      const repo = path.join(je.dir, "repo");
      const sha = await gitRepo(repo, { "src/a.ts": "1\n2\n", "tests/a.test.ts": "1\n2\n3\n" });
      plantLines(je, id, [{ cwd: repo, sha }]);
      await je.engine.start();
      je.engine.dispose();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(je.store.get(id)!.flows!.flows[0]!.measure).toBeUndefined();
    } finally {
      await je.close();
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
