import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDeslopBaseline,
  flowDeslopFindings,
  gateCacheDirForRun,
  removeGateCacheForRun,
  runDeslopGate,
  type DeslopBaseline,
  type DeslopGateConfig,
} from "../server/gates/quality-gates";
import { changedSince, chargedTo, concerns, readFinding, type DeslopFinding } from "../server/gates/deslop-scope";
import type { GateIssue, GateResult } from "../shared/contracts";

const execFileP = promisify(execFile);
const FAKE_DESLOP = path.join(__dirname, "fixtures", "fake-deslop.mjs");
const tmpDirs: string[] = [];

async function tmp(prefix = "ade-deslop-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const diag = (lint: string, key: string) => ({ lint, key, message: `${lint}: ${key}` });
const issue = (lint: string, key: string): GateIssue => ({ lint, key });

function config(overrides: Partial<DeslopGateConfig> = {}): DeslopGateConfig {
  return { binaryPath: FAKE_DESLOP, lang: "auto", ignoreLints: [], timeoutSeconds: 30, ...overrides };
}

async function writeFixture(cwd: string, diagnostics: (ReturnType<typeof diag> & { file?: string | null; notes?: string[] })[]): Promise<void> {
  await writeFile(path.join(cwd, ".deslop-fixture.json"), `${JSON.stringify({ diagnostics }, null, 2)}\n`, "utf8");
}

async function writeAllow(cwd: string, entries: string[] = []): Promise<string> {
  const allowPath = path.join(cwd, "base.allow");
  await writeFile(
    allowPath,
    ["# Existing architectural debt suppressed by `deslop-please --allow`.", ...entries].join("\n") + "\n",
    "utf8",
  );
  return allowPath;
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileP("git", ["init", "-q"], { cwd: dir });
  await writeFixture(dir, [diag("long-file", "src/old.ts")]);
  await execFileP("git", ["add", "."], { cwd: dir });
  await execFileP("git", ["commit", "-qm", "init"], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "ADE Test",
      GIT_AUTHOR_EMAIL: "ade-test@example.com",
      GIT_COMMITTER_NAME: "ADE Test",
      GIT_COMMITTER_EMAIL: "ade-test@example.com",
    },
  });
}

function priorGate(overrides: Partial<GateResult>): GateResult {
  return {
    gate: "deslop",
    taskId: "task-a",
    cwd: "/repo",
    status: "failed",
    attempts: 1,
    counted: [],
    inherited: [],
    at: "2026-12-22T00:00:00.000Z",
    finished: true,
    ...overrides,
  };
}

describe("computeDeslopBaseline", () => {
  it("notes the debt where the job works, once, and charges only findings in changed files", async () => {
    const dir = await tmp();
    const repo = path.join(dir, "repo");
    await initRepo(repo);
    const cacheRoot = path.join(dir, "gate-cache");
    // Found only because the setup generated something: not in the commit, but old debt all the same.
    const generated = diag("module-cycle", "app/a,app/b");
    await writeFixture(repo, [diag("long-file", "src/old.ts"), generated]);
    const input = { runId: "run-1", cwd: repo, config: config(), cacheRoot };
    const baseline = await computeDeslopBaseline(input);
    expect(baseline.issues).toEqual([issue("long-file", "src/old.ts"), issue("module-cycle", "app/a,app/b")]);
    expect(baseline.baseCommit).toMatch(/^[0-9a-f]{40}$/);

    await mkdir(path.join(repo, "src"));
    await writeFile(path.join(repo, "src/new.ts"), "x\n");
    const elsewhere = { ...diag("module-cycle", "app/c,app/d"), file: "app/c.ts", notes: ["app/c.ts:1:1: `c` uses `d`"] };
    await writeFixture(repo, [generated, elsewhere, diag("wide-directory", "src/")]);
    // Read again after a restart, and not taken anew from the changed code.
    expect(await computeDeslopBaseline(input)).toEqual(baseline);
    const run = () => runDeslopGate({ cwd: repo, taskId: "L1", attempts: 1, baseline, config: config() });
    expect(await run()).toMatchObject({
      status: "failed",
      counted: [issue("wide-directory", "src/")],
      inherited: [issue("module-cycle", "app/c,app/d")],
    });
    await writeFixture(repo, [generated, elsewhere]);
    expect(await run()).toMatchObject({ status: "passed", counted: [], inherited: [issue("module-cycle", "app/c,app/d")] });

    await removeGateCacheForRun("run-1", cacheRoot);
    expect(existsSync(gateCacheDirForRun("run-1", cacheRoot))).toBe(false);
  });

  it("has nothing against a repository without code", async () => {
    const dir = await tmp();
    const binaryPath = path.join(dir, "deslop");
    await writeFile(binaryPath, "#!/bin/sh\necho 'deslop-please: no Rust, TypeScript or C++ workspace found in `x`' >&2\nexit 2\n", { mode: 0o755 });
    const settings = config({ binaryPath });
    const baseline = await computeDeslopBaseline({ runId: "run-2", cwd: dir, config: settings, cacheRoot: path.join(dir, "cache") });
    expect(baseline.issues).toEqual([]);
    expect((await runDeslopGate({ cwd: dir, taskId: "L1", attempts: 1, baseline, config: settings })).status).toBe("skipped");
  });
});

