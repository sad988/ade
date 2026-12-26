/**
 * Continuous Mode helpers that run around a run's lifecycle:
 * - cross-run file-conflict detection (two ADE runs changing the same files of one project),
 * - result delivery (a local Conventional Commits commit) in ADE-created worktrees,
 * - the daily queue digest.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type ByProductPlace, isByProduct, moveByProducts, newFilesFromStatusZ, submodulesOf } from "./by-products";
import { type AdeRun, COMMIT_TYPE_WORDS, type CommitType, normalizeCommitType } from "../shared/contracts";
import type { ExecFn } from "./process-runner";

const execFileAsync = promisify(execFile);

export type { ExecFn } from "./process-runner";

export const defaultExec: ExecFn = async (cmd, args, opts) => {
  const res = await execFileAsync(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

// ---------------------------------------------------------------------------
// File conflicts
// ---------------------------------------------------------------------------

/** Paths from `git status --short` lines ("M  a.ts", "?? b.ts", "R  old -> new"). */
export function pathsFromStatusLines(lines: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of lines) {
    // ADE stores the lines trimmed ("M a.ts" for " M a.ts"), so read the status code, not columns.
    const match = /^\s*[MADRCTU?!]{1,2}\s+(.+)$/.exec(raw.replace(/\s+$/, ""));
    if (!match) continue;
    let rest = match[1]!.trim();
    if (rest.includes(" -> ")) rest = rest.split(" -> ").pop()!.trim();
    rest = rest.replace(/^"|"$/g, "");
    if (rest) out.add(rest);
  }
  return Array.from(out);
}

function projectKeys(run: AdeRun): Set<string> {
  return new Set(run.targets.map((t) => t.projectName));
}

export function changedFiles(run: AdeRun): string[] {
  return pathsFromStatusLines(run.executions.flatMap((e) => e.diffFiles ?? []));
}

export interface FileConflict {
  runId: string;
  title: string;
  status: AdeRun["status"];
  files: string[];
}

/**
 * Other ADE runs on the same project that changed any of the same files and whose work is not
 * merged away yet (unfinished, or finished within `windowDays`, and not failed/canceled).
 */
export function findFileConflicts(run: AdeRun, others: readonly AdeRun[], nowMs = Date.now(), windowDays = 7): FileConflict[] {
  const mine = new Set(changedFiles(run));
  if (mine.size === 0) return [];
  const projects = projectKeys(run);
  const cutoff = nowMs - windowDays * 24 * 60 * 60_000;
  const conflicts: FileConflict[] = [];
  for (const other of others) {
    if (other.id === run.id || other.status === "failed" || other.status === "canceled") continue;
    if (other.status === "completed" && Date.parse(other.updatedAt) < cutoff) continue;
    if (![...projectKeys(other)].some((p) => projects.has(p))) continue;
    const files = changedFiles(other).filter((f) => mine.has(f));
    if (files.length > 0) conflicts.push({ runId: other.id, title: other.title, status: other.status, files: files.sort() });
  }
  return conflicts;
}

