/** What a job may delete by itself: caches, surplus documents and worktrees of finished jobs. */
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishedTreesOf, isAllowedCleanup, ownTreesOf } from "../server/engine/cleanup-guard";

let root: string;
let own: string;
let finished: string;
let person: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "ade-cleanup-"));
  [own, finished, person] = ["own", "finished", "person"].map((name) => path.join(root, name)) as [string, string, string];
  for (const dir of [path.join(own, "src"), finished, path.join(person, "dist")]) await mkdir(dir, { recursive: true });
  await symlink(person, path.join(own, "link"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const allowed = (command: string, cwd = own) => isAllowedCleanup(command, { cwd, ownTrees: [own], finishedTrees: [finished] });

describe("isAllowedCleanup", () => {
  it("lets a job delete caches, build output and documents in its own worktree", () => {
    for (const command of [
      "rm -rf node_modules",
      "rm -rf dist coverage && npm run build",
      "rm -rf packages/web/.next/cache",
      'rm -rf "docs/old notes"',
      "rm -rf -- NOTES.md",
      "cd packages/web && rm -rf dist",
      `rm -rf ${"$OWN"}/build`.replace("$OWN", own),
    ]) {
      expect(allowed(command), command).toBe(true);
    }
  });

  it("lets a job delete the whole worktree of a finished job, and only that folder", () => {
    expect(allowed(`rm -rf ${finished}`)).toBe(true);
    expect(allowed(`rm -rf ${path.dirname(finished)}`)).toBe(false);
  });

  it("keeps code, git data, its own root and everything outside", () => {
    for (const command of [
      "rm -rf src",
      "rm -rf .",
      "rm -rf .git",
      "rm -rf dist src",
      "rm -rf dist/../src",
      "rm -rf ../person/dist",
      `rm -rf ${person}`,
      "rm -rf link/dist",
      "cd .. && rm -rf dist",
      "rm -rf /",
      "rm -rf",
    ]) {
      expect(allowed(command), command).toBe(false);
    }
    expect(allowed("rm -rf dist", person)).toBe(false);
  });

  it("refuses what cannot be read with certainty, and other destructive commands", () => {
    for (const command of [
      "rm -rf $DIR/dist",
      "rm -rf `pwd`/dist",
      "rm -rf dist/*",
      "rm -rf ~/dist",
      "echo dist | xargs rm -rf",
      "sudo rm -rf dist",
      "bash -c 'rm -rf dist'",
      "git reset --hard && rm -rf dist",
    ]) {
      expect(allowed(command), command).toBe(false);
    }
  });
});

describe("whose worktrees they are", () => {
  it("counts only worktrees ADE made for the run as its own", () => {
    expect(
      ownTreesOf({
        targets: [{ workspaceId: "made", cwd: "/w/made" }, { workspaceId: "mine", cwd: "/home/me/app" }],
        createdWorkspaceIds: ["made"],
        executions: [
          { isWorktree: true, executionCwd: "/w/made" },
          { isWorktree: true, executionCwd: "/w/flow" },
          { isWorktree: false, executionCwd: "/home/me/app" },
        ],
      } as never),
    ).toEqual(["/w/made", "/w/flow"]);
  });

  it("takes a worktree as finished only when all of its work is committed", () => {
    const run = (status: string, delivery: object) => ({ status, delivery: [{ cwd: "/w/x", ...delivery }] }) as never;
    expect(finishedTreesOf([run("completed", { commit: "abc" })])).toEqual(["/w/x"]);
    expect(
      finishedTreesOf([
        run("failed", { commit: "abc" }),
        run("completed", {}),
        run("completed", { commit: "abc", error: "hook failed" }),
        run("completed", { commit: "abc", excluded: ["secret.env"] }),
        run("completed", { commit: "abc", submodules: [{ path: "src/api", error: "hook failed" }] }),
      ]),
    ).toEqual([]);
  });
});