describe("concerns", () => {
  const finding = (value: Record<string, unknown>) => readFinding(value)!;
  it.each([
    ["a place in a changed file", { lint: "field-leak", key: "A::b", file: "x.ts", notes: ["src/a.ts:3:1: `b`"] }, true],
    ["places elsewhere", { lint: "field-leak", key: "A::b", file: "x.ts", notes: ["y.ts:3:1: `b`"] }, false],
    ["places that are not all named", { lint: "field-leak", key: "A::b", file: "x.ts", notes: ["and 7 more places"] }, true],
    ["a circle of other modules", { lint: "module-cycle", key: "web/app/a,web/app/b", file: "app/a/x.ts", notes: ["and 7 more places"] }, false],
    ["a circle with a changed module", { lint: "module-cycle", key: "web/app/a,web/src", file: "app/a/x.ts", notes: ["and 7 more places"] }, true],
    ["a folder of a changed file", { lint: "wide-directory", key: "src/", file: null, notes: [] }, true],
    ["another folder", { lint: "wide-directory", key: "lib/", file: null, notes: [] }, false],
    ["a Java module by its name", { lint: "shallow-module", key: "core.vn.company.sales.model", file: null, notes: [] }, true],
  ])("%s", (_name, value, expected) => {
    expect(concerns(finding(value), ["src/a.ts", "core/src/main/java/vn/company/sales/model/Order.java"])).toBe(expected);
  });
});

