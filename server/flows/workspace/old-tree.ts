/** Files of the old code a bug is tested on (REQ-1, L3): the test files of a flow, their digest, and their copies into the old tree. */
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

/** The test files that the entries of a contract name in `root`: patterns and folders are opened to single files. */
export async function testFilesOf(root: string, entries: readonly string[]): Promise<TestFiles> {
  const present = new Set<string>();
  const missing = new Set<string>();
  for (const entry of entries) {
    const base = path.resolve(root, patternDirectory(entry));
    const stat = await lstat(base).catch(() => null);
    if (stat === null) {
      if (patternDirectory(entry) === entry && isTestFile(entry)) missing.add(entry);
      continue;
    }
    const candidates = stat.isFile() ? [base] : await filesUnder(base);
    const owner: Pick<WorkspaceTaskPlan, "targetCwd" | "files"> = { targetCwd: root, files: [entry] };
    for (const file of candidates) {
      const relative = relativeOf(root, file);
      if (ownsFile(owner, root, file) && isTestFile(relative)) present.add(relative);
    }
  }
  return { present: [...present].sort(), missing: [...missing].sort() };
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
