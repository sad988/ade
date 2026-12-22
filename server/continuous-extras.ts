/**
 * Continuous Mode helpers that run around a run's lifecycle:
 * - cross-run file-conflict detection (two ADE runs changing the same files of one project),
 * - result delivery (a local Conventional Commits commit) in ADE-created worktrees,
 * - the daily queue digest.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type AdeRun, COMMIT_TYPES, type CommitType, normalizeCommitType } from "../shared/contracts";

const execFileAsync = promisify(execFile);

export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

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

export type DeliveryMode = "branch" | "commit";
export type DeliveryEntry = NonNullable<AdeRun["delivery"]>[number];

/** ADE-created worktrees of a run (never the user's own checkout). */
export function deliveryCwds(run: AdeRun): string[] {
  const cwds = new Set<string>();
  const created = new Set(run.createdWorkspaceIds ?? []);
  for (const t of run.targets) {
    if (created.has(t.workspaceId) && t.isGit) cwds.add(t.cwd);
  }
  for (const ex of run.executions) {
    if (ex.isWorktree && ex.executionCwd) cwds.add(ex.executionCwd);
  }
  return Array.from(cwds);
}

const CONVENTIONAL_PREFIX = new RegExp(`^(${COMMIT_TYPES.join("|")}|bugs?|bugfix|hotfix|feature)(\\([^)]*\\))?!?:\\s*`, "i");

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
 * Commit each ADE worktree of a completed run locally on its `ade/*` branch. ADE never pushes:
 * pushing and merging stay with the user.
 */
export async function deliverRun(run: AdeRun, mode: DeliveryMode, exec: ExecFn = defaultExec): Promise<DeliveryEntry[]> {
  if (mode !== "commit") return [];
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
      const status = (await exec("git", ["status", "--porcelain"], { cwd, timeoutMs: 15_000 })).stdout.trim();
      if (status) {
        const message = commitMessage(run);
        await exec("git", ["add", "-A"], { cwd, timeoutMs: 60_000 });
        await exec("git", ["commit", "-m", message], { cwd, timeoutMs: 60_000 });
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
          entry.skipped = "nothing to commit";
        }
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
    `${gates.length} chờ bạn duyệt`,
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