describe("runDeslopGate", () => {
  it("passes only when deslop reports ok and attributes by (lint, key)", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("shallow-module", "x"), diag("wide-directory", "x")]);
    const allowPath = await writeAllow(cwd);
    const baseline: DeslopBaseline = { allowPath, issues: [], cwd };
    const ownedByOther = priorGate({
      taskId: "task-a",
      cwd,
      status: "failed",
      counted: [issue("shallow-module", "x")],
    });
    const unfinished = priorGate({
      taskId: "task-b",
      cwd,
      status: "running",
      finished: false,
      counted: [issue("wide-directory", "x")],
    });

    const result = await runDeslopGate({
      cwd,
      taskId: "task-c",
      attempts: 1,
      baseline,
      priorResults: [ownedByOther, unfinished],
      config: config(),
      now: () => "2026-12-22T01:02:03.000Z",
    });

    expect(result.status).toBe("failed");
    expect(result.finished).toBe(true);
    expect(result.at).toBe("2026-12-22T01:02:03.000Z");
    expect(result.counted).toEqual([issue("wide-directory", "x")]);
    expect(result.inherited).toEqual([issue("shallow-module", "x")]);

    // The task that owns the finding does not inherit it from its own earlier attempt.
    const ownerRetry = await runDeslopGate({
      cwd,
      taskId: "task-a",
      attempts: 2,
      baseline,
      priorResults: [ownedByOther],
      config: config(),
    });
    expect(ownerRetry.counted).toEqual([issue("shallow-module", "x"), issue("wide-directory", "x")]);
    expect(ownerRetry.inherited).toEqual([]);
  });

  it("inherits from each other task's latest finished result, not superseded attempts", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("long-file", "fixed.ts"), diag("tangle", "owned.ts")]);
    const allowPath = await writeAllow(cwd);
    const baseline: DeslopBaseline = { allowPath, issues: [], cwd };
    const priors: GateResult[] = [
      priorGate({ taskId: "task-a", cwd, status: "failed", counted: [issue("long-file", "fixed.ts")] }),
      priorGate({
        taskId: "task-a",
        cwd,
        status: "passed",
        attempts: 2,
        counted: [],
        inherited: [],
      }),
      priorGate({ taskId: "task-b", cwd, status: "failed", counted: [issue("tangle", "owned.ts")] }),
    ];

    const result = await runDeslopGate({
      cwd,
      taskId: "task-c",
      attempts: 1,
      baseline,
      priorResults: priors,
      config: config(),
    });

    expect(result.status).toBe("failed");
    expect(result.counted).toEqual([issue("long-file", "fixed.ts")]);
    expect(result.inherited).toEqual([issue("tangle", "owned.ts")]);
  });

  it("keeps ownership with the counting task across A1 → B1 → A2 → B2 retries", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("tangle", "x.ts")]);
    const allowPath = await writeAllow(cwd);
    const baseline: DeslopBaseline = { allowPath, issues: [], cwd };
    const tangle = issue("tangle", "x.ts");

    // A1 counts the finding; B1 (seeing A1) inherits it.
    const a1 = await runDeslopGate({
      cwd,
      taskId: "task-a",
      attempts: 1,
      baseline,
      priorResults: [],
      config: config(),
    });
    expect(a1.status).toBe("failed");
    expect(a1.counted).toEqual([tangle]);
    expect(a1.inherited).toEqual([]);

    const b1 = await runDeslopGate({
      cwd,
      taskId: "task-b",
      attempts: 1,
      baseline,
      priorResults: [a1],
      config: config(),
    });
    expect(b1.status).toBe("failed");
    expect(b1.counted).toEqual([]);
    expect(b1.inherited).toEqual([tangle]);

    // A2 must still count the finding: B1's inherited copy is not a new owner.
    const a2 = await runDeslopGate({
      cwd,
      taskId: "task-a",
      attempts: 2,
      baseline,
      priorResults: [a1, b1],
      config: config(),
    });
    expect(a2.status).toBe("failed");
    expect(a2.counted).toEqual([tangle]);
    expect(a2.inherited).toEqual([]);

    // B2 still inherits it from A's latest counted result.
    const b2 = await runDeslopGate({
      cwd,
      taskId: "task-b",
      attempts: 2,
      baseline,
      priorResults: [a1, b1, a2],
      config: config(),
    });
    expect(b2.status).toBe("failed");
    expect(b2.counted).toEqual([]);
    expect(b2.inherited).toEqual([tangle]);

    // An `error` result carries no attribution: it must not supersede the owner's failed
    // result and drop the finding's ownership.
    const aError = priorGate({
      taskId: "task-a",
      cwd,
      status: "error",
      attempts: 3,
      counted: [],
      inherited: [],
    });
    const b3 = await runDeslopGate({
      cwd,
      taskId: "task-b",
      attempts: 3,
      baseline,
      priorResults: [a1, b1, a2, aError],
      config: config(),
    });
    expect(b3.status).toBe("failed");
    expect(b3.counted).toEqual([]);
    expect(b3.inherited).toEqual([tangle]);
  });

  it("honors ignoreLints and returns an empty counted list when the allow list covers debt", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("wide-directory", "src/"), diag("long-file", "src/a.ts")]);
    const allowPath = await writeAllow(cwd, ["long-file src/a.ts"]);
    const baseline: DeslopBaseline = {
      allowPath,
      issues: [issue("long-file", "src/a.ts")],
      cwd,
    };

    const result = await runDeslopGate({
      cwd,
      taskId: "task-1",
      attempts: 1,
      baseline,
      config: config({ ignoreLints: ["wide-directory"] }),
    });
    expect(result.status).toBe("passed");
    expect(result.counted).toEqual([]);
  });

  it("reports status error (not green) when the deslop binary is missing", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    const allowPath = await writeAllow(cwd);
    const baseline: DeslopBaseline = { allowPath, issues: [], cwd };

    const result = await runDeslopGate({
      cwd,
      taskId: "task-1",
      attempts: 1,
      baseline,
      config: config({ binaryPath: path.join(dir, "missing-deslop-please") }),
    });
    expect(result.status).toBe("error");
    expect(result.finished).toBe(true);
    expect(result.counted).toEqual([]);
    expect(result.outputTail).toContain("missing-deslop-please");
  });

  it("charges a modified file of the job, not only added ones", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/old.ts"), "edited\n");
    await writeFixture(repo, [diag("long-file", "src/old.ts")]);
    await writeFile(baseline.allowPath, "# no debt\n", "utf8");
    const result = await runDeslopGate({ cwd: repo, taskId: "L1", attempts: 1, baseline: { ...baseline, issues: [] }, config: config() });
    expect(result).toMatchObject({ status: "failed", counted: [issue("long-file", "src/old.ts")], inherited: [] });
  });

  it("gives an exact verdict for a folder finding, a modified file and an unchanged file", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/old.ts"), "edited\n");
    await writeFile(baseline.allowPath, "# no debt\n", "utf8");
    await writeFixture(repo, [diag("tangle", "lib/x.ts"), diag("wide-directory", "src/"), diag("long-file", "src/old.ts")]);
    const result = await runDeslopGate({ cwd: repo, taskId: "L1", attempts: 1, baseline: { ...baseline, issues: [] }, config: config() });
    expect({ status: result.status, counted: result.counted, inherited: result.inherited }).toEqual({
      status: "failed",
      counted: [issue("wide-directory", "src/"), issue("long-file", "src/old.ts")],
      inherited: [issue("tangle", "lib/x.ts")],
    });
  });

  it("returns an identical result when the same input is run again", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/old.ts"), "edited\n");
    await writeFile(baseline.allowPath, "# no debt\n", "utf8");
    await writeFixture(repo, [diag("tangle", "lib/x.ts"), diag("wide-directory", "src/"), diag("long-file", "src/old.ts")]);
    const input = {
      cwd: repo,
      taskId: "L1",
      attempts: 1,
      baseline: { ...baseline, issues: [] },
      config: config(),
      priorResults: [priorGate({ taskId: "task-b", cwd: repo, status: "failed", counted: [issue("tangle", "lib/x.ts")] })],
      now: () => "2026-12-30T00:00:00.000Z",
    };
    const first = await runDeslopGate(input);
    expect({ status: first.status, counted: first.counted, inherited: first.inherited }).toEqual({
      status: "failed",
      counted: [issue("wide-directory", "src/"), issue("long-file", "src/old.ts")],
      inherited: [issue("tangle", "lib/x.ts")],
    });
    expect(await runDeslopGate(input)).toEqual(first);
  });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "ADE Test",
  GIT_AUTHOR_EMAIL: "ade-test@example.com",
  GIT_COMMITTER_NAME: "ADE Test",
  GIT_COMMITTER_EMAIL: "ade-test@example.com",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileP("git", args, { cwd, env: GIT_ENV })).stdout;
}

