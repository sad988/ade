/** The files of a flow on disk: its test files, their digest, their copies into the old tree (REQ-1, L3), and what the Critic gets to read of them. */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceTaskPlan } from "../../../shared/contracts";
import { ownsFile, patternDirectory } from "./files";
import { isTestFile } from "./test-kinds";

/** The test files of a flow: those on disk now, and those named without a pattern that the job does not have. */
export interface TestFiles {
  present: string[];
  missing: string[];
}

const SKIPPED = new Set(["node_modules", ".git"]);

/** Every file under `dir`, without following links and without the folders that hold no test of the flow. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(full)));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

const relativeOf = (root: string, file: string): string => path.relative(root, file).split(path.sep).join("/");

/** The files that the entries of a contract name in `root`: patterns and folders are opened to single files. */
async function filesOf(root: string, entries: readonly string[]): Promise<TestFiles> {
  const present = new Set<string>();
  const missing = new Set<string>();
  for (const entry of entries) {
    const base = path.resolve(root, patternDirectory(entry));
    const stat = await lstat(base).catch(() => null);
    if (stat === null) {
      if (patternDirectory(entry) === entry) missing.add(entry);
      continue;
    }
    const candidates = stat.isFile() ? [base] : await filesUnder(base);
    const owner: Pick<WorkspaceTaskPlan, "targetCwd" | "files"> = { targetCwd: root, files: [entry] };
    for (const file of candidates) {
      const relative = relativeOf(root, file);
      if (ownsFile(owner, root, file)) present.add(relative);
    }
  }
  return { present: [...present].sort(), missing: [...missing].sort() };
}

/** Of the files the entries of a contract name in `root`, the tests. */
export async function testFilesOf(root: string, entries: readonly string[]): Promise<TestFiles> {
  const { present, missing } = await filesOf(root, entries);
  return { present: present.filter(isTestFile), missing: missing.filter(isTestFile) };
}

/** What is on disk of a flow at the moment its tests are reviewed. */
export interface FlowFiles {
  /** Every file of the flow that is there. */
  present: string[];
  /** Test files the contract names that are not there. */
  missing: string[];
  /** The test files the selectors name, with their content; all test files of the flow when none is named. */
  tests: { path: string; text: string }[];
}

/** Whether a selector names this file: `tests/a.test.ts::x` names `a.test.ts`, `OrderTest#x` names `OrderTest.java`. */
function isNamed(file: string, selectors: readonly string[]): boolean {
  const stem = path.posix.basename(file).replace(/\.[^.]+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = new RegExp(`(^|[^\\w.-])${stem}(?![\\w-])`);
  return selectors.some((selector) => name.test(selector));
}

/** Reads the files of a flow. A selector may name a test the contract does not list as changed: it is looked up in `root` and in `testDir`, where the tests run. */
export async function readFlowFiles(root: string, contract: { files: readonly string[]; selectors: readonly string[]; testDir: string }): Promise<FlowFiles> {
  const { files, selectors, testDir } = contract;
  const { present, missing } = await filesOf(root, files);
  const all = new Set(present);
  for (const token of selectors.flatMap((selector) => selector.split(/[\s,=]+|::|#/)).filter((word) => /\w\.\w+$/.test(word))) {
    for (const base of [root, path.resolve(root, testDir)]) {
      const file = path.resolve(base, token);
      const relative = relativeOf(root, file);
      if (!relative.startsWith("../") && (await lstat(file).catch(() => null))?.isFile()) all.add(relative);
    }
  }
  const tests = [...all].filter(isTestFile).sort();
  const named = tests.filter((file) => isNamed(file, selectors));
  const read = await Promise.all(
    (named.length > 0 ? named : tests).map(async (file) => ({ path: file, text: await readFile(path.resolve(root, file), "utf8").catch(() => null) })),
  );
  return {
    present: [...all].sort(),
    missing: missing.filter(isTestFile),
    tests: read.filter((file): file is { path: string; text: string } => file.text !== null),
  };
}

/** Short digest of a file's content; a file that is not there has the digest `missing`. */
export async function fileDigest(file: string): Promise<string> {
  const text = await readFile(file).catch(() => null);
  return text === null ? "missing" : createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Tells two states apart: the same parts give the same key. */
export const keyOf = (parts: readonly string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);

/** One digest of all the test files: the path and content of each, and the missing ones by path, so a rename or a removal changes it. */
export async function testDigestOf(root: string, files: TestFiles): Promise<string> {
  const lines = await Promise.all([
    ...files.present.map(async (file) => `${file} ${await fileDigest(path.resolve(root, file))}`),
    ...files.missing.map((file) => `${file} missing`),
  ]);
  return keyOf(lines.sort());
}

/**
 * Makes the test files of the flow in `dir` (the folder the tests run in) the same as in `root`: a file the job has is copied in,
 * a missing one is removed. Only these files are touched.
 */
export async function syncTests(root: string, dir: string, files: TestFiles): Promise<void> {
  for (const file of files.present) {
    const to = path.resolve(dir, file);
    await mkdir(path.dirname(to), { recursive: true });
    await copyFile(path.resolve(root, file), to);
  }
  for (const file of files.missing) await rm(path.resolve(dir, file), { force: true });
}