export function formatConflicts(conflicts: readonly FileConflict[]): string {
  if (conflicts.length === 0) return "";
  return [
    "### ⚠ Có thể xung đột với lượt chạy ADE khác trên dự án này",
    ...conflicts.map(
      (c) => `- ${c.title} (${c.runId}, ${c.status}): ${c.files.slice(0, 12).join(", ")}${c.files.length > 12 ? ` (+${c.files.length - 12} file nữa)` : ""}`,
    ),
    "Hãy merge một nhánh trước, rồi rebase nhánh kia trước khi merge.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export type DeliveryEntry = NonNullable<AdeRun["delivery"]>[number];

/**
 * ADE-created worktrees of a run (never the user's own checkout) that hold a completed task's
 * work. Worktrees of failed or skipped tasks are not committed.
 *
 * An ADE-created target counts even when the task ran in its own task worktree: agents can
 * edit the target by absolute path (run ade-mxyhkt7x-mnegy did, because its task worktree
 * started from an older base), and the formal model is written to the primary target. A target
 * with nothing to commit is reported as skipped.
 */
export function deliveryCwds(run: AdeRun): string[] {
  const cwds = new Set<string>();
  const done = run.executions.filter((ex) => ex.status === "completed");
  const created = new Set(run.createdWorkspaceIds ?? []);
  for (const t of run.targets) {
    if (!created.has(t.workspaceId) || !t.isGit) continue;
    if (done.some((ex) => ex.executionCwd === t.cwd || ex.targetCwd === t.cwd)) cwds.add(t.cwd);
  }
  for (const ex of done) {
    if (ex.isWorktree && ex.executionCwd) cwds.add(ex.executionCwd);
  }
  return Array.from(cwds);
}

/** Files bigger than this are never committed by ADE. */
export const MAX_COMMIT_FILE_BYTES = 5 * 1024 * 1024;

const SECRET_FILE_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".tfstate"];
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/i;

/** Whether a changed file looks like a secret ADE must not commit (`.env`, `.env.local`, keys, …). */
export function isSecretPath(file: string): boolean {
  const base = file.split("/").pop()!.toLowerCase();
  if (SECRET_FILE_NAMES.has(base)) return true;
  if (base.startsWith(".env.") && !ENV_TEMPLATE.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(_[\w-]+)?$/.test(base)) return true;
  return SECRET_EXTENSIONS.some((ext) => base.endsWith(ext));
}

/** True when a `git status --porcelain -z` record is followed by the rename/copy source path. */
function hasSourcePath(rec: string): boolean {
  return rec[0] === "R" || rec[0] === "C" || rec[1] === "R" || rec[1] === "C";
}

/** Paths of `git status --porcelain -z --untracked-files=all` (a rename lists the new and the old path). */
export function changedPathsFromStatusZ(out: string): string[] {
  const fields = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]!;
    if (rec.length < 4) continue;
    paths.push(rec.slice(3));
    if (hasSourcePath(rec)) {
      const from = fields[i + 1];
      if (from) paths.push(from);
      i++;
    }
  }
  return paths;
}

/**
 * Paths that are already gone from both the index and the work tree: the old path of a staged
 * rename ("R ") and a staged deletion ("D "). `git add` must not be given them: it fails with
 * "pathspec did not match any files" (run ade-mxyo3lkr-0vwjr lost its commit this way), and the
 * commit records the staged removal anyway. A path that another record lists again (re-created
 * after `git rm`) still needs `git add`.
 */
export function stagedRemovalsFromStatusZ(out: string): Set<string> {
  const fields = out.split("\0");
  const removed = new Set<string>();
  const listed = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i]!;
    if (rec.length < 4) continue;
    const file = rec.slice(3);
    if (rec[0] === "D" && rec[1] === " ") removed.add(file);
    else listed.add(file);
    if (hasSourcePath(rec)) {
      const from = fields[i + 1];
      // Only an index rename removes the source from the index; a copy keeps it.
      if (from && rec[0] === "R") removed.add(from);
      i++;
    }
  }
  for (const file of listed) removed.delete(file);
  return removed;
}

/** Split changed files into those ADE commits and those it leaves out (secrets, too large). */
async function selectCommitPaths(cwd: string, files: string[]): Promise<{ include: string[]; excluded: string[] }> {
  const include: string[] = [];
  const excluded: string[] = [];
  for (const file of files) {
    if (isSecretPath(file)) {
      excluded.push(file);
      continue;
    }
    const st = await stat(path.join(cwd, file)).catch(() => null);
    if (st?.isFile() && st.size > MAX_COMMIT_FILE_BYTES) excluded.push(file);
    else include.push(file);
  }
  return { include, excluded };
}

/** "type:" / "type(scope)!:" prefix, built from the same list `normalizeCommitType` accepts. */
const CONVENTIONAL_PREFIX = new RegExp(`^(${COMMIT_TYPE_WORDS.join("|")})(\\([^)]*\\))?!?:\\s*`, "i");

/** Split a leading Conventional Commits prefix off a title ("fix: Login crash" → fix, "Login crash"). */
export function splitCommitPrefix(title: string): { type: CommitType | null; rest: string } {
  const m = CONVENTIONAL_PREFIX.exec(title.trim());
  if (!m) return { type: null, rest: title.trim() };
  return { type: normalizeCommitType(m[1]), rest: title.trim().slice(m[0].length).trim() };
}

