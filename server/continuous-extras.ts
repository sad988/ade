/**
 * Continuous Mode helpers that run around a run's lifecycle:
 * - cross-run file-conflict detection (two ADE runs changing the same files of one project),
 * - result delivery (commit / push + pull request) in ADE-created worktrees,
 * - the daily queue digest.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AdeRun } from "../shared/contracts";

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
    "### ⚠ Possible conflicts with other ADE runs on this project",
    ...conflicts.map(
      (c) => `- ${c.title} (${c.runId}, ${c.status}): ${c.files.slice(0, 12).join(", ")}${c.files.length > 12 ? ` (+${c.files.length - 12} more)` : ""}`,
    ),
    "Merge one branch first and rebase the other before merging.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export type DeliveryMode = "branch" | "commit" | "pull_request";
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

export function commitMessage(run: AdeRun): string {
  const tasks = run.executions.filter((e) => e.status === "completed").map((e) => `- ${e.title}`);
  return [
    `ADE: ${run.title}`.slice(0, 72),
    "",
    run.goal.split("\n")[0]!.slice(0, 300),
    "",
    ...(tasks.length > 0 ? ["Tasks:", ...tasks, ""] : []),
    `ADE run: ${run.id}`,
    ...(run.intake?.externalUrl ? [`Refs: ${run.intake.externalUrl}`] : []),
  ].join("\n");
}

export function pullRequestBody(run: AdeRun): string {
  const lines = [
    run.agreedPlanSummary || run.goal,
    "",
    "## Tasks",
    ...run.executions.map(
      (e) => `- ${e.status === "completed" ? "✅" : "⚠️"} ${e.title}${e.lastReviewVerdict ? ` — review ${e.lastReviewVerdict}` : ""}`,
    ),
    "",
    `Opened by ADE run \`${run.id}\`${run.intake?.submittedBy ? ` (requested by ${run.intake.submittedBy})` : ""}.`,
  ];
  if (run.intake?.externalUrl) lines.push(`Refs: ${run.intake.externalUrl}`);
  return lines.join("\n").slice(0, 60_000);
}

/** Commit (and optionally push + open a PR for) each ADE worktree of a completed run. */
export async function deliverRun(run: AdeRun, mode: DeliveryMode, exec: ExecFn = defaultExec): Promise<DeliveryEntry[]> {
  if (mode === "branch") return [];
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
        await exec("git", ["add", "-A"], { cwd, timeoutMs: 60_000 });
        await exec("git", ["commit", "-m", commitMessage(run)], { cwd, timeoutMs: 60_000 });
      }
      const ahead = await exec("git", ["log", "--oneline", "@{upstream}..HEAD"], { cwd, timeoutMs: 15_000 })
        .then((r) => r.stdout.trim().length > 0)
        .catch(() =>
          // No upstream yet: count commits that no other branch (local or remote) has.
          exec("git", ["rev-list", "--count", "HEAD", "--not", `--exclude=${branch}`, "--branches", "--remotes"], {
            cwd,
            timeoutMs: 15_000,
          })
            .then((r) => Number.parseInt(r.stdout.trim(), 10) > 0)
            .catch(() => true),
        );
      entry.commit = (await exec("git", ["rev-parse", "--short", "HEAD"], { cwd, timeoutMs: 15_000 })).stdout.trim();
      if (!status && !ahead) entry.skipped = "nothing to commit";
      if (mode === "pull_request" && ahead) {
        await exec("git", ["push", "-u", "origin", branch], { cwd, timeoutMs: 180_000 });
        entry.pushed = true;
        const pr = await exec(
          "gh",
          ["pr", "create", "--head", branch, "--title", `ADE: ${run.title}`.slice(0, 120), "--body", pullRequestBody(run)],
          { cwd, timeoutMs: 120_000 },
        );
        const url = pr.stdout.trim().split(/\s+/).find((w) => /^https?:\/\//.test(w));
        if (url) entry.prUrl = url;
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
    `${completed.length} completed`,
    `${failed.length} failed`,
    `${working.length} working`,
    `${queued.length} queued`,
    `${gates.length} waiting for you`,
  ];
  const names = [
    ...gates.slice(0, 3).map((r) => `⏳ ${r.title}`),
    ...failed.slice(0, 3).map((r) => `✗ ${r.title}`),
  ];
  return {
    title: "ADE daily digest",
    body: `Last 24h: ${parts.join(", ")}.${names.length > 0 ? ` ${names.join(" · ")}` : ""}`.slice(0, 400),
  };
}
