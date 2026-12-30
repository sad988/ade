import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultExec, type ExecFn } from "../server/continuous-extras";
import { hasResultOnlyInWorktree } from "../server/engine/cleanup-guard";
import { deliverRun } from "../server/engine/deliver-run";
import { resultBranchNames } from "../server/engine/result-branch";
import { doneText, resultLines } from "../server/engine/run-delivery";
import type { AdeRun } from "../shared/contracts";

const run = promisify(execFile);
const OPTIONS = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always"];
const exec: ExecFn = (file, args, options) => defaultExec(file, [...OPTIONS, ...args], options);
const git = async (cwd: string, ...args: string[]) => (await run("git", [...OPTIONS, ...args], { cwd })).stdout.trim();

const BRANCH = "tci-pe/fix/sua-loi-dang-nhap";
let dir: string;
let main: string;
let tree: string;

async function repository(name: string): Promise<string> {
  const place = path.join(dir, name);
  await mkdir(place);
  await git(place, "init", "-q", "-b", "main");
  await writeFile(path.join(place, "code.ts"), "1\n");
  await git(place, "add", "-A");
  await git(place, "commit", "-qm", "init");
  return place;
}
async function addRemote(place: string): Promise<string> {
  const remote = `${place}.git`;
  await git(dir, "clone", "-q", "--bare", place, remote);
  await git(place, "remote", "add", "origin", remote);
  await git(place, "fetch", "-q");
  return remote;
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ade-result-")));
  main = await repository("my work");
  tree = path.join(dir, "tree");
  await git(main, "worktree", "add", "-q", "-b", "ade/60gv6-tci-pe", tree);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const deliver = async (cwd = tree, execution: object = { executionCwd: cwd }) =>
  (
    await deliverRun(
      {
        id: "ade-mxxna0pw-60gv6",
        title: "Sửa lỗi đăng nhập",
        goal: "Job",
        targets: [{ workspaceId: "w", cwd, isGit: true, projectName: "TCI_PE" }],
        createdWorkspaceIds: ["w"],
        executions: [{ taskId: "L1", title: "L1", targetCwd: cwd, status: "completed", ...execution }],
      } as unknown as AdeRun,
      exec,
    )
  )[0]!;

describe("the branch of a result", () => {
  it("is named after the project, the kind of work and the job", () => {
    const names = (title: string) => resultBranchNames({ runId: "ade-x-60gv6", project: "TCI_PE", type: "feat", title });
    expect(names("Đổi màn Hợp đồng")).toEqual(["tci-pe/feat/doi-man-hop-dong", "tci-pe/feat/doi-man-hop-dong-60gv6"]);
    expect(names("một hai ba bốn năm sáu bảy tám chín mười một hai ba bốn")[0]).toBe("tci-pe/feat/mot-hai-ba-bon-nam-sau-bay-tam-chin-muoi-mot-hai");
    expect(names("x".repeat(80))[0]).toBe(`tci-pe/feat/${"x".repeat(50)}`);
    expect(names("???")[0]).toBe("tci-pe/feat/run");
  });

  it("holds the commit, and the command returned really pushes it", async () => {
    const remote = await addRemote(main);
    await writeFile(path.join(tree, "code.ts"), "2\n");
    const entry = await deliver();
    expect(entry).toMatchObject({ branch: BRANCH, message: "fix: Sửa lỗi đăng nhập", push: [`git -C '${main}' push -u origin ${BRANCH}`] });
    expect(await git(tree, "branch", "--show-current")).toBe(BRANCH);
    expect(await git(main, "branch", "--list", "ade/*")).toBe("");
    // ADE pushed nothing itself.
    expect(await git(remote, "branch", "--list", BRANCH)).toBe("");
    await run("sh", ["-c", entry.push![0]!], { cwd: os.tmpdir() });
    expect(await git(remote, "rev-parse", BRANCH)).toBe(entry.commitSha);
  });

  it("also names a branch whose flows committed everything, and keeps that name when delivery is repeated", async () => {
    await writeFile(path.join(tree, "code.ts"), "2\n");
    await git(tree, "commit", "-qam", "flow");
    const first = await deliver();
    expect(first).toMatchObject({ branch: BRANCH, push: [] });
    expect(first.commitSha).toBe(await git(tree, "rev-parse", "HEAD"));
    expect(await deliver()).toEqual(first);
  });

  it("takes another name when the first one exists", async () => {
    await git(main, "branch", BRANCH);
    await writeFile(path.join(tree, "code.ts"), "2\n");
    expect(await deliver()).toMatchObject({ branch: `${BRANCH}-60gv6` });
    expect(await git(main, "rev-parse", BRANCH)).toBe(await git(main, "rev-parse", "main"));
  });

  it("is created when an agent left the worktree on no branch or on another one", async () => {
    await git(tree, "switch", "-q", "--detach");
    await writeFile(path.join(tree, "code.ts"), "2\n");
    expect(await deliver()).toMatchObject({ branch: BRANCH });
    expect(await git(tree, "status", "--porcelain")).toBe("");

    await git(tree, "switch", "-q", "-c", "feature/of-a-person");
    const before = await git(tree, "rev-parse", "HEAD");
    await writeFile(path.join(tree, "code.ts"), "3\n");
    expect(await deliver()).toMatchObject({ branch: `${BRANCH}-60gv6` });
    expect(await git(tree, "rev-parse", "feature/of-a-person")).toBe(before);
  });

  it("is never made in the person's checkout, nor for a job without changes", async () => {
    await git(main, "switch", "-q", "-c", "ade/feat/of-a-person");
    await writeFile(path.join(main, "code.ts"), "2\n");
    // The flows worked in a worktree of their own.
    expect(await deliver(main, { executionCwd: tree })).toMatchObject({ skipped: "not an ADE branch (ade/feat/of-a-person)" });
    expect(await git(main, "status", "--porcelain")).toBe("M code.ts");

    expect(await deliver()).toMatchObject({ branch: "ade/60gv6-tci-pe", skipped: "nothing to commit" });
  });

  it("covers a submodule the job added, on no branch, which is pushed first", async () => {
    const api = await repository("api");
    const apiRemote = await addRemote(api);
    await git(tree, "submodule", "--quiet", "add", apiRemote, "src/api");
    await git(tree, "commit", "-qm", "submodule");
    const remote = await addRemote(main);
    const inside = path.join(tree, "src/api");
    await git(inside, "switch", "-q", "--detach");
    await writeFile(path.join(inside, "code.ts"), "2\n");
    await git(inside, "commit", "-qam", "flow");
    await writeFile(path.join(inside, "late.ts"), "left over\n");

    const entry = await deliver();
    expect(entry.excluded).toBeUndefined();
    expect(entry.submodules).toEqual([{ path: "src/api", branch: BRANCH, commit: await git(inside, "rev-parse", "--short", "HEAD"), error: expect.stringContaining("chưa tải submodule") }]);
    expect(entry.push).toHaveLength(2);
    await run("sh", ["-c", entry.push!.join(" && ")], { cwd: os.tmpdir() });
    // Whoever fetches the result finds the commit of the submodule it points at.
    expect(await git(apiRemote, "rev-parse", BRANCH)).toBe(await git(remote, "rev-parse", `${BRANCH}:src/api`));
  });

  describe("in a submodule", () => {
    let api: string;
    let inProject: string;
    let inTree: string;
    beforeEach(async () => {
      api = await repository("api");
      await git(main, "submodule", "--quiet", "add", api, "src/api");
      await git(main, "commit", "-qm", "submodule");
      await git(tree, "merge", "-q", "main");
      await git(tree, "submodule", "--quiet", "update", "--init");
      inProject = path.join(main, "src/api");
      inTree = path.join(tree, "src/api");
      await writeFile(path.join(inTree, "code.ts"), "2\n");
    });

    it("is in the project too, so its commits outlive the worktree", async () => {
      const before = await git(inProject, "rev-parse", "HEAD");
      const entry = await deliver();
      const commit = await git(inTree, "rev-parse", "HEAD");
      expect(entry).toMatchObject({ repository: main, submodules: [{ path: "src/api", branch: BRANCH }] });
      expect(entry.submodules![0]!.error).toBeUndefined();
      expect(entry.push![0]).toBe(`git -C '${inProject}' push -u origin ${BRANCH}`);
      await git(main, "worktree", "remove", "--force", tree);
      expect(await git(inProject, "show", `${BRANCH}:code.ts`)).toBe("2");
      expect(await git(inProject, "rev-parse", BRANCH)).toBe(commit);
      // The person's own checkout did not move.
      expect(await git(inProject, "rev-parse", "HEAD")).toBe(before);
      await run("sh", ["-c", entry.push![0]!], { cwd: os.tmpdir() });
      expect(await git(api, "rev-parse", BRANCH)).toBe(commit);
    });

    it("never moves a branch the project has", async () => {
      await git(inTree, "switch", "-q", "-C", "main");
      await git(inProject, "branch", BRANCH);
      const before = await git(inProject, "for-each-ref", "refs/heads");
      expect((await deliver()).submodules).toEqual([{ path: "src/api", branch: `${BRANCH}-60gv6`, commit: await git(inTree, "rev-parse", "--short", "HEAD") }]);
      expect(await git(inProject, "for-each-ref", "refs/heads")).toContain(before.split("\n")[0]);
      expect(await git(inProject, "rev-parse", BRANCH)).toBe(await git(inProject, "rev-parse", "HEAD"));
    });

    it("is reported as only in the worktree when the project has not checked the submodule out", async () => {
      await rm(inProject, { recursive: true });
      await mkdir(inProject);
      const entry = await deliver();
      expect(entry.submodules).toEqual([{ path: "src/api", branch: BRANCH, commit: await git(inTree, "rev-parse", "--short", "HEAD"), error: expect.stringContaining("chưa tải submodule") }]);
      expect(resultLines({ delivery: [entry] })[0]).toContain("mới chỉ có trong worktree");
      expect(hasResultOnlyInWorktree({ delivery: [entry] })).toBe(true);
      expect(await git(main, "branch", "--list", BRANCH)).not.toBe("");
    });
  });

  it("still commits the worktree when a submodule refuses its commit, and says so", async () => {
    const api = await repository("api");
    await git(tree, "submodule", "--quiet", "add", api, "src/api");
    const inside = path.join(tree, "src/api");
    const hooks = path.join(dir, "hooks");
    await mkdir(hooks);
    await writeFile(path.join(hooks, "pre-commit"), "#!/bin/sh\necho no >&2; exit 1\n", { mode: 0o755 });
    await git(inside, "config", "core.hooksPath", hooks);
    await writeFile(path.join(inside, "code.ts"), "2\n");
    const entry = await deliver();
    expect(entry.commit).toBeTruthy();
    expect(entry.submodules).toEqual([{ path: "src/api", branch: "main", error: expect.stringContaining("Command failed") }]);
    expect(resultLines({ delivery: [entry] })[0]).toContain("submodule src/api: commit lỗi");
  });
});

describe("what the person is told", () => {
  const push = "git -C /w push -u origin ade/feat/x";
  const entry = { cwd: "/w/x", branch: "ade/feat/x", commit: "abc1234", push: [push] };

  it("has the push command, or the reason why there is none", () => {
    expect(resultLines({ delivery: [entry] }).at(-1)).toContain(push);
    expect(resultLines({ delivery: [{ ...entry, push: [] }] }).at(-1)).toContain("chưa khai báo remote");
    // Jobs from before this field say nothing about it.
    expect(resultLines({ delivery: [{ ...entry, push: undefined }] })).toHaveLength(1);
  });

  it("never holds half a command in a notification", () => {
    expect(doneText("Job", [entry])).toContain(push);
    expect(doneText("t".repeat(400), [entry])).toBe(`ade/feat/x\n${push}`);
    const long = doneText("Job", [{ ...entry, push: [push, `git -C /${"y".repeat(300)} push`] }]);
    expect(long).not.toContain("git -C");
    expect(long).toContain("ade/feat/x");
  });
});