/** Guess the commit type from a job's title and goal (English and Vietnamese keywords). */
export function inferCommitType(text: string): CommitType {
  const t = text.toLowerCase();
  const has = (re: RegExp) => re.test(t);
  if (has(/\b(fix|fixes|fixed|bug|bugs|crash|broken|regression|hotfix)\b|lỗi|sửa/)) return "fix";
  if (has(/\b(refactor|restructure|rename)\b|tái cấu trúc/)) return "refactor";
  if (has(/\b(tests?|coverage|spec file)\b|kiểm thử/)) return "test";
  if (has(/\b(docs?|documentation|readme|changelog|contributing|guide)\b|tài liệu/)) return "docs";
  if (has(/\b(perf|performance|faster|speed up|optimi[sz]e)\b|hiệu năng|tối ưu/)) return "perf";
  if (has(/\b(ci|pipeline|workflow)\b/)) return "ci";
  if (has(/\b(chore|bump|upgrade|dependenc\w*|deps|cleanup|clean up|gitignore|license|config|lint)\b|dọn dẹp/)) return "chore";
  return "feat";
}

/** Commit type of a run: the job's own type, else a "type:" prefix in its title, else inferred. */
export function commitTypeForRun(run: AdeRun): CommitType {
  return run.intake?.commitType ?? splitCommitPrefix(run.title).type ?? inferCommitType(`${run.title}\n${run.goal.split("\n")[0] ?? ""}`);
}

/** Conventional Commits subject line: "fix: login crash on empty password" (≤ 72 chars). */
export function commitSubject(run: AdeRun): string {
  const type = commitTypeForRun(run);
  const rest = splitCommitPrefix(run.title).rest.replace(/[.\s]+$/, "") || run.id;
  const subject = `${type}: ${rest}`;
  return subject.length <= 72 ? subject : `${subject.slice(0, 71).trimEnd()}…`;
}

export function commitMessage(run: AdeRun): string {
  const tasks = run.executions.filter((e) => e.status === "completed").map((e) => `- ${e.title}`);
  return [
    commitSubject(run),
    "",
    run.goal.split("\n")[0]!.slice(0, 300),
    "",
    ...(tasks.length > 0 ? ["Tasks:", ...tasks, ""] : []),
    `ADE run: ${run.id}`,
    ...(run.intake?.externalUrl ? [`Refs: ${run.intake.externalUrl}`] : []),
  ].join("\n");
}

/**
 * Takes the by-products out of a worktree and its submodules. Also resolves with changes in submodules that no flow
 * committed: the commit of the worktree does not contain them.
 */
