/** The code graph follows the results of finished jobs into the project. Real git, a fake `graphify`. */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultExec, type ExecFn } from "../server/continuous-extras";
import { GraphRefresh } from "../server/engine/graph-refresh";
import type { AdeRun } from "../shared/contracts";

const git = async (cwd: string, ...args: string[]) =>
  (await promisify(execFile)("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd })).stdout.trim();

let dir: string;
let root: string;
let runs: AdeRun[];
let updated: string[];
let work: () => Promise<void>;
let graphs: GraphRefresh;

const exec: ExecFn = async (command, args, options) => {
  if (command === "git") return defaultExec(command, args, options);
  updated.push([options.cwd, command, ...args].join(" "));
  await work();
  return { stdout: "", stderr: "" };
};
const newGraphs = () => new GraphRefresh({ forEachRun: (visit) => runs.forEach(visit), exec });

async function commitFile(repo: string, file: string, text: string): Promise<string> {
  await writeFile(path.join(repo, file), text);
  await git(repo, "add", "-A", "--", file);
  await git(repo, "commit", "-qm", file);
  return git(repo, "rev-parse", "HEAD");
}
async function repository(place: string): Promise<void> {
  await mkdir(place, { recursive: true });
  await git(place, "init", "-q", "-b", "main");
  await commitFile(place, "code.ts", "1\n");
}
/** A job's result on a branch of its own. */
async function result(repo: string, branch: string, file: string): Promise<string> {
  await git(repo, "switch", "-q", "-c", branch);
  const sha = await commitFile(repo, file, "new\n");
  await git(repo, "switch", "-q", "main");
  return sha;
}
const finished = (delivery: object[], extra: object = {}) =>
  ({ id: `r${runs.length}`, status: "completed", updatedAt: new Date().toISOString(), targets: [], memoryContext: { projectRootPath: root }, delivery, ...extra }) as unknown as AdeRun;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ade-graph-")));
  root = path.join(dir, "shop");
  await repository(root);
  await mkdir(path.join(root, "graphify-out"));
  await writeFile(path.join(root, "graphify-out", "graph.json"), "{}");
  vi.stubEnv("ADE_GRAPHIFY_COMMAND", "graphify");
  vi.spyOn(console, "log").mockImplementation(() => {});
  runs = [];
  updated = [];
  work = async () => {};
  graphs = newGraphs();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const once = () => [`${root} graphify update .`];

describe("the code graph after a job", () => {
  it.each([
    ["merge", ["merge", "-q", "--no-ff", "-m", "merge", "job"]],
    ["squash", ["merge", "-q", "--squash", "job"]],
  ])("is updated once, when the result is in the project after a %s", async (kind, merge) => {
    runs = [finished([{ cwd: "/gone", repository: root, commitSha: await result(root, "job", "a.ts") }])];
    await commitFile(root, "other.ts", "of a person\n");
    await graphs.check();
    expect(updated).toEqual([]);

    await git(root, ...merge);
    if (kind === "squash") await git(root, "commit", "-qm", "squashed");
    await graphs.check();
    expect(updated).toEqual(once());
    await commitFile(root, "later.ts", "x\n");
    await graphs.check();
    expect(updated).toEqual(once());
  });

  it("follows a submodule by its own checkout, and takes results that arrive together at once", async () => {
    const api = path.join(root, "src/api");
    await repository(api);
    const first = await result(api, "one", "one.ts");
    const second = await result(api, "two", "two.ts");
    runs = [first, second].map((commit) => finished([{ cwd: "/gone", repository: root, submodules: [{ path: "src/api", branch: "b", commit }] }]));
    await graphs.check();
    expect(updated).toEqual([]);
    await git(api, "merge", "-q", "one");
    await git(api, "merge", "-q", "--no-edit", "two");
    await graphs.check();
    expect(updated).toEqual(once());
  });

  it("is updated right away for a job that worked in the project's folder", async () => {
    runs = [finished([], { targets: [{ workspaceId: "w", cwd: root, name: "main", projectName: "shop", isGit: false }] })];
    await graphs.check();
    expect(updated).toEqual(once());
  });

  it("looks again for a result that arrived during an update", async () => {
    const [one, two] = [await result(root, "one", "one.ts"), await result(root, "two", "two.ts")];
    runs = [one, two].map((commitSha) => finished([{ cwd: "/gone", repository: root, commitSha }]));
    await git(root, "merge", "-q", "one");
    let merged = false;
    work = async () => {
      if (merged) return;
      merged = true;
      await git(root, "merge", "-q", "--no-edit", "two");
      void graphs.check();
    };
    await graphs.check();
    expect(updated).toHaveLength(2);
  });

  it("is left alone without a graph, for a job that did not finish and for a commit the project does not have", async () => {
    const commitSha = await git(root, "rev-parse", "HEAD");
    runs = [finished([{ cwd: "/gone", repository: root, commitSha: "1".repeat(40) }]), finished([{ cwd: "/gone", repository: root, commitSha }], { status: "failed" })];
    await graphs.check();
    runs = [finished([{ cwd: "/gone", repository: root, commitSha }])];
    await rm(path.join(root, "graphify-out"), { recursive: true });
    await graphs.check();
    expect(updated).toEqual([]);
  });

  it("reports a failed update and goes on", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    runs = [finished([{ cwd: "/gone", repository: root, commitSha: await git(root, "rev-parse", "HEAD") }])];
    work = async () => {
      throw Object.assign(new Error("Command failed"), { stderr: "refusing to overwrite\n" });
    };
    await graphs.check();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("refusing to overwrite"));
  });
});
