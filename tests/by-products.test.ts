import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { submodulesOf } from "../server/by-products";
import { defaultExec, type ExecFn } from "../server/continuous-extras";
import { deliverRun } from "../server/engine/deliver-run";
import type { AdeRun } from "../shared/contracts";

const run = promisify(execFile);
const OPTIONS = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"];
const exec: ExecFn = (file, args, options) => defaultExec(file, [...OPTIONS, ...args], options);
const git = async (cwd: string, ...args: string[]) => (await run("git", [...OPTIONS, ...args], { cwd })).stdout.trim();

let dir: string;
let repo: string;
let api: string;
const write = async (file: string, text: string) => {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await writeFile(path.join(repo, file), text);
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ade-by-products-"));
  repo = path.join(dir, "work");
  api = path.join(repo, "src/api");
  for (const name of ["api", "work"]) {
    await mkdir(path.join(dir, name));
    await git(path.join(dir, name), "init", "-q", "-b", "ade/run_a-job");
    await writeFile(path.join(dir, name, "code.ts"), "1\n");
    await git(path.join(dir, name), "add", "-A");
    await git(path.join(dir, name), "commit", "-qm", "init");
  }
  await git(repo, "submodule", "--quiet", "add", path.join(dir, "api"), "src/api");
  await git(repo, "commit", "-qm", "submodule");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const deliver = async () => {
  const job = {
    id: "run_a",
    title: "Job",
    goal: "Job",
    targets: [{ workspaceId: "w", cwd: repo, isGit: true }],
    createdWorkspaceIds: ["w"],
    executions: [{ taskId: "L1", title: "L1", targetCwd: repo, status: "completed" }],
  } as unknown as AdeRun;
  return (await deliverRun(job, exec, { dir: path.join(dir, "kept"), formalDir: "formal" }))[0]!;
};

it("commits the result and moves models and artifacts away, in submodules too", async () => {
  expect(await submodulesOf(repo, exec)).toEqual([api]);
  await write("code.ts", "2\n");
  await write("formal/flows/L1/src/Lib.antt", "model\n");
  await write(".artifacts/checks/result.json", "{}\n");
  await write("src/api/.artifacts/log.txt", "log\n");
  const entry = await deliver();
  expect(entry.error).toBeUndefined();
  expect(entry.excluded).toBeUndefined();
  expect(entry.kept?.files.sort()).toEqual([".artifacts/checks/result.json", "formal/flows/L1/src/Lib.antt", "src/api/.artifacts/log.txt"]);
  expect(await readFile(path.join(entry.kept!.dir, "src/api/.artifacts/log.txt"), "utf8")).toBe("log\n");
  expect(await git(repo, "show", "--name-only", "--format=", "HEAD")).toBe("code.ts");
  // Nothing is left for a later `git add -A`.
  expect(await git(repo, "status", "--porcelain")).toBe("");
});

it("commits code left in a submodule there, then the worktree that points at it", async () => {
  await write("src/api/code.ts", "2\n");
  const entry = await deliver();
  expect(entry.error).toBeUndefined();
  expect(entry.excluded).toBeUndefined();
  const commit = await git(api, "rev-parse", "HEAD");
  expect(entry.submodules).toEqual([{ path: "src/api", branch: "ade/run_a-job", commit: commit.slice(0, 7) }]);
  expect(await git(api, "show", "--name-only", "--format=", "HEAD")).toBe("code.ts");
  expect(await git(repo, "rev-parse", "HEAD:src/api")).toBe(commit);
  expect(await git(repo, "status", "--porcelain")).toBe("");
});