async function clearWorktree(cwd: string, place: ByProductPlace, exec: ExecFn): Promise<{ kept: string[]; left: string[] }> {
  const kept: string[] = [];
  const left: string[] = [];
  for (const repo of [cwd, ...(await submodulesOf(cwd, exec))]) {
    const inRepo = (file: string) => path.join(path.relative(cwd, repo), file);
    const status = (await exec("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd: repo, timeoutMs: 15_000 })).stdout;
    const added = newFilesFromStatusZ(status);
    const files = [...new Set(changedPathsFromStatusZ(status))];
    const surplus = files.filter((file) => !isSecretPath(file) && isByProduct(file, added.has(file), place.formalDir));
    const moved = await moveByProducts(repo, surplus, path.join(place.dir, path.basename(cwd), path.relative(cwd, repo)), exec);
    kept.push(...moved.map(inRepo));
    if (repo !== cwd) left.push(...files.filter((file) => !moved.includes(file)).map(inRepo));
  }
  return { kept, left };
}

/**
 * Commit each ADE worktree of a completed run locally on its `ade/*` branch. ADE never pushes:
 * pushing and merging stay with the user.
 */
export async function deliverRun(run: AdeRun, exec: ExecFn = defaultExec, byProducts?: ByProductPlace): Promise<DeliveryEntry[]> {
  const entries: DeliveryEntry[] = [];
  for (const cwd of deliveryCwds(run)) {
    const entry: DeliveryEntry = { cwd };
    try {
      const branch = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 15_000 })).stdout.trim();
      entry.branch = branch;
      if (!branch || branch === "HEAD" || !branch.startsWith("ade/")) {
        entry.skipped = `not an ADE branch (${branch || "detached HEAD"})`;
        entries.push(entry);
        continue;
      }
      const { kept, left } = byProducts ? await clearWorktree(cwd, byProducts, exec) : { kept: [], left: [] };
      if (byProducts && kept.length > 0) entry.kept = { dir: path.join(byProducts.dir, path.basename(cwd)), files: kept };
      // A submodule counts when it has new commits; what is uncommitted in it cannot be committed here.
      const statusArgs = ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"];
      const status = (await exec("git", statusArgs, { cwd, timeoutMs: 15_000 })).stdout;
      const added = newFilesFromStatusZ(status);
      const changed = changedPathsFromStatusZ(status);
      // A by-product that could not be moved is still none of the result.
      const stuck = byProducts ? changed.filter((file) => isByProduct(file, added.has(file), byProducts.formalDir)) : [];
      const { include, excluded: refused } = await selectCommitPaths(cwd, changed.filter((file) => !stuck.includes(file)));
      const excluded = [...refused, ...stuck, ...left];
      if (excluded.length > 0) entry.excluded = excluded;
      if (include.length > 0) {
        const message = commitMessage(run);
        // Stage only the chosen paths (never `git add -A` of everything): secrets stay out.
        // Removals that are already staged need no `git add` (and would make it fail).
        const removed = stagedRemovalsFromStatusZ(status);
        const toStage = include.filter((file) => !removed.has(file));
        for (let i = 0; i < toStage.length; i += 100) {
          await exec("git", ["add", "-A", "--", ...toStage.slice(i, i + 100)], { cwd, timeoutMs: 60_000 });
        }
        // Only these paths, whatever else is in the index.
        await exec("git", ["commit", "-m", message, ...(stuck.length > 0 ? ["--", ...include] : [])], { cwd, timeoutMs: 60_000 });
        entry.commit = (await exec("git", ["rev-parse", "--short", "HEAD"], { cwd, timeoutMs: 15_000 })).stdout.trim();
        entry.message = message.split("\n")[0]!;
      } else {
        // Nothing left to commit. Commits of its own (an agent committed) still count as the result.
        const own = await exec("git", ["rev-list", "--count", "HEAD", "--not", `--exclude=${branch}`, "--branches", "--remotes"], {
          cwd,
          timeoutMs: 15_000,
        })
          .then((r) => Number.parseInt(r.stdout.trim(), 10) > 0)
          .catch(() => false);
        if (own) {
          entry.commit = (await exec("git", ["rev-parse", "--short", "HEAD"], { cwd, timeoutMs: 15_000 })).stdout.trim();
        } else {
          entry.skipped = excluded.length > 0 ? "only excluded files changed" : "nothing to commit";
        }
      }
      // Full sha of the delivered HEAD (the ADE commit or the agent's own), for audits and dependents.
      if (entry.commit) {
        entry.commitSha = await exec("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 15_000 })
          .then((r) => r.stdout.trim() || undefined)
          .catch(() => undefined);
      }
    } catch (error) {
      entry.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    }
    entries.push(entry);
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Daily digest
// ---------------------------------------------------------------------------

export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Digest text for the last 24 hours, or null when nothing happened and nothing is pending. */
export function buildDigest(runs: readonly AdeRun[], nowMs = Date.now()): { title: string; body: string } | null {
  const since = nowMs - 24 * 60 * 60_000;
  const recent = runs.filter((r) => Date.parse(r.updatedAt) >= since);
  const completed = recent.filter((r) => r.status === "completed");
  const failed = recent.filter((r) => r.status === "failed");
  const queued = runs.filter((r) => r.status === "queued");
  const gates = runs.filter((r) => r.pendingGate !== null);
  const working = runs.filter((r) => r.status === "reading_docs" || r.status === "debating" || r.status === "executing");
  if (completed.length + failed.length + queued.length + gates.length + working.length === 0) return null;
  const parts = [
    `${completed.length} hoàn thành`,
    `${failed.length} thất bại`,
    `${working.length} đang chạy`,
    `${queued.length} đang chờ`,
    `${gates.length} chờ bạn quyết định`,
  ];
  const names = [
    ...gates.slice(0, 3).map((r) => `⏳ ${r.title}`),
    ...failed.slice(0, 3).map((r) => `✗ ${r.title}`),
  ];
  return {
    title: "ADE: tóm tắt hằng ngày",
    body: `24 giờ qua: ${parts.join(", ")}.${names.length > 0 ? ` ${names.join(" · ")}` : ""}`.slice(0, 400),
  };
}
