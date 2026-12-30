import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultExec, type ExecFn } from "../server/continuous-extras";
import { gitCheckpoints } from "../server/flows/workspace/checkpoints";
import { isTestFile } from "../server/flows/workspace/test-kinds";

const run = promisify(execFile);
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const exec: ExecFn = (file, args, options) => defaultExec(file, [...IDENTITY, ...args], options);
const git = async (cwd: string, ...args: string[]) => (await run("git", [...IDENTITY, ...args], { cwd })).stdout.trim();

let dir: string;
let repo: string;
let nested: string;
const write = (file: string, text: string) => writeFile(path.join(repo, file), text);
const read = (file: string) => readFile(path.join(repo, file), "utf8").catch(() => null);
const checkpoints = () => gitCheckpoints({ cwd: repo, patchDir: path.join(dir, "patches"), formalDir: "formal", exec });

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ade-checkpoints-"));
  repo = path.join(dir, "repo");
  nested = path.join(repo, "src/api");
  await mkdir(nested, { recursive: true });
  await git(repo, "init", "-q");
  await write("a.ts", "a1\n");
  await write("b.ts", "b1\n");
  await write(".gitignore", "src/api\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "init");
  await git(nested, "init", "-q");
  await write("src/api/Api.java", "v1\n");
  await git(nested, "add", "-A");
  await git(nested, "commit", "-qm", "init");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const L1 = { targetCwd: "/planned/elsewhere", files: ["a.ts", "new/", "src/api/Api.java", ".env"] };

it("commits only the files of the flow, in every repository, without secrets", async () => {
  await write("a.ts", "a2\n");
  await write("b.ts", "b2\n");
  await write(".env", "TOKEN=x\n");
  await mkdir(path.join(repo, "new"));
  await write("new/file name.ts", "n\n");
  await write("src/api/Api.java", "v2\n");
  const commits = await checkpoints().commit(L1, "feat: L1");
  expect(commits).toHaveLength(2);
  expect((await git(repo, "show", "--name-only", "--format=%s", "HEAD")).split("\n").filter(Boolean)).toEqual([
    "feat: L1",
    "a.ts",
    "new/file name.ts",
  ]);
  expect(await git(nested, "log", "-1", "--format=%s")).toBe("feat: L1");
  // Work of others stays as it was.
  expect(await git(repo, "status", "--porcelain")).toBe("M b.ts\n?? .env");
  expect(await checkpoints().commit(L1, "again")).toEqual([]);
});

it("puts failed code aside and brings it back", async () => {
  await write("a.ts", "a2\n");
  await write("b.ts", "b2\n");
  await mkdir(path.join(repo, "new"));
  await write("new/n.ts", "n\n");
  await write("src/api/Api.java", "v2\n");
  const patches = await checkpoints().putAside(L1, "L1-1");
  expect(patches).toHaveLength(2);
  expect([await read("a.ts"), await read("b.ts"), await read("new/n.ts"), await read("src/api/Api.java")]).toEqual([
    "a1\n",
    "b2\n",
    null,
    "v1\n",
  ]);
  expect(await git(repo, "status", "--porcelain")).toBe("M b.ts");

  expect(await checkpoints().bringBack(patches)).toEqual([]);
  expect([await read("a.ts"), await read("new/n.ts"), await read("src/api/Api.java")]).toEqual(["a2\n", "n\n", "v2\n"]);
});

it("finishes a merge the setup left open, and keeps the merged code when it puts a flow aside", async () => {
  await git(repo, "checkout", "-qb", "other");
  await write("a.ts", "merged\n");
  await git(repo, "commit", "-qam", "other");
  await git(repo, "checkout", "-q", "-");
  await write("b.ts", "b2\n");
  await git(repo, "commit", "-qam", "ours");
  await git(repo, "merge", "-q", "--no-commit", "--no-ff", "other");
  await write("a.ts", "flow\n");
  const patches = await checkpoints().putAside(L1, "L1-1");
  expect(await read("a.ts")).toBe("merged\n");
  expect(await checkpoints().bringBack(patches)).toEqual([]);
  expect(await checkpoints().commit(L1, "feat: L1")).toHaveLength(1);
  expect(await git(repo, "show", "--name-only", "--format=%s", "HEAD")).toBe("feat: L1\n\na.ts");
  expect(await git(repo, "log", "-1", "--format=%p", "HEAD~1")).toContain(" ");
});

it("restores a deleted file and reports a patch that no longer fits", async () => {
  await rm(path.join(repo, "a.ts"));
  const deleted = await checkpoints().putAside(L1, "L1-1");
  expect(await read("a.ts")).toBe("a1\n");
  await write("a.ts", "something else\n");
  expect(await checkpoints().bringBack(deleted)).toEqual(deleted);
  expect(await read("a.ts")).toBe("something else\n");
});

it("refuses files that lead out of the worktree", async () => {
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  await git(outside, "init", "-q");
  await symlink(outside, path.join(repo, "link"));
  await writeFile(path.join(outside, "x.ts"), "mine\n");
  const owner = { targetCwd: repo, files: ["link/"] };
  await expect(checkpoints().putAside(owner, "L1-1")).rejects.toThrow("nằm ngoài worktree");
  await expect(checkpoints().commit(owner, "x")).rejects.toThrow("nằm ngoài worktree");
  expect(await readFile(path.join(outside, "x.ts"), "utf8")).toBe("mine\n");
});

it("keeps models and new artifacts out of the commit, also a model an earlier job committed", async () => {
  await mkdir(path.join(repo, "formal/flows/L1"), { recursive: true });
  await mkdir(path.join(repo, ".artifacts"));
  await write("formal/flows/L1/Lib.antt", "old\n");
  await write(".artifacts/known.mjs", "1\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "earlier job");
  await write("a.ts", "a2\n");
  await write("formal/flows/L1/Lib.antt", "new\n");
  await write(".artifacts/known.mjs", "2\n");
  await write(".artifacts/report.json", "{}\n");
  await checkpoints().commit({ targetCwd: "/planned", files: ["a.ts", "formal/flows/L1/", ".artifacts/"] }, "feat: L1");
  expect((await git(repo, "show", "--name-only", "--format=", "HEAD")).split("\n")).toEqual([".artifacts/known.mjs", "a.ts"]);
  expect(await read("formal/flows/L1/Lib.antt")).toBe("new\n");
});

it("keys the code of a flow by its changed code files, a deleted one included, and never by its test files", async () => {
  const owner = { targetCwd: repo, files: ["a.ts", "a.test.ts", "tests/", "x_tests.blood"] };
  const key = () => checkpoints().codeKey(owner);
  const start = await key();
  await write("a.test.ts", "t\n");
  await mkdir(path.join(repo, "tests"));
  await write("tests/x.ts", "x\n");
  await write("x_tests.blood", "one\n");
  expect(await key()).toBe(start);
  await write("x_tests.blood", "two\n");
  expect(await key()).toBe(start);
  await write("a.ts", "a2\n");
  const changed = await key();
  expect(changed).not.toBe(start);
  expect(await key()).toBe(changed);
  await rm(path.join(repo, "a.ts"));
  expect(await key()).not.toBe(changed);
});

it.each([
  ["tests/order.ts", true],
  ["src/__tests__/order.ts", true],
  ["src/order.test.ts", true],
  ["src/order.spec.tsx", true],
  ["src/OrderTests.java", true],
  ["pkg/test_order.py", true],
  ["pkg/order_test.go", true],
  ["src/x_tests.blood", true],
  ["tools/e2e-orders/data/order.mjs", true],
  ["src/e2e-orders.ts", false],
  ["src/order.ts", false],
  ["src/testing/order.ts", false],
  ["src/contest.ts", false],
  ["src/contests.ts", false],
  ["src/early-tests.ts", false],
  ["src/order_testing.ts", false],
  ["src/OrderTestHelper.ts", false],
])("tells the test file %s from code", (file, test) => {
  expect(isTestFile(file)).toBe(test);
});
