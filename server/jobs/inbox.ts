/**
 * Inbox folder intake for Continuous Mode.
 *
 * Drop a job file into `<project>/.ade/inbox/` and ADE queues its jobs. Formats (see job-import.ts
 * for every field and alias):
 *
 *   jobs.json   [{ "title": "Login crash", "type": "bug", "priority": 8, "goal": "…" }, …]
 *   jobs.csv    title,type,priority,gate,goal            (header row; `,` `;` or tab)
 *   job.md      ---\ntitle: …\ntype: fix\n---\nThe goal…  (one job), or one `## ` section per job
 *
 * All rows are checked first: one invalid row rejects the whole file. After pickup the file moves to
 * `.ade/inbox/processed/` (or `.ade/inbox/failed/` with the reason: appended to Markdown, in
 * `<file>.ade.txt` for JSON/CSV), and `<name>.result.json` lists each job's run as it finishes.
 */
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CommitType, GatePolicy } from "../../shared/contracts";
import { detectJobFormat, isJobFileName, MAX_JOB_FILE_BYTES, parseFrontmatter, parseJobFile } from "./job-import";

export const INBOX_DIR = path.join(".ade", "inbox");
/** Files younger than this may still be being written; they are picked up on a later poll. */
const MIN_FILE_AGE_MS = 2_000;

export interface InboxJob {
  file: string;
  root: string;
  /** Row / section number inside the file. */
  row: number;
  title?: string;
  goal: string;
  priority?: number;
  gatePolicy?: GatePolicy;
  commitType?: CommitType;
  projectPath: string;
  submittedBy?: string;
  referenceUrls: string[];
  /** Item id from the file, recorded as the commit's "Refs:". */
  ref?: string;
  dedupeKey: string;
  template?: string;
  /** Ordered linked jobs: raw dependency references (run ids, ids in the same file, job ids/keys). */
  dependsOn?: string[];
}

/** Split `---` frontmatter (simple `key: value` lines) from the body. */
export function parseInboxMarkdown(text: string): { meta: Record<string, string>; body: string } {
  const { meta, body } = parseFrontmatter(text);
  return { meta, body };
}

/** Resolve a row's `project` against the inbox root; it must stay inside the root. */
function projectInside(root: string, projectRaw: string | undefined): string {
  const rootResolved = path.resolve(root);
  const projectPath = projectRaw?.trim() ? path.resolve(root, projectRaw.trim()) : rootResolved;
  if (projectPath !== rootResolved && !projectPath.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`project must be inside ${rootResolved} (got "${projectRaw}").`);
  }
  return projectPath;
}

/** Every job in an inbox file (JSON, CSV or Markdown). Throws with all row errors if any row is invalid. */
export function inboxJobsFromText(text: string, file: string, root: string, mtimeMs: number): InboxJob[] {
  const parsed = parseJobFile(text, detectJobFormat(file, text));
  const errors = [...parsed.errors];
  const jobs: InboxJob[] = [];
  for (const job of parsed.jobs) {
    try {
      const projectPath = projectInside(root, job.project);
      jobs.push({
        file,
        root,
        row: job.row,
        ...(job.title ? { title: job.title } : {}),
        goal: job.goal,
        ...(job.priority !== undefined ? { priority: job.priority } : {}),
        ...(job.gatePolicy ? { gatePolicy: job.gatePolicy } : {}),
        ...(job.commitType ? { commitType: job.commitType } : {}),
        projectPath,
        ...(job.submittedBy ? { submittedBy: job.submittedBy } : {}),
        referenceUrls: job.referenceUrls,
        ...(job.id ? { ref: job.id } : {}),
        // An id makes re-imports idempotent while the run is active; otherwise the file version decides.
        dedupeKey: job.id ? `job:${path.resolve(root)}:${job.id}` : `inbox:${file}:${Math.floor(mtimeMs)}:${job.row}`,
        ...(job.template ? { template: job.template } : {}),
        ...(job.dependsOn?.length ? { dependsOn: job.dependsOn } : {}),
      });
    } catch (error) {
      errors.push(`row ${job.row}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.slice(0, 10).join("; ") + (errors.length > 10 ? ` (+${errors.length - 10} more)` : ""));
  return jobs;
}

/** The single job of a one-job inbox file (kept for callers that expect exactly one). */
export function inboxJobFromText(text: string, file: string, root: string, mtimeMs: number): InboxJob {
  return inboxJobsFromText(text, file, root, mtimeMs)[0]!;
}

/** Job files (.md, .json, .csv) ready for pickup in each root's `.ade/inbox/` (top level only). */
export async function listInboxFiles(roots: readonly string[], nowMs = Date.now()): Promise<{ file: string; root: string; mtimeMs: number }[]> {
  const out: { file: string; root: string; mtimeMs: number }[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const dir = path.join(path.resolve(root), INBOX_DIR);
    if (seen.has(dir)) continue;
    seen.add(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isJobFileName(entry.name)) continue;
      const file = path.join(dir, entry.name);
      try {
        const st = await stat(file);
        if (nowMs - st.mtimeMs < MIN_FILE_AGE_MS) continue;
        out.push({ file, root: path.resolve(root), mtimeMs: st.mtimeMs });
      } catch {
        // vanished between readdir and stat
      }
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

export async function readInboxJobs(entry: { file: string; root: string; mtimeMs: number }): Promise<InboxJob[]> {
  const st = await stat(entry.file);
  if (st.size > MAX_JOB_FILE_BYTES) {
    throw new Error(`inbox file is larger than ${MAX_JOB_FILE_BYTES} bytes.`);
  }
  const text = await readFile(entry.file, "utf8");
  return inboxJobsFromText(text, entry.file, entry.root, entry.mtimeMs);
}

/** Path a picked-up file moves to: `<inbox>/<outcome>/<timestamp>-<name>`. */
export function inboxDestination(file: string, outcome: "processed" | "failed", now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return path.join(path.dirname(file), outcome, `${stamp}-${path.basename(file)}`);
}

/**
 * Move a picked-up file to its destination and record an ADE note: appended as an HTML comment to
 * Markdown, written next to JSON/CSV files as `<file>.ade.txt` (so they stay valid).
 */
export async function moveInboxFileTo(file: string, dest: string, note: string): Promise<string> {
  await mkdir(path.dirname(dest), { recursive: true });
  await rename(file, dest);
  if (/\.(md|markdown)$/i.test(dest)) {
    const original = await readFile(dest, "utf8").catch(() => "");
    await writeFile(dest, `${original.trimEnd()}\n\n<!-- ade: ${note.replace(/-->/g, "—>")} -->\n`, "utf8");
  } else {
    await writeFile(`${dest}.ade.txt`, `${note}\n`, "utf8");
  }
  return dest;
}

/**
 * Record a finished job in `<processed file>.result.json` ({ runs: [...] }, one entry per job of
 * the file, replaced by run id).
 */
export async function writeInboxResult(processedFile: string, result: Record<string, unknown> & { runId: string }): Promise<void> {
  await mkdir(path.dirname(processedFile), { recursive: true });
  const target = `${processedFile}.result.json`;
  let runs: Record<string, unknown>[] = [];
  try {
    const existing = JSON.parse(await readFile(target, "utf8")) as { runs?: unknown };
    if (Array.isArray(existing.runs)) runs = existing.runs.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object");
  } catch {
    // first result for this file
  }
  runs = [...runs.filter((r) => r.runId !== result.runId), result];
  await writeFile(target, `${JSON.stringify({ file: processedFile, runs }, null, 2)}\n`, "utf8");
}
