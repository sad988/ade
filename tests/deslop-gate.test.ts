import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDeslopBaseline,
  gateCacheDirForRun,
  removeGateCacheForRun,
  runDeslopGate,
  type DeslopBaseline,
  type DeslopGateConfig,
} from "../server/gates/quality-gates";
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

async function writeFixture(cwd: string, diagnostics: ReturnType<typeof diag>[]): Promise<void> {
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
  it("uses a clean detached worktree of the base commit and removes it afterwards", async () => {
    const dir = await tmp();
    const repo = path.join(dir, "repo");
    await initRepo(repo);
    const cacheRoot = path.join(dir, "gate-cache");

    const baseline = await computeDeslopBaseline({
      runId: "run-1",
      cwd: repo,
      useWorktree: true,
      config: config(),
      cacheRoot,
    });

    const cacheDir = gateCacheDirForRun("run-1", cacheRoot);
    expect(baseline.source).toBe("worktree");
    expect(baseline.issues).toEqual([issue("long-file", "src/old.ts")]);
    expect(baseline.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(path.basename(baseline.allowPath)).toBe("base-1.allow");
    expect(existsSync(path.join(cacheDir, "base-1"))).toBe(false);
    expect(existsSync(baseline.allowPath)).toBe(true);

    // Dirty debt in the target cwd does not enter the clean baseline: the allow list still
    // contains only the committed diagnostic, so a new finding stays counted.
    await writeFixture(repo, [diag("long-file", "src/old.ts"), diag("shallow-module", "src/new.ts")]);
    const failed = await runDeslopGate({
      cwd: repo,
      taskId: "task-1",
      attempts: 1,
      baseline,
      priorResults: [],
      config: config(),
    });
    expect(failed.status).toBe("failed");
    expect(failed.counted).toEqual([issue("shallow-module", "src/new.ts")]);
    expect(failed.inherited).toEqual([]);

    await writeFixture(repo, [diag("long-file", "src/old.ts")]);
    const passed = await runDeslopGate({
      cwd: repo,
      taskId: "task-1",
      attempts: 2,
      baseline,
      priorResults: [failed],
      config: config(),
    });
    expect(passed.status).toBe("passed");
    expect(passed.counted).toEqual([]);

    await removeGateCacheForRun("run-1", cacheRoot);
    expect(existsSync(cacheDir)).toBe(false);
  });

  it("baselines a non-worktree cwd as-is, warns, reuses the slot and recreates a missing allow file", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("wide-directory", "src/")]);
    const cacheRoot = path.join(dir, "gate-cache");

    const first = await computeDeslopBaseline({
      runId: "run-2",
      cwd,
      useWorktree: false,
      config: config(),
      cacheRoot,
    });
    expect(first.source).toBe("cwd");
    expect(first.warning).toMatch(/current contents/i);
    expect(first.issues).toEqual([issue("wide-directory", "src/")]);
    expect(existsSync(path.join(gateCacheDirForRun("run-2", cacheRoot), "base-1"))).toBe(false);

    await writeFixture(cwd, [diag("wide-directory", "src/"), diag("long-file", "src/a.ts")]);
    await rm(first.allowPath);
    const second = await computeDeslopBaseline({
      runId: "run-2",
      cwd,
      useWorktree: false,
      config: config(),
      cacheRoot,
    });
    expect(second.allowPath).toBe(first.allowPath);
    expect(second.issues).toEqual([issue("wide-directory", "src/"), issue("long-file", "src/a.ts")]);
  });
});

describe("runDeslopGate", () => {
  it("passes only when deslop reports ok and attributes by (lint, key)", async () => {
    const dir = await tmp();
    const cwd = path.join(dir, "ws");
    await mkdir(cwd, { recursive: true });
    await writeFixture(cwd, [diag("shallow-module", "x"), diag("wide-directory", "x")]);
    const allowPath = await writeAllow(cwd);
    const baseline: DeslopBaseline = { allowPath, issues: [], source: "cwd", cwd };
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
    const baseline: DeslopBaseline = { allowPath, issues: [], source: "cwd", cwd };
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
    const baseline: DeslopBaseline = { allowPath, issues: [], source: "cwd", cwd };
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
      source: "cwd",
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
    const baseline: DeslopBaseline = { allowPath, issues: [], source: "cwd", cwd };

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
});