/** A repository with one commit holding `src/old.ts`, and the baseline taken at that commit. */
async function flowRepo(): Promise<{ dir: string; repo: string; baseline: DeslopBaseline }> {
  const dir = await tmp();
  const repo = path.join(dir, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await git(repo, "init", "-q");
  await writeFile(path.join(repo, "src/old.ts"), "old\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "base");
  const allowPath = path.join(dir, "base.allow");
  await writeFile(allowPath, "# Existing architectural debt suppressed by `deslop-please --allow`.\nlong-file src/old.ts\n", "utf8");
  const baseCommit = (await git(repo, "rev-parse", "HEAD")).trim();
  return { dir, repo, baseline: { allowPath, issues: [issue("long-file", "src/old.ts")], cwd: repo, baseCommit } };
}

describe("changedSince", () => {
  it("lists files changed since the base, and with addedOnly only the added ones", async () => {
    const dir = await tmp();
    const repo = path.join(dir, "repo");
    await mkdir(path.join(repo, "src"), { recursive: true });
    await git(repo, "init", "-q");
    await writeFile(path.join(repo, "src/old.ts"), "old\n");
    await writeFile(path.join(repo, "src/gone.ts"), "gone\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    const base = (await git(repo, "rev-parse", "HEAD")).trim();
    await writeFile(path.join(repo, "src/old.ts"), "changed\n");
    await git(repo, "rm", "-q", "src/gone.ts");
    await writeFile(path.join(repo, "src/new.ts"), "new\n");
    await git(repo, "add", "src/new.ts");
    await writeFile(path.join(repo, "src/loose.ts"), "loose\n");

    expect(await changedSince(repo, base)).toEqual(["src/gone.ts", "src/new.ts", "src/old.ts", "src/loose.ts"]);
    expect(await changedSince(repo, base, true)).toEqual(["src/new.ts", "src/loose.ts"]);
  });

  it("keeps a staged rename as an added file, so git does not report it only as a rename", async () => {
    const dir = await tmp();
    const repo = path.join(dir, "repo");
    await mkdir(path.join(repo, "src"), { recursive: true });
    await git(repo, "init", "-q");
    await writeFile(path.join(repo, "src/old.ts"), "one\ntwo\nthree\nfour\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    const base = (await git(repo, "rev-parse", "HEAD")).trim();
    await git(repo, "mv", "src/old.ts", "src/moved.ts");

    expect(await changedSince(repo, base, true)).toEqual(["src/moved.ts"]);
  });

  it("lists a new untracked file as added, and leaves out a deleted file", async () => {
    const dir = await tmp();
    const repo = path.join(dir, "repo");
    await mkdir(path.join(repo, "src"), { recursive: true });
    await git(repo, "init", "-q");
    await writeFile(path.join(repo, "src/gone.ts"), "gone\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "base");
    const base = (await git(repo, "rev-parse", "HEAD")).trim();
    await git(repo, "rm", "-q", "src/gone.ts");
    // git removes the emptied src/ directory with its last file, so the new file needs it back.
    await mkdir(path.join(repo, "src"), { recursive: true });
    await writeFile(path.join(repo, "src/fresh.ts"), "fresh\n");

    expect(await changedSince(repo, base, true)).toEqual(["src/fresh.ts"]);
    expect(await changedSince(repo, base)).toEqual(["src/gone.ts", "src/fresh.ts"]);
  });
});

describe("chargedTo", () => {
  const finding = (value: Record<string, unknown>) => readFinding(value)!;
  it.each([
    ["one module named in a file of mine", { lint: "long-file", key: "src/a.ts", file: "src/a.ts", notes: [] }, ["src/a.ts"], [], true],
    ["one module named in mine and in a file of another flow", { lint: "field-leak", key: "A::b", file: "src/a.ts", notes: ["src/b.ts:1:1: `b`"] }, ["src/a.ts"], ["src/b.ts"], false],
    ["shortened one module named in mine, the rest elsewhere", { lint: "field-leak", key: "A::b", file: "src/a.ts", notes: ["and 4 more places"] }, ["src/a.ts"], ["lib/z.ts"], true],
    ["a circle naming files of mine and of another flow", { lint: "module-cycle", key: "app/a,app/b", file: "app/a/x.ts", notes: ["app/b/y.ts:1:1: `b`"] }, ["app/a/x.ts"], ["app/b/y.ts"], false],
    ["shortened one module naming only a file outside mine", { lint: "field-leak", key: "A::b", file: "src/z.ts", notes: ["and 2 more places"] }, ["src/a.ts"], [], false],
    ["shortened folder key naming only a file outside mine, the folder holding a file of mine", { lint: "field-leak", key: "src/", file: "src/x.ts", notes: ["and 2 more places"] }, ["src/a.ts"], [], false],
    ["shortened file key naming only a file outside mine, a folder holding a file of mine", { lint: "long-file", key: "src/x.ts", file: "src/x.ts", notes: ["and 2 more places"] }, ["src/a.ts"], [], false],
    ["shortened folder key naming a file of mine", { lint: "field-leak", key: "src/", file: "src/a.ts", notes: ["and 2 more places"] }, ["src/a.ts"], [], true],
    ["shortened circle with a module of mine", { lint: "module-cycle", key: "web/app/a,web/src", file: "x.ts", notes: ["and 7 more places"] }, ["src/a.ts"], [], true],
    ["folder holding a file of mine and of another flow", { lint: "wide-directory", key: "src/", file: null, notes: [] }, ["src/a.ts"], ["src/b.ts"], false],
    ["folder holding a file of mine only", { lint: "wide-directory", key: "src/", file: null, notes: [] }, ["src/a.ts"], ["lib/b.ts"], true],
    ["folder of neither flow", { lint: "wide-directory", key: "lib/", file: null, notes: [] }, ["src/a.ts"], [], false],
    ["file of neither flow", { lint: "long-file", key: "src/a.ts", file: "src/a.ts", notes: [] }, ["src/b.ts"], [], false],
  ])("%s", (_name, value, mine, pending, expected) => {
    expect(chargedTo(finding(value), mine, pending)).toBe(expected);
  });

  it("FP-1: no finding is charged to both flows, and without pending files the charge is concerns(mine) except for a shortened one-module finding", () => {
    const files = ["src/a.ts", "src/b.ts", "lib/c.ts"];
    const keys = ["src/", "lib/", "A::b", "src/a.ts", "app/a,web/src", "app/a,app/b"];
    const violations: string[] = [];
    let checked = 0;
    let gapCases = 0;
    // Each file is mine, pending or neither: 3^3 placements.
    for (let placement = 0; placement < 27; placement += 1) {
      const mine: string[] = [];
      const pending: string[] = [];
      files.forEach((file, i) => {
        const side = Math.floor(placement / 3 ** i) % 3;
        if (side === 0) mine.push(file);
        else if (side === 1) pending.push(file);
      });
      // Every subset of files the finding names; the first one is its `file`, the rest are places.
      for (let subset = 0; subset < 8; subset += 1) {
        const named = files.filter((_, i) => ((subset >> i) & 1) === 1);
        for (const shortened of [false, true]) {
          for (const key of keys) {
            const notes = named.slice(1).map((file) => `${file}:1:1: \`x\``);
            if (shortened) notes.push("and 2 more places");
            const f: DeslopFinding = readFinding({ lint: "field-leak", key, file: named[0] ?? null, notes })!;
            checked += 1;
            const label = JSON.stringify({ key: f.key, files: f.files, shortened: f.shortened, mine, pending });
            if (chargedTo(f, mine, pending) && chargedTo(f, pending, mine)) violations.push(`both: ${label}`);
            if (pending.length > 0) continue;
            const gap = f.shortened && f.key.split(",").length === 1 && f.files.length > 0 && !f.files.some((file) => mine.includes(file));
            if (gap) gapCases += 1;
            const expected = gap ? false : concerns(f, mine);
            if (chargedTo(f, mine, []) !== expected) violations.push(`empty pending: ${label}`);
          }
        }
      }
    }
    expect(checked).toBe(27 * 8 * 2 * keys.length);
    // A gap case where concerns(mine) is true: the folder covers a file of mine, but the finding names only a file outside it.
    const folderGap = readFinding({ lint: "field-leak", key: "src/", file: "src/x.ts", notes: ["and 2 more places"] })!;
    expect(concerns(folderGap, ["src/a.ts"])).toBe(true);
    expect(chargedTo(folderGap, ["src/a.ts"], [])).toBe(false);
    expect(violations).toEqual([]);
    expect(gapCases).toBeGreaterThan(0);
  });
});

describe("flowDeslopFindings", () => {
  it("charges a flow with its new findings: not the baseline, not another flow's files, not a folder shared with them", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/mine.ts"), "mine\n");
    await writeFile(path.join(repo, "src/theirs.ts"), "theirs\n");
    await writeFixture(repo, [
      diag("long-file", "src/old.ts"),
      { ...diag("long-file", "src/mine.ts"), file: "src/mine.ts", notes: [] },
      { ...diag("long-file", "src/theirs.ts"), file: "src/theirs.ts", notes: [] },
      diag("wide-directory", "src/"),
      { ...diag("field-leak", "A::b"), file: "src/mine.ts", notes: ["and 3 more places"] },
      { ...diag("field-leak", "B::c"), file: "src/theirs.ts", notes: ["src/mine.ts:2:1: `c`"] },
    ]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config(),
      isMine: (abs) => abs === path.join(repo, "src/mine.ts"),
      // mine.ts is also listed as pending: a file that is both counts as mine.
      isPending: (abs) => abs === path.join(repo, "src/theirs.ts") || abs === path.join(repo, "src/mine.ts"),
    });
    expect(result).toEqual({
      findings: [
        { lint: "long-file", key: "src/mine.ts", shortened: false, files: ["src/mine.ts"] },
        { lint: "field-leak", key: "A::b", shortened: true, files: ["src/mine.ts"] },
      ],
    });
  });

  it("names the files of a folder finding that the flow owns when no other flow is pending", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/mine.ts"), "mine\n");
    await writeFile(path.join(repo, "src/theirs.ts"), "theirs\n");
    const fixture = [
      { ...diag("long-file", "src/theirs.ts"), file: "src/theirs.ts", notes: [] },
      { ...diag("long-file", "src/mine.ts"), file: "src/mine.ts", notes: [] },
      diag("wide-directory", "src/"),
      { ...diag("field-leak", "B::c"), file: "src/theirs.ts", notes: ["src/mine.ts:2:1: `c`"] },
    ];
    await writeFixture(repo, fixture);
    const owned = (abs: string) => abs === path.join(repo, "src/mine.ts") || abs === path.join(repo, "src/theirs.ts");
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config({ ignoreLints: ["field-leak"] }),
      isMine: owned,
      isPending: () => false,
    });
    expect(result).toEqual({
      findings: [
        { lint: "long-file", key: "src/theirs.ts", shortened: false, files: ["src/theirs.ts"] },
        { lint: "long-file", key: "src/mine.ts", shortened: false, files: ["src/mine.ts"] },
        { lint: "wide-directory", key: "src/", shortened: false, files: ["src/mine.ts", "src/theirs.ts"] },
      ],
    });
    // Lint and key of each finding are those of the fixture entry it came from; the last entry is ignored.
    expect(result.findings.map(({ lint, key }) => ({ lint, key }))).toEqual(
      fixture.slice(0, 3).map(({ lint, key }) => ({ lint, key })),
    );
  });

  it("charges a finding in a modified file of the flow, but a folder key only by files added since the base", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/old.ts"), "edited\n");
    await writeFile(baseline.allowPath, "# no debt\n", "utf8");
    await writeFixture(repo, [
      { ...diag("long-file", "src/old.ts"), file: "src/old.ts", notes: [] },
      diag("wide-directory", "src/"),
    ]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline: { ...baseline, issues: [] },
      config: config(),
      isMine: (abs) => abs === path.join(repo, "src/old.ts"),
      isPending: () => false,
    });
    expect(result).toEqual({
      findings: [{ lint: "long-file", key: "src/old.ts", shortened: false, files: ["src/old.ts"] }],
    });
  });

  it("runs deslop with the allow list only, and drops ignored lints from the verdict instead of passing them on", async () => {
    const { dir, repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/mine.ts"), "mine\n");
    const argvFile = path.join(dir, "argv.txt");
    const reportFile = path.join(dir, "report.json");
    const report = {
      ok: false,
      diagnostics: [
        { lint: "wide-directory", key: "src/", file: null, notes: [], message: "ignored" },
        { lint: "long-file", key: "src/mine.ts", file: "src/mine.ts", notes: [], message: "kept" },
      ],
    };
    await writeFile(reportFile, JSON.stringify(report), "utf8");
    const binaryPath = path.join(dir, "recording-deslop");
    await writeFile(binaryPath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\ncat '${reportFile}'\n`, { mode: 0o755 });

    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config({ binaryPath, ignoreLints: ["wide-directory"] }),
      isMine: (abs) => abs === path.join(repo, "src/mine.ts"),
      isPending: () => false,
    });

    expect(await readFile(argvFile, "utf8")).toBe(`--json\n--allow\n${baseline.allowPath}\n`);
    expect(result).toEqual({ findings: [{ lint: "long-file", key: "src/mine.ts", shortened: false, files: ["src/mine.ts"] }] });
  });

  it("charges a folder key by a new untracked file of the flow", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/new.ts"), "new\n");
    await writeFixture(repo, [diag("wide-directory", "src/")]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config(),
      isMine: (abs) => abs === path.join(repo, "src/new.ts"),
      isPending: () => false,
    });
    expect(result).toEqual({ findings: [{ lint: "wide-directory", key: "src/", shortened: false, files: ["src/new.ts"] }] });
  });

  it("keeps a shortened one-module finding that names only files outside the flow out of its verdict", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/mine.ts"), "mine\n");
    await writeFixture(repo, [{ ...diag("field-leak", "A::b"), file: "src/other.ts", notes: ["and 2 more places"] }]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config(),
      isMine: (abs) => abs === path.join(repo, "src/mine.ts"),
      isPending: () => false,
    });
    expect(result).toEqual({ findings: [] });
  });

  it("keeps a shortened folder finding that names only files outside the flow out of its verdict", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFile(path.join(repo, "src/mine.ts"), "mine\n");
    await writeFixture(repo, [{ ...diag("field-leak", "src/"), file: "src/other.ts", notes: ["and 2 more places"] }]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline,
      config: config(),
      isMine: (abs) => abs === path.join(repo, "src/mine.ts"),
      isPending: () => false,
    });
    expect(result).toEqual({ findings: [] });
  });

  it("has no verdict without a baseline commit", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFixture(repo, [diag("long-file", "src/mine.ts")]);
    const args = { cwd: repo, config: config(), isMine: () => true, isPending: () => false };
    const noCommit = { allowPath: baseline.allowPath, issues: baseline.issues, cwd: baseline.cwd };
    const expected = { findings: [], problem: "no deslop baseline commit for this job" };
    expect(await flowDeslopFindings({ ...args })).toEqual(expected);
    expect(await flowDeslopFindings({ ...args, baseline: noCommit })).toEqual(expected);
  });

  it("has no verdict when the deslop binary is missing or its report cannot be read", async () => {
    const { dir, repo, baseline } = await flowRepo();
    await writeFixture(repo, [diag("long-file", "src/mine.ts")]);
    const args = { cwd: repo, baseline, isMine: () => true, isPending: () => false };
    const missing = await flowDeslopFindings({ ...args, config: config({ binaryPath: path.join(dir, "missing-deslop") }) });
    expect(missing.findings).toEqual([]);
    expect(missing.problem).toMatch(/^deslop-please unavailable: /);

    const garbled = path.join(dir, "garbled-deslop");
    await writeFile(garbled, "#!/bin/sh\necho nope\n", { mode: 0o755 });
    expect(await flowDeslopFindings({ ...args, config: config({ binaryPath: garbled }) })).toEqual({
      findings: [],
      problem: "deslop-please report unreadable: nope",
    });
  });

  it("has no problem and no findings in a repository without code", async () => {
    const { dir, repo, baseline } = await flowRepo();
    const binaryPath = path.join(dir, "no-code-deslop");
    await writeFile(binaryPath, "#!/bin/sh\necho 'deslop-please: no Rust, TypeScript or C++ workspace found in `x`' >&2\nexit 2\n", { mode: 0o755 });
    expect(
      await flowDeslopFindings({ cwd: repo, baseline, config: config({ binaryPath }), isMine: () => true, isPending: () => false }),
    ).toEqual({ findings: [] });
  });

  it("has no findings and no problem when deslop reports nothing new", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFixture(repo, [diag("long-file", "src/old.ts")]);
    expect(
      await flowDeslopFindings({ cwd: repo, baseline, config: config(), isMine: () => true, isPending: () => false }),
    ).toEqual({ findings: [] });
  });

  it("has no verdict when git cannot list the changed files", async () => {
    const { repo, baseline } = await flowRepo();
    await writeFixture(repo, [diag("long-file", "src/mine.ts")]);
    const result = await flowDeslopFindings({
      cwd: repo,
      baseline: { ...baseline, baseCommit: "0".repeat(40) },
      config: config(),
      isMine: () => true,
      isPending: () => false,
    });
    expect(result.findings).toEqual([]);
    expect(result.problem).toMatch(/^git diff failed in /);
  });
});
