import { access, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { GateIssue, GateResult } from "../../shared/contracts";
import { isWithinRoot, resolveToolPath, resolveUserPath } from "../docs-reader";
import { argvExe, DANGEROUS_ARGV, runProcess } from "../process-runner";

// ---------------------------------------------------------------------------
// Aggregation: is the run green once quality gates are taken into account?
// ---------------------------------------------------------------------------

/**
 * The effective result of each (gate, taskId, cwd) is its latest entry: an
 * earlier failed attempt followed by a pass is green. `gatesOk` is true when
 * every effective result finished as `passed` or `skipped`.
 */
export function gatesOk(gates: readonly GateResult[]): boolean {
  return latestGateResults(gates).every((g) => g.finished && (g.status === "passed" || g.status === "skipped"));
}

/** Latest result per (gate, taskId, cwd), in first-seen order. */
export function latestGateResults(gates: readonly GateResult[]): GateResult[] {
  const byKey = new Map<string, GateResult>();
  const order: string[] = [];
  for (const g of gates) {
    const key = `${g.gate}\u0000${g.taskId}\u0000${g.cwd}`;
    if (!byKey.has(key)) order.push(key);
    byKey.set(key, g);
  }
  return order.map((k) => byKey.get(k)!);
}

export interface GateAggregate {
  ok: boolean;
  /** Finished results only (all attempts). */
  finished: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Latest result per (gate, taskId) pair — what the gate summary table shows. */
  latest: GateResult[];
}

/** Aggregate a run's gate results; `ok` is exactly `gatesOk`. */
export function aggregateGates(gates: readonly GateResult[]): GateAggregate {
  const latestByTask = new Map<string, GateResult>();
  const order: string[] = [];
  let finished = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const g of gates) {
    if (g.finished) {
      finished += 1;
      if (g.status === "passed") passed += 1;
      else if (g.status === "skipped") skipped += 1;
      else failed += 1;
    }
    const key = `${g.gate}\u0000${g.taskId}`;
    if (!latestByTask.has(key)) order.push(key);
    latestByTask.set(key, g);
  }
  return { ok: gatesOk(gates), finished, passed, failed, skipped, latest: order.map((k) => latestByTask.get(k)!) };
}

/**
 * REQ-7 delivery rule: a completed run may be committed only when its quality
 * gates are green (`gatesOk`) or a person approved the final gate — the LAST
 * final-gate history entry must be a person's `"approved"` decision
 * (auto-approvals never count).
 */
export function deliveryAllowed(
  run: {
    gates?: readonly GateResult[];
    gateHistory: readonly { kind: string; decision?: string }[];
  },
): boolean {
  if (gatesOk(run.gates ?? [])) return true;
  const lastFinal = [...run.gateHistory].reverse().find((g) => g.kind === "final");
  return lastFinal?.decision === "approved";
}

// ---------------------------------------------------------------------------
// Deslop attribution: which findings is this run responsible for?
// ---------------------------------------------------------------------------

function issueId(issue: GateIssue): string {
  return `${issue.lint}\u0000${issue.key}`;
}

/**
 * Split the current deslop findings into `counted` (new debt this run must fix:
 * not in the baseline and not already attributed by an earlier finished gate
 * result in the same cwd) and `inherited` (new relative to the baseline but
 * already reported by such a result, so another task owns them).
 * Order follows `current`; identical (lint, key) pairs collapse to the first.
 */
export function deslopAttribution(input: {
  baseline: readonly GateIssue[];
  inherited: readonly GateIssue[];
  current: readonly GateIssue[];
}): { counted: GateIssue[]; inherited: GateIssue[] } {
  const baselineIds = new Set(input.baseline.map(issueId));
  const inheritedIds = new Set(input.inherited.map(issueId));
  const counted: GateIssue[] = [];
  const inherited: GateIssue[] = [];
  const seen = new Set<string>();
  for (const issue of input.current) {
    const id = issueId(issue);
    if (baselineIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    (inheritedIds.has(id) ? inherited : counted).push(issue);
  }
  return { counted, inherited };
}

// ---------------------------------------------------------------------------
// Deslop baseline & runner
// ---------------------------------------------------------------------------

export interface DeslopGateConfig {
  binaryPath: string;
  /** deslop-please --lang value; "auto" reads every language found. */
  lang: string;
  ignoreLints: readonly string[];
  timeoutSeconds: number;
}

export interface DeslopBaseline {
  /** Allow-list produced by `deslop-please --update-allow` for this execution base. */
  allowPath: string;
  /** Diagnostics listed in the allow file, as (lint, key) pairs. */
  issues: GateIssue[];
  /** "worktree": clean detached checkout of the base commit; "cwd": the directory as it is now. */
  source: "worktree" | "cwd";
  cwd: string;
  baseCommit?: string;
  /** Set for cwd baselines: uncommitted debt is included in the baseline. */
  warning?: string;
}

interface BaselineManifestEntry {
  index: number;
  source: "worktree" | "cwd";
  cwd: string;
  baseCommit?: string;
  allowPath: string;
  worktreePath?: string;
  warning?: string;
}

interface BaselineManifest {
  version: 1;
  nextIndex: number;
  entries: Record<string, BaselineManifestEntry>;
}

export function defaultGateCacheRoot(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "ade-gate-cache");
}

/** Per-run quality-gate cache (`$PASEO_HOME/ade-gate-cache/<runId>`), deleted with the run. */
export function gateCacheDirForRun(runId: string, root = defaultGateCacheRoot()): string {
  return path.join(root, runId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

/** Remove the whole per-run gate cache (baselines, allow lists, temp worktrees). */
export async function removeGateCacheForRun(runId: string, root = defaultGateCacheRoot()): Promise<void> {
  await rm(gateCacheDirForRun(runId, root), { recursive: true, force: true });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function tailText(text: string, max = 4_000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

function processTail(res: { stdout: string; stderr: string }): string {
  return tailText([res.stdout, res.stderr].filter(Boolean).join("\n"));
}

function exitCodeOf(res: { exitCode: number | null }): number | undefined {
  return typeof res.exitCode === "number" ? res.exitCode : undefined;
}

function deslopArgv(config: DeslopGateConfig, mode: "baseline" | "check", allowPath: string): string[] {
  // Resolve once here so `~/bin/deslop` and friends work exactly like the preflight probe.
  const binary = resolveToolPath(config.binaryPath || "deslop-please");
  const argv =
    mode === "baseline"
      ? [binary, "--update-allow", allowPath]
      : [binary, "--json", "--allow", allowPath];
  if (config.lang.trim() && config.lang.trim() !== "auto") argv.push("--lang", config.lang.trim());
  for (const lint of config.ignoreLints) {
    const trimmed = lint.trim();
    if (trimmed) argv.push("--ignore", trimmed);
  }
  return argv;
}

async function runDeslopUpdateAllow(input: {
  cwd: string;
  allowPath: string;
  config: DeslopGateConfig;
  signal?: AbortSignal;
}): Promise<void> {
  const argv = deslopArgv(input.config, "baseline", input.allowPath);
  const res = await runProcess(argv[0]!, argv.slice(1), {
    cwd: input.cwd,
    timeoutMs: Math.max(5, input.config.timeoutSeconds) * 1000,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (res.outcome !== "accepted") {
    throw new Error(
      `deslop-please --update-allow failed in ${input.cwd} (${res.outcome}): ${processTail(res) || "no output"}`,
    );
  }
}

async function readAllowIssues(allowPath: string): Promise<GateIssue[]> {
  let text: string;
  try {
    text = await readFile(allowPath, "utf8");
  } catch {
    return [];
  }
  const issues: GateIssue[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const space = line.indexOf(" ");
    if (space <= 0) continue;
    const lint = line.slice(0, space).trim();
    const key = line.slice(space + 1).trim();
    if (lint && key) issues.push({ lint, key });
  }
  return issues;
}

async function readBaselineManifest(cacheDir: string): Promise<BaselineManifest> {
  try {
    const parsed = JSON.parse(await readFile(path.join(cacheDir, "baselines.json"), "utf8")) as Partial<BaselineManifest>;
    const entries: Record<string, BaselineManifestEntry> = {};
    if (parsed.entries && typeof parsed.entries === "object") {
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (value && typeof value === "object" && typeof (value as BaselineManifestEntry).allowPath === "string") {
          entries[key] = value as BaselineManifestEntry;
        }
      }
    }
    return {
      version: 1,
      nextIndex: typeof parsed.nextIndex === "number" && parsed.nextIndex > 0 ? parsed.nextIndex : 1,
      entries,
    };
  } catch {
    return { version: 1, nextIndex: 1, entries: {} };
  }
}

async function writeBaselineManifest(cacheDir: string, manifest: BaselineManifest): Promise<void> {
  await writeFile(path.join(cacheDir, "baselines.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function nextBaselineIndex(cacheDir: string, manifest: BaselineManifest): Promise<number> {
  let max = manifest.nextIndex - 1;
  try {
    for (const name of await readdir(cacheDir)) {
      const match = /^base-(\d+)\.allow$/.exec(name);
      if (match) max = Math.max(max, Number(match[1]));
    }
  } catch {
    // The cache dir was just created; a missing listing only means index 1.
  }
  return max + 1;
}

function baselineKey(cwd: string, source: "worktree" | "cwd", baseCommit?: string): string {
  return source === "worktree" ? `worktree\u0000${cwd}\u0000${baseCommit ?? ""}` : `cwd\u0000${cwd}`;
}

async function gitHead(repoCwd: string): Promise<string> {
  const res = await runProcess("git", ["rev-parse", "HEAD"], { cwd: repoCwd, timeoutMs: 60_000 });
  if (res.outcome !== "accepted" || !res.stdout.trim()) {
    throw new Error(`git rev-parse HEAD failed in ${repoCwd}: ${processTail(res) || res.outcome}`);
  }
  return res.stdout.trim().split(/\r?\n/, 1)[0]!;
}

async function removeBaselineWorktree(repoCwd: string, worktreePath: string): Promise<void> {
  const res = await runProcess("git", ["worktree", "remove", "--force", worktreePath], {
    cwd: repoCwd,
    timeoutMs: 60_000,
  });
  if (res.outcome !== "accepted") {
    throw new Error(`git worktree remove failed for ${worktreePath}: ${processTail(res) || res.outcome}`);
  }
}

async function cleanupStaleBaselineWorktree(repoCwd: string, worktreePath: string): Promise<void> {
  try {
    if (!(await pathExists(worktreePath))) return;
    await runProcess("git", ["worktree", "remove", "--force", worktreePath], { cwd: repoCwd, timeoutMs: 60_000 });
    await rm(worktreePath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of a stale cache entry; the next `worktree add` reports real errors.
  }
}

async function cwdBaselineWarning(cwd: string): Promise<string> {
  let detail = "";
  const status = await runProcess("git", ["status", "--short"], { cwd, timeoutMs: 10_000 });
  if (status.outcome === "accepted" && status.stdout.trim()) {
    detail = ` (${status.stdout.trim().split(/\r?\n/).length} uncommitted path(s) included)`;
  }
  return `Deslop baseline uses the current contents of ${cwd} as-is${detail}; uncommitted changes are part of the baseline, so pre-existing debt there is not attributed to this run.`;
}

function baselineFromEntry(entry: BaselineManifestEntry, issues: GateIssue[]): DeslopBaseline {
  return {
    allowPath: entry.allowPath,
    issues,
    source: entry.source,
    cwd: entry.cwd,
    ...(entry.baseCommit ? { baseCommit: entry.baseCommit } : {}),
    ...(entry.warning ? { warning: entry.warning } : {}),
  };
}

export interface ComputeDeslopBaselineInput {
  runId: string;
  /** Source checkout the task departs from (the target cwd, not a task worktree). */
  cwd: string;
  /** True when the task will execute in a git worktree branched off `cwd`. */
  useWorktree: boolean;
  /** Commit the worktree starts from; defaults to `git rev-parse HEAD` in `cwd`. */
  baseCommit?: string;
  config: DeslopGateConfig;
  /** Parent of the per-run cache dir; defaults to `$PASEO_HOME/ade-gate-cache`. */
  cacheRoot?: string;
  signal?: AbortSignal;
}

/**
 * Compute (or reuse) the deslop allow-list for one execution base. Worktree tasks get a
 * clean detached checkout of the base commit inside the per-run cache; non-worktree tasks
 * baseline the cwd as it is and return a warning about uncommitted debt. The allow file is
 * kept in `baselines.json` so a resume recreates a missing baseline instead of sharing state.
 */
export async function computeDeslopBaseline(input: ComputeDeslopBaselineInput): Promise<DeslopBaseline> {
  const cwd = path.resolve(resolveUserPath(input.cwd));
  const cacheDir = gateCacheDirForRun(input.runId, input.cacheRoot ?? defaultGateCacheRoot());
  await mkdir(cacheDir, { recursive: true });
  return withCwdLock(cacheDir, async () => {
    const manifest = await readBaselineManifest(cacheDir);
    const source = input.useWorktree ? "worktree" : "cwd";
    const baseCommit = source === "worktree" ? input.baseCommit?.trim() || (await gitHead(cwd)) : undefined;
    const key = baselineKey(cwd, source, baseCommit);
    const existing = manifest.entries[key];
    if (existing && (await pathExists(existing.allowPath))) {
      if (existing.worktreePath) await cleanupStaleBaselineWorktree(cwd, existing.worktreePath);
      return baselineFromEntry(existing, await readAllowIssues(existing.allowPath));
    }

    const index = existing?.index ?? (await nextBaselineIndex(cacheDir, manifest));
    const allowPath = path.join(cacheDir, `base-${index}.allow`);
    const worktreePath = source === "worktree" ? path.join(cacheDir, `base-${index}`) : undefined;
    let warning: string | undefined;

    if (source === "worktree" && worktreePath) {
      await cleanupStaleBaselineWorktree(cwd, worktreePath);
      const add = await runProcess("git", ["worktree", "add", "--detach", worktreePath, baseCommit!], {
        cwd,
        timeoutMs: 120_000,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (add.outcome !== "accepted") {
        throw new Error(`git worktree add failed for ${worktreePath}: ${processTail(add) || add.outcome}`);
      }
      try {
        await runDeslopUpdateAllow({ cwd: worktreePath, allowPath, config: input.config, ...(input.signal ? { signal: input.signal } : {}) });
      } finally {
        // Best-effort: a removal failure must not mask the --update-allow error; a leftover
        // temp worktree is retried by cleanupStaleBaselineWorktree on the next baseline.
        await removeBaselineWorktree(cwd, worktreePath).catch(() => {});
      }
    } else {
      warning = await cwdBaselineWarning(cwd);
      await runDeslopUpdateAllow({ cwd, allowPath, config: input.config, ...(input.signal ? { signal: input.signal } : {}) });
    }

    const entry: BaselineManifestEntry = {
      index,
      source,
      cwd,
      ...(baseCommit ? { baseCommit } : {}),
      allowPath,
      ...(worktreePath ? { worktreePath } : {}),
      ...(warning ? { warning } : {}),
    };
    manifest.entries[key] = entry;
    manifest.nextIndex = Math.max(manifest.nextIndex, index + 1);
    await writeBaselineManifest(cacheDir, manifest);
    return baselineFromEntry(entry, await readAllowIssues(allowPath));
  });
}

interface DeslopReport {
  ok: boolean;
  diagnostics: GateIssue[];
}

function parseDeslopReport(stdout: string): DeslopReport | null {
  try {
    const parsed = JSON.parse(stdout) as { ok?: unknown; diagnostics?: unknown };
    if (typeof parsed.ok !== "boolean") return null;
    const diagnostics = Array.isArray(parsed.diagnostics)
      ? parsed.diagnostics.flatMap((d) => {
          if (!d || typeof d !== "object") return [];
          const { lint, key } = d as { lint?: unknown; key?: unknown };
          return typeof lint === "string" && lint.trim() && typeof key === "string" && key.trim()
            ? [{ lint: lint.trim(), key: key.trim() }]
            : [];
        })
      : [];
    return { ok: parsed.ok, diagnostics };
  } catch {
    return null;
  }
}

/**
 * Issues owned by other tasks in a cwd: the `counted` findings of each other task's latest
 * verdict-bearing (failed/passed) finished deslop result. Inheriting only `counted` keeps
 * ownership with the task that first reported a finding — a sibling's `inherited` copy would
 * otherwise let the finding circulate with no owner — and skipping `error`/`skipped` results
 * keeps an earlier failed result's ownership when a later attempt could not run the gate.
 */
function deslopInheritedIssues(
  results: readonly GateResult[],
  opts: { cwd: string; excludeTaskId: string },
): GateIssue[] {
  const cwd = path.resolve(opts.cwd);
  const latestByTask = new Map<string, number>();
  results.forEach((result, index) => {
    if (result.gate !== "deslop" || !result.finished || result.taskId === opts.excludeTaskId) return;
    if (result.status !== "failed" && result.status !== "passed") return;
    if (path.resolve(result.cwd) !== cwd) return;
    latestByTask.set(result.taskId, index);
  });
  const seen = new Set<string>();
  const inherited: GateIssue[] = [];
  for (const index of [...latestByTask.values()].sort((a, b) => a - b)) {
    for (const issue of results[index]!.counted) {
      const id = issueId(issue);
      if (seen.has(id)) continue;
      seen.add(id);
      inherited.push(issue);
    }
  }
  return inherited;
}

export interface RunDeslopGateInput {
  cwd: string;
  taskId: string;
  attempts: number;
  baseline: DeslopBaseline;
  /** Earlier gate results of the run; finished deslop results in the same cwd feed `inherited`. */
  priorResults?: readonly GateResult[];
  config: DeslopGateConfig;
  signal?: AbortSignal;
  now?: () => string;
}

/**
 * Run `deslop-please --json --allow <baseline>` in the task cwd. The gate passes exactly when
 * the report's `ok` is true; counted/inherited attribution uses the baseline allow-list and
 * finished results from other tasks in the same cwd.
 */
export async function runDeslopGate(input: RunDeslopGateInput): Promise<GateResult> {
  const cwd = path.resolve(input.cwd);
  const at = input.now?.() ?? new Date().toISOString();
  const base: GateResult = {
    gate: "deslop",
    taskId: input.taskId,
    cwd,
    status: "error",
    attempts: input.attempts,
    counted: [],
    inherited: [],
    at,
    finished: true,
  };
  const argv = deslopArgv(input.config, "check", input.baseline.allowPath);
  const res = await runProcess(argv[0]!, argv.slice(1), {
    cwd,
    timeoutMs: Math.max(5, input.config.timeoutSeconds) * 1000,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const outputTail = processTail(res);
  const withExit: GateResult = { ...base, ...(exitCodeOf(res) !== undefined ? { exitCode: exitCodeOf(res) } : {}), outputTail };
  if (res.outcome === "unavailable") return withExit;
  const report = parseDeslopReport(res.stdout);
  if (!report) {
    return { ...withExit, status: "error" };
  }
  const ignored = new Set(input.config.ignoreLints.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const current = report.diagnostics.filter((d) => !ignored.has(d.lint.toLowerCase()));
  const attribution = deslopAttribution({
    baseline: input.baseline.issues,
    inherited: deslopInheritedIssues(input.priorResults ?? [], { cwd, excludeTaskId: input.taskId }),
    current,
  });
  return {
    ...withExit,
    status: report.ok ? "passed" : "failed",
    counted: attribution.counted,
    inherited: attribution.inherited,
  };
}

// ---------------------------------------------------------------------------
// E2E gate: one safe argv command per task cwd (settings or `.ade/e2e.json`).
// ---------------------------------------------------------------------------

export interface E2eGateConfig {
  command: readonly string[];
  commandSource: "settings" | "manifest";
  timeoutSeconds: number;
}

export interface ResolvedE2eCommand {
  argv: string[];
  source: "settings" | "manifest" | "none";
  /** Optional manifest `cwd`, already resolved against the task's executionCwd. */
  cwd?: string;
  /** Optional manifest `timeoutSeconds` override. */
  timeoutSeconds?: number;
  /** Why the command cannot be used (invalid JSON/shape, unsafe cwd). */
  problem?: string;
}

interface E2eManifest {
  argv: string[];
  cwd?: string;
  timeoutSeconds?: number;
}

/**
 * Parse `.ade/e2e.json`: exactly `{ "command": [..], "cwd"?: "..", "timeoutSeconds"?: n }`.
 * Anything else (bare array, `e2e`/`argv` keys, non-string entries) is rejected.
 */
async function parseE2eManifest(executionCwd: string, text: string): Promise<E2eManifest | { problem: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { problem: `invalid .ade/e2e.json: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { problem: ".ade/e2e.json must be an object with a string-array \"command\"" };
  }
  const obj = parsed as Record<string, unknown>;
  const command = obj.command;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((v) => typeof v === "string" && v.trim())
  ) {
    return { problem: ".ade/e2e.json \"command\" must be a non-empty array of strings" };
  }
  const manifest: E2eManifest = { argv: command.map((v) => (v as string).trim()) };
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== "string" || !obj.cwd.trim()) {
      return { problem: ".ade/e2e.json \"cwd\" must be a non-empty string" };
    }
    const resolved = path.resolve(executionCwd, obj.cwd.trim());
    // Compare canonical paths: a lexical check would accept a symlink inside the
    // workspace that points outside it. Both sides must exist.
    const [realBase, realCwd] = await Promise.all([
      realpath(executionCwd).catch(() => null),
      realpath(resolved).catch(() => null),
    ]);
    if (!realBase || !realCwd) {
      return { problem: `.ade/e2e.json \"cwd\" must be an existing directory inside the task workspace (${executionCwd})` };
    }
    if (!isWithinRoot(realCwd, realBase)) {
      return { problem: `.ade/e2e.json \"cwd\" must stay inside the task workspace (${executionCwd})` };
    }
    manifest.cwd = realCwd;
  }
  if (obj.timeoutSeconds !== undefined) {
    if (typeof obj.timeoutSeconds !== "number" || !Number.isFinite(obj.timeoutSeconds) || obj.timeoutSeconds <= 0) {
      return { problem: ".ade/e2e.json \"timeoutSeconds\" must be a positive number" };
    }
    // Same ceiling as the settings schema (3600s); the runner also floors at 5s.
    manifest.timeoutSeconds = Math.min(obj.timeoutSeconds, 3600);
  }
  return manifest;
}

function settingsE2eArgv(config: E2eGateConfig): string[] {
  return config.command.map((v) => v.trim()).filter(Boolean);
}

/**
 * Resolve the e2e argv for one cwd. `commandSource: "settings"` always uses the configured
 * command; `"manifest"` prefers `<cwd>/.ade/e2e.json` (`{command, cwd?, timeoutSeconds?}`) and
 * falls back to settings when the file is absent. A present but malformed manifest is a gate
 * error, not a silent fallback.
 */
export async function resolveE2eCommand(cwd: string, config: E2eGateConfig): Promise<ResolvedE2eCommand> {
  const executionCwd = path.resolve(cwd);
  if (config.commandSource === "settings") {
    const argv = settingsE2eArgv(config);
    return { argv, source: argv.length > 0 ? "settings" : "none" };
  }
  const manifestPath = path.join(executionCwd, ".ade", "e2e.json");
  let text: string;
  try {
    text = await readFile(manifestPath, "utf8");
  } catch {
    const argv = settingsE2eArgv(config);
    return { argv, source: argv.length > 0 ? "settings" : "none" };
  }
  const manifest = await parseE2eManifest(executionCwd, text);
  if ("problem" in manifest) {
    return { argv: [], source: "manifest", problem: manifest.problem };
  }
  return {
    argv: manifest.argv,
    source: "manifest",
    ...(manifest.cwd ? { cwd: manifest.cwd } : {}),
    ...(manifest.timeoutSeconds !== undefined ? { timeoutSeconds: manifest.timeoutSeconds } : {}),
  };
}

export interface RunE2eGateInput {
  cwd: string;
  taskId: string;
  attempts: number;
  config: E2eGateConfig;
  signal?: AbortSignal;
  now?: () => string;
}

/**
 * Run the resolved e2e argv without a shell. Exit 0 is `passed`; a non-zero exit is `failed`;
 * an enabled gate with no command is `error` (misconfiguration is never green); unsafe argv,
 * spawn failure and timeout are `error` too.
 */
export async function runE2eGate(input: RunE2eGateInput): Promise<GateResult> {
  const cwd = path.resolve(input.cwd);
  const at = input.now?.() ?? new Date().toISOString();
  const base: GateResult = {
    gate: "e2e",
    taskId: input.taskId,
    cwd,
    status: "error",
    attempts: input.attempts,
    counted: [],
    inherited: [],
    at,
    finished: true,
  };
  const resolved = await resolveE2eCommand(cwd, input.config);
  if (resolved.problem) {
    return { ...base, status: "error", outputTail: resolved.problem };
  }
  if (resolved.argv.length === 0) {
    return { ...base, status: "error", outputTail: "e2e gate enabled but no command configured" };
  }
  const problem = gateArgvProblem(resolved.argv);
  if (problem) {
    return { ...base, status: "error", outputTail: `unsafe e2e command: ${problem}` };
  }
  const runCwd = resolved.cwd ?? cwd;
  const timeoutSeconds = resolved.timeoutSeconds ?? input.config.timeoutSeconds;
  const res = await runProcess(resolved.argv[0]!, resolved.argv.slice(1), {
    cwd: runCwd,
    timeoutMs: Math.max(5, timeoutSeconds) * 1000,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const outputTail = processTail(res);
  const withExit: GateResult = { ...base, ...(exitCodeOf(res) !== undefined ? { exitCode: exitCodeOf(res) } : {}), outputTail };
  if (res.outcome === "accepted") return { ...withExit, status: "passed" };
  if (typeof res.exitCode === "number") return { ...withExit, status: "failed" };
  return withExit;
}

// ---------------------------------------------------------------------------
// Human-readable gate summaries (forum posts + final gate summary).
// ---------------------------------------------------------------------------

function issueLabel(issue: GateIssue): string {
  return `${issue.lint} ${issue.key}`.trim();
}

/** Body for one gate-result forum post. */
export function formatGateResultBody(result: GateResult): string {
  const lines = [
    `Gate: ${result.gate}`,
    `Task: ${result.taskId}`,
    `Cwd: ${result.cwd}`,
    `Status: ${result.status}${result.finished ? "" : " (unfinished)"}`,
    `Attempt: ${result.attempts}`,
  ];
  if (result.exitCode !== undefined) lines.push(`Exit code: ${result.exitCode}`);
  if (result.counted.length > 0) {
    lines.push("", "Counted findings:", ...result.counted.map((i) => `- ${issueLabel(i)}`));
  }
  if (result.inherited.length > 0) {
    lines.push("", "Inherited findings:", ...result.inherited.map((i) => `- ${issueLabel(i)}`));
  }
  if (result.outputTail) lines.push("", "Output tail:", "```", result.outputTail, "```");
  return lines.join("\n");
}

/**
 * Markdown table appended to the final gate summary: latest result per (gate, taskId, cwd).
 * Returns an empty string when the run recorded no gate results.
 */
export function formatGateSummary(gates: readonly GateResult[]): string {
  const latest = latestGateResults(gates);
  if (latest.length === 0) return "";
  const rows = latest.map((g) => {
    const findings = [...g.counted, ...g.inherited].map(issueLabel);
    const findingCell = findings.length > 0 ? findings.join("; ") : g.status === "error" ? (g.outputTail ?? "error") : "-";
    return `| ${g.gate} | ${g.taskId} | ${g.status.toUpperCase()} | ${g.attempts} | ${findingCell.replace(/\|/g, "\\|")} |`;
  });
  return ["Quality gates", "", "| Gate | Task | Result | Attempts | Evidence |", "|---|---|---|---|---|", ...rows].join("\n");
}

// ---------------------------------------------------------------------------
// Review-loop bound: extra cycles granted to gate failures only.
// ---------------------------------------------------------------------------

/**
 * Bound of the holistic review loop. `extraGateCycles` cycles beyond
 * `maxReviewCycles` are granted one at a time, only when the last cycle failed
 * solely because of a gate (`lastCycleGateOnly`) and fewer than
 * `maxGateAttempts` gate attempts were used (`gateAttemptsUsed`). The bound
 * never exceeds `maxReviewCycles + maxGateAttempts - 1`, so gate fixes stay
 * within `maxGateAttempts - 1` extra cycles.
 */
export function nextReviewBound(
  maxReviewCycles: number,
  extraGateCycles: number,
  maxGateAttempts: number,
  lastCycleGateOnly: boolean,
  gateAttemptsUsed: number,
): number {
  const grant = lastCycleGateOnly && gateAttemptsUsed < maxGateAttempts ? 1 : 0;
  return Math.min(maxReviewCycles + maxGateAttempts - 1, maxReviewCycles + extraGateCycles + grant);
}

/**
 * One CHANGES_REQUESTED step of the holistic review loop: count the cycle when it is
 * beyond `maxReviewCycles` and recompute the bound. This is the exact decision
 * `executeSingleTask` applies after a failed review (gate-only or reviewer-requested).
 */
export function gateCycleBound(input: {
  cycle: number;
  maxReviewCycles: number;
  extraGateCycles: number;
  maxGateAttempts: number;
  lastCycleGateOnly: boolean;
}): { extraGateCycles: number; reviewBound: number } {
  const extraGateCycles =
    input.cycle > input.maxReviewCycles ? input.extraGateCycles + 1 : input.extraGateCycles;
  return {
    extraGateCycles,
    reviewBound: nextReviewBound(
      input.maxReviewCycles,
      extraGateCycles,
      input.maxGateAttempts,
      input.lastCycleGateOnly,
      extraGateCycles,
    ),
  };
}

// ---------------------------------------------------------------------------
// argv safety for gate commands (deslop binary flags aside, e2e commands)
// ---------------------------------------------------------------------------

const GATE_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "csh",
  "tcsh",
  "nu",
  "ion",
  "elvish",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

const GATE_REMOTE_FETCHERS = new Set(["curl", "wget", "aria2c"]);
const GATE_PRIVILEGE = new Set(["sudo", "su", "doas", "pkexec", "run0"]);
const GATE_PACKAGE_MANAGERS = new Set([
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "pacman",
  "zypper",
  "apk",
  "brew",
  "port",
  "snap",
  "flatpak",
  "pkg",
  "pkgin",
]);
/** Package managers that are also everyday runners: refused only for install-like subcommands. */
const GATE_PM_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "pip", "pip3", "poetry", "cargo", "go", "gem", "composer"]);
const GATE_PM_INSTALL_SUBCOMMANDS = new Set(["install", "i", "add", "get", "update", "upgrade"]);
/** Interpreters: an eval flag turns a script path into arbitrary code. */
const GATE_INTERPRETERS = new Set(["node", "nodejs", "deno", "bun", "python", "python3", "perl", "ruby", "php", "lua"]);
const GATE_EVAL_FLAGS = new Set(["-e", "--eval", "-c", "--command", "-p", "--print", "-r"]);
/** Programs that run a remotely fetched or arbitrary package: refused as gate commands. */
const GATE_REMOTE_RUNNERS = new Set(["npx", "bunx"]);
/** `npm exec` / `pnpm dlx` / `yarn dlx` (and `bun x`) fetch and run package code. */
const GATE_DLX_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set(["exec", "x"]),
  pnpm: new Set(["dlx", "exec"]),
  yarn: new Set(["dlx", "exec"]),
  bun: new Set(["x"]),
};

interface WrapperSpec {
  /** Options that consume the next argv element. */
  valueFlags: ReadonlySet<string>;
  /** Leading positional operands before the wrapped command (timeout's duration). */
  skipPositionals: number;
  /** `env`-style leading NAME=VALUE assignments before the command. */
  assignments?: boolean;
}

/** Wrappers whose payload can be recovered by skipping their options. */
const GATE_WRAPPER_SPECS: Record<string, WrapperSpec> = {
  env: { valueFlags: new Set(["-u", "--unset", "-C", "--chdir"]), skipPositionals: 0, assignments: true },
  timeout: { valueFlags: new Set(["-s", "--signal", "-k", "--kill-after"]), skipPositionals: 1 },
  nice: { valueFlags: new Set(["-n", "--adjustment"]), skipPositionals: 0 },
  nohup: { valueFlags: new Set(), skipPositionals: 0 },
  time: { valueFlags: new Set(), skipPositionals: 0 },
  stdbuf: { valueFlags: new Set(["-o", "--output", "-e", "--error", "-i", "--input"]), skipPositionals: 0 },
  setsid: { valueFlags: new Set(), skipPositionals: 0 },
  command: { valueFlags: new Set(), skipPositionals: 0 },
  builtin: { valueFlags: new Set(), skipPositionals: 0 },
  exec: { valueFlags: new Set(["-a"]), skipPositionals: 0 },
};

/** Wrappers that cannot be verified statically: xargs appends stdin, busybox picks an applet, chrt/ionice/taskset take policy positionals. */
const GATE_REFUSED_WRAPPERS = new Set(["xargs", "busybox", "chrt", "ionice", "taskset"]);

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * `env` options are allowlisted for gate commands. `-S`/`--split-string` (and any
 * other unrecognized option) is refused: it re-splits its argument into a new
 * command line, which would hide a shell or fetcher from the argv checks.
 */
const ENV_LONG_VALUE_FLAGS = new Set([
  "--unset",
  "--chdir",
  "--argv0",
  "--block-signal",
  "--default-signal",
  "--ignore-signal",
]);
const ENV_LONG_PLAIN_FLAGS = new Set(["--ignore-environment", "--null", "--debug", "--help", "--version"]);

function unwrapEnvArgv(argv: readonly string[]): { ok: true; argv: string[] } | { ok: false; problem: string } {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") {
      i += 1;
      break;
    }
    // A lone "-" is env's old spelling of -i.
    if (a === "-") {
      i += 1;
      continue;
    }
    if (!a.startsWith("-")) break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      if (ENV_LONG_VALUE_FLAGS.has(name)) {
        i += eq === -1 ? 2 : 1;
        continue;
      }
      if (ENV_LONG_PLAIN_FLAGS.has(name) && eq === -1) {
        i += 1;
        continue;
      }
      return { ok: false, problem: `unsupported env option \`${name}\` in gate commands` };
    }
    // Short-option cluster: i/0/v take no value; u/C take a value (the rest of
    // this argument or the next one); S is refused outright.
    let j = 1;
    let takeNext = false;
    while (j < a.length) {
      const ch = a[j]!;
      if (ch === "i" || ch === "0" || ch === "v") {
        j += 1;
        continue;
      }
      if (ch === "u" || ch === "C") {
        if (j === a.length - 1) takeNext = true;
        j = a.length;
        break;
      }
      if (ch === "S") {
        return { ok: false, problem: "env option `-S`/`--split-string` is not allowed in gate commands" };
      }
      return { ok: false, problem: `unsupported env option \`${a}\` in gate commands` };
    }
    i += takeNext ? 2 : 1;
  }
  while (i < argv.length && ENV_ASSIGNMENT.test(argv[i]!)) i += 1;
  if (i >= argv.length) return { ok: false, problem: "`env` without a command" };
  return { ok: true, argv: argv.slice(i) };
}

/** Peel known wrapper programs off an argv until the real command is exposed. */
function unwrapGateArgv(argv: readonly string[]): { ok: true; argv: string[] } | { ok: false; problem: string } {
  let cur = argv.map(String);
  for (let depth = 0; depth < 8; depth += 1) {
    const exe = argvExe(cur);
    if (!exe) return { ok: false, problem: "empty command" };
    if (GATE_REFUSED_WRAPPERS.has(exe)) {
      return { ok: false, problem: `wrapper \`${exe}\` cannot be verified in gate commands` };
    }
    if (exe === "env") {
      const env = unwrapEnvArgv(cur);
      if (!env.ok) return env;
      cur = env.argv;
      continue;
    }
    const spec = GATE_WRAPPER_SPECS[exe];
    if (!spec) return { ok: true, argv: cur };
    let i = 1;
    while (i < cur.length) {
      const a = cur[i]!;
      if (a === "--") {
        i += 1;
        break;
      }
      if (a.startsWith("-") && a !== "-") {
        const eq = a.indexOf("=");
        const flag = eq === -1 ? a : a.slice(0, eq);
        i += spec.valueFlags.has(flag) && eq === -1 ? 2 : 1;
        continue;
      }
      break;
    }
    if (spec.assignments) {
      while (i < cur.length && ENV_ASSIGNMENT.test(cur[i]!)) i += 1;
    }
    for (let n = 0; n < spec.skipPositionals && i < cur.length; n += 1) i += 1;
    if (i >= cur.length) return { ok: false, problem: `\`${exe}\` without a command` };
    cur = cur.slice(i);
  }
  return { ok: false, problem: "too many nested wrappers" };
}

/** Index of the wrapped command inside `words` (after a wrapper's options), or -1. */
function wrapperPayloadIndex(words: readonly RawWord[], spec: WrapperSpec): number {
  let i = 1;
  while (i < words.length) {
    const a = words[i]!.text;
    if (a === "--") {
      i += 1;
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      const eq = a.indexOf("=");
      const flag = eq === -1 ? a : a.slice(0, eq);
      i += spec.valueFlags.has(flag) && eq === -1 ? 2 : 1;
      continue;
    }
    break;
  }
  if (spec.assignments) {
    while (i < words.length && ENV_ASSIGNMENT.test(words[i]!.text)) i += 1;
  }
  for (let n = 0; n < spec.skipPositionals && i < words.length; n += 1) i += 1;
  return i < words.length ? i : -1;
}

/**
 * Why a gate argv is refused, or null when it is safe to run. argv only (no
 * shell): known wrappers are unwrapped first, then the command is checked
 * against the existing dangerous list plus shell interpreters, eval flags
 * (including combined short flags and `python -m pip install`), remote
 * fetchers/runners, privilege wrappers and package installers.
 */
export function gateArgvProblem(argv: readonly string[]): string | null {
  const unwrapped = unwrapGateArgv(argv);
  if (!unwrapped.ok) return unwrapped.problem;
  const safe = unwrapped.argv;
  const exe = argvExe(safe);
  if (!exe) return "empty command";
  if (GATE_SHELLS.has(exe)) return `shell interpreter \`${exe}\` is not allowed in gate commands`;
  if (GATE_REMOTE_FETCHERS.has(exe)) return `remote fetcher \`${exe}\` is not allowed in gate commands`;
  if (GATE_PRIVILEGE.has(exe)) return `privilege wrapper \`${exe}\` is not allowed in gate commands`;
  if (DANGEROUS_ARGV.some((re) => re.test(exe))) return `command \`${exe}\` is not allowed in gate commands`;
  if (GATE_PACKAGE_MANAGERS.has(exe)) return `package installer \`${exe}\` is not allowed in gate commands`;
  if (GATE_REMOTE_RUNNERS.has(exe)) return `remote package runner \`${exe}\` is not allowed in gate commands`;
  const sub = (safe[1] ?? "").toLowerCase();
  if (GATE_DLX_SUBCOMMANDS[exe]?.has(sub)) {
    return `remote package runner \`${exe} ${sub}\` is not allowed in gate commands`;
  }
  if (exe === "find" && safe.slice(1).some((a) => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir")) {
    return "`find -exec` is not allowed in gate commands";
  }
  if (GATE_PM_RUNNERS.has(exe)) {
    if (GATE_PM_INSTALL_SUBCOMMANDS.has(sub) || /^i(nstall)?$/.test(sub)) {
      return `package install via \`${exe} ${sub}\` is not allowed in gate commands`;
    }
  }
  // Versioned interpreter names (python3.12, node22) normalize to the base name
  // before the eval-flag check; a trailing digit/dot run is the version suffix.
  const interpExe = exe.replace(/[\d.]+$/, "") || exe;
  if (interpExe === "deno" && sub === "eval") return "`deno eval` is not allowed in gate commands";
  if (GATE_INTERPRETERS.has(interpExe)) {
    for (const arg of safe.slice(1)) {
      const flag = arg.split("=", 1)[0]!.toLowerCase();
      if (GATE_EVAL_FLAGS.has(flag)) {
        return `eval flag \`${arg}\` is not allowed for interpreter \`${exe}\` in gate commands`;
      }
      // Combined short flags hide the same eval forms: `node -pe`, `perl -ne`.
      if (/^-[a-zA-Z]{2,}$/.test(arg) && /[ecpr]/.test(arg.slice(1))) {
        return `eval flag \`${arg}\` is not allowed for interpreter \`${exe}\` in gate commands`;
      }
    }
    // `python -m pip install …` installs packages without naming pip as the program.
    const m = safe.indexOf("-m");
    if (m !== -1 && /^pip/.test(safe[m + 1] ?? "")) {
      const installArg = safe.slice(m + 2).find((a) => GATE_PM_INSTALL_SUBCOMMANDS.has(a.toLowerCase()) || /^i(nstall)?$/.test(a.toLowerCase()));
      if (installArg) {
        return `package install via \`${exe} -m ${safe[m + 1]} ${installArg}\` is not allowed in gate commands`;
      }
    }
  }
  return null;
}

/** True when the argv may run as a gate command (see `gateArgvProblem`). */
export function isSafeGateArgv(argv: readonly string[]): boolean {
  return gateArgvProblem(argv) === null;
}

// ---------------------------------------------------------------------------
// Setup-permission classification (installer agent hook support)
// ---------------------------------------------------------------------------

/** Destructive command patterns, shared with the ADE permission guard. */
export const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm(?=(?:[^\n;&|]*\s)(?:-[a-zA-Z]*r[a-zA-Z]*(?=\s|$)|--recursive(?=\s|$)))(?=(?:[^\n;&|]*\s)(?:-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)|--force(?=\s|$)))\s+[^\n;&|]+/i,
  /\bgit\s+push\b[^\n;&|]*(?:--force|-f)(?:\s|$)/i,
  /\bgit\s+reset\b[^\n;&|]*--hard(?:\s|$)/i,
  /\bgit\s+clean\b[^\n;&|]*(?:-(?:[a-zA-Z]*f[a-zA-Z]*d|[a-zA-Z]*d[a-zA-Z]*f)[a-zA-Z]*|-f\b[^\n;&|]*-d\b|-d\b[^\n;&|]*-f\b|--force\b[^\n;&|]*(?:-d\b|--dir\b)|(?:-d\b|--dir\b)[^\n;&|]*--force\b)/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
];

export interface SetupToken {
  /** Raw token text (quotes removed). */
  text: string;
  destructive: boolean;
  privileged: boolean;
  remoteScript: boolean;
  pathOutside: boolean;
  /** Reaches outside the machine or controls services/processes (ssh, scp, systemctl, kill, git push, …). */
  outward: boolean;
  /** Target of a `cd`/`pushd` that could not be resolved to a concrete path. */
  cdUnparseable: boolean;
}

export type SetupPermissionVerdict = "auto" | "needs_bypass" | "deny";

/**
 * Classify a setup permission request from its shell tokens.
 * - any destructive token → `deny`;
 * - not a tool call, or any privileged / remoteScript / pathOutside /
 *   outward / unparseable-`cd` token → `needs_bypass` (a person must approve);
 * - otherwise → `auto`.
 *
 * Known `auto` cases that can still write outside the roots with no path-like
 * token on the command line (accepted per spec's "otherwise auto"): `make
 * install`, `python3 setup.py install`, `gem build`-style build helpers. The
 * installer prompt and the allowed-roots audit trail are the mitigation.
 */
export function classifySetupPermission(
  tokens: readonly Pick<
    SetupToken,
    "destructive" | "privileged" | "remoteScript" | "pathOutside" | "outward" | "cdUnparseable"
  >[],
  isTool: boolean,
): SetupPermissionVerdict {
  if (tokens.some((t) => t.destructive)) return "deny";
  if (!isTool) return "needs_bypass";
  if (tokens.some((t) => t.privileged || t.remoteScript || t.pathOutside || t.outward || t.cdUnparseable)) {
    return "needs_bypass";
  }
  return "auto";
}

interface RawWord {
  text: string;
  /** Contains an unquoted or double-quoted `$`/backtick expansion. */
  expansion: boolean;
}

/** Split one command segment into words, honoring '…', "…" and backslash escapes. */
function splitWords(segment: string): { words: RawWord[]; unbalanced: boolean } {
  const words: RawWord[] = [];
  let cur = "";
  let expansion = false;
  let started = false;
  let quote: "'" | '"' | null = null;
  let unbalanced = false;
  const flush = () => {
    if (started || cur.length > 0) {
      words.push({ text: cur, expansion });
      cur = "";
      expansion = false;
      started = false;
    }
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "\\") {
      const next = segment[i + 1];
      if (next !== undefined) {
        cur += next;
        i += 1;
      } else {
        unbalanced = true;
      }
      started = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else {
        if (ch === "$" || ch === "`") expansion = true;
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === "$" || ch === "`") expansion = true;
    cur += ch;
    started = true;
  }
  if (quote !== null) unbalanced = true;
  flush();
  return { words, unbalanced };
}

/** Split a shell command line into segments on ; && || | & and newlines (quote-aware). */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      const next = command[i + 1];
      if (next !== undefined) {
        cur += next;
        i += 1;
      }
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r") {
      segments.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function looksLikePath(word: string): boolean {
  if (!word || word.startsWith("-")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(word)) return false; // URL
  return (
    word === "." ||
    word === ".." ||
    word === "~" ||
    /^~[^/]/.test(word) || // ~user, ~-, ~+ — a home path
    word.startsWith("./") ||
    word.startsWith("../") ||
    word.startsWith("/") ||
    word.startsWith("~/") ||
    word.includes("/")
  );
}

/** Install subcommands of user-level installers (cargo/go/pip/gem/…). */
const SETUP_INSTALL_SUBCOMMANDS = new Set(["install", "i"]);
/** Flags selecting an install destination inside (or outside) the allowed roots. */
const SETUP_DEST_FLAGS = new Set([
  "--prefix",
  "--target",
  "-t",
  "--root",
  "--home",
  "--install-root",
  "--destdir",
  "--python-user-base",
]);
/** `pip install --user` writes to the user site-packages: outside unless a root covers it. */
const SETUP_USER_FLAGS = new Set(["--user"]);

/** Strip redirections glued to a word (`>/etc/x`, `2>>~/.bashrc`, `&>f`, `<in`). */
function stripLeadingRedirect(word: string): string {
  return word.replace(/^\d*(?:>>?|<<?|&>>?|>&|<)/, "");
}

/**
 * Path candidates inside one word: the word itself, the value of `--flag=path`
 * / `VAR=path`, and redirect targets. Redirections are stripped first so
 * `echo x >/etc/passwd` yields `/etc/passwd`.
 */
function pathCandidates(word: string): string[] {
  const t = stripLeadingRedirect(word);
  if (!t) return [];
  const eq = t.indexOf("=");
  if (eq > 0 && (t.startsWith("-") || ENV_ASSIGNMENT.test(t))) {
    const v = t.slice(eq + 1);
    return v ? [v] : [];
  }
  return [t];
}

/** Bodies of `$(…)`, `` `…` ``, `<(…)` and `>(…)` substitutions inside a segment. */
function substitutionBodies(text: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end === -1) {
        bodies.push(text.slice(i + 1));
        break;
      }
      bodies.push(text.slice(i + 1, end));
      i = end;
      continue;
    }
    if ((ch === "$" || ch === "<" || ch === ">") && text[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === "(") depth += 1;
        else if (text[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) bodies.push(text.slice(i + 2, j - 1));
      i = j - 1;
    }
  }
  return bodies;
}

/**
 * Resolve a path-like candidate the way the shell would (cwd-relative, `~` expanded).
 * `home` overrides `~` expansion — a sandboxed installer session runs with a different
 * HOME than the daemon's, so `~` must resolve against the session's HOME.
 */
function resolvePathCandidate(candidate: string, cwd: string, home?: string): string {
  if (candidate.startsWith("/")) return resolveUserPath(candidate);
  if (candidate.startsWith("~")) {
    const homeDir = home?.trim() ? resolveUserPath(home) : os.homedir();
    if (candidate === "~") return homeDir;
    if (candidate.startsWith("~/")) return path.join(homeDir, candidate.slice(2));
    return resolveUserPath(candidate); // ~user etc.: not resolvable, flagged pathOutside by the caller
  }
  return path.resolve(cwd, candidate);
}

/**
 * True when an install command's destination is provably inside the allowed
 * roots (`--prefix`, `--target`, `--root`, … pointing into a root).
 */
function installDestInsideRoots(args: readonly string[], cwd: string, roots: readonly string[], home?: string): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i]!;
    if (SETUP_USER_FLAGS.has(t.toLowerCase())) return false;
    const eq = t.indexOf("=");
    const flag = (eq === -1 ? t : t.slice(0, eq)).toLowerCase();
    if (!SETUP_DEST_FLAGS.has(flag)) continue;
    const value = eq !== -1 ? t.slice(eq + 1) : args[i + 1];
    if (!value) continue;
    const resolved = resolvePathCandidate(value, cwd, home);
    return roots.some((root) => isWithinRoot(resolved, root));
  }
  return false;
}

/** `rustup` subcommands that mutate the toolchain under ~/.rustup. */
const RUSTUP_MUTATING = new Set(["default", "toolchain", "target", "component", "override", "update", "self", "set", "uninstall"]);

/**
 * Setup-permission "outward" programs: remote shells/transfer and raw sockets reach
 * outside the machine, and service/process control changes host state — none carry a
 * path-like token, so without this they would auto-approve. A person must approve.
 * `git push` is handled separately (it is a subcommand, not a program).
 */
const SETUP_OUTWARD_PROGRAMS = new Set([
  // remote access / file transfer / raw network
  "ssh", "scp", "sftp", "rsync", "rsh", "nc", "netcat", "ncat", "socat", "telnet", "ftp", "lftp", "tftp", "mosh",
  // service and process control
  "systemctl", "service", "kill", "killall", "pkill", "crontab", "at", "batch", "systemd-run", "launchctl", "loginctl",
]);

/** `git` global options that consume the following argument. */
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** The first git subcommand, skipping global options (`git -C dir push`, `git --git-dir=x status`). */
function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return (args[i + 1] ?? "").toLowerCase();
    if (GIT_VALUE_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a.toLowerCase();
  }
  return "";
}

/** True when the command pushes to a remote — outward-facing, so a person approves. */
function gitPushRisk(args: readonly string[]): boolean {
  return gitSubcommand(args) === "push";
}

/**
 * Destructive git invocations the segment regexes miss when global options sit
 * between `git` and the subcommand (`git -C dir reset --hard`, `git --git-dir=x
 * clean -fd`). Mirrors DESTRUCTIVE_COMMAND_PATTERNS: reset --hard, push --force,
 * clean with both a force and a dir flag.
 */
function gitDestructiveArgs(args: readonly string[]): boolean {
  const sub = gitSubcommand(args);
  if (sub === "reset") return args.includes("--hard");
  if (sub === "push") return args.some((a) => a === "--force" || a === "-f");
  if (sub === "clean") {
    const force = args.some((a) => a === "--force" || /^-[a-zA-Z]*f/.test(a));
    const dir = args.some((a) => a === "--dir" || /^-[a-zA-Z]*d/.test(a));
    return force && dir;
  }
  return false;
}

/**
 * True when the command installs into a user-level location (cargo/go/pip/gem/
 * pipx `install`, `npm -g`, `python -m pip install`, `yarn global`, `uv tool`/`uv
 * pip`, `rustup` mutations, `npx`/dlx remote code, `git config --global`) without
 * a destination flag that provably lands inside the allowed roots.
 */
function setupInstallRisk(program: string, args: readonly string[], cwd: string, roots: readonly string[], home?: string): boolean {
  const sub = args.find((t) => !t.startsWith("-"))?.toLowerCase() ?? "";
  if (GATE_INTERPRETERS.has(program)) {
    const m = args.indexOf("-m");
    if (m !== -1 && /^pip/.test(args[m + 1] ?? "")) {
      return args.slice(m + 2).some((t) => SETUP_INSTALL_SUBCOMMANDS.has(t.toLowerCase()));
    }
    return false;
  }
  // npx/bunx and the dlx/exec forms fetch and run remote package code.
  if (GATE_REMOTE_RUNNERS.has(program)) return true;
  if (program === "npm" || program === "pnpm" || program === "yarn" || program === "bun") {
    if (GATE_DLX_SUBCOMMANDS[program]?.has(sub)) return true;
    if (program === "yarn" && sub === "global") return true;
    const global =
      args.some((t) => t === "-g" || t === "--global" || t.startsWith("--location=global")) ||
      (args.includes("--location") && args[args.indexOf("--location") + 1] === "global");
    return global && !installDestInsideRoots(args, cwd, roots, home);
  }
  if (["cargo", "go", "pip", "pip3", "gem", "pipx"].includes(program)) {
    return SETUP_INSTALL_SUBCOMMANDS.has(sub) && !installDestInsideRoots(args, cwd, roots, home);
  }
  if (program === "uv") {
    const i = args.findIndex((a) => a === "tool" || a === "pip");
    return i !== -1 && SETUP_INSTALL_SUBCOMMANDS.has((args[i + 1] ?? "").toLowerCase());
  }
  if (program === "rustup") return RUSTUP_MUTATING.has(sub);
  if (program === "git" && args.includes("config") && args.some((a) => a === "--global" || a === "--system")) {
    return true;
  }
  return false;
}

/**
 * True when an interpreter is invoked with an eval flag (`-c`, `-e`, `--eval`,
 * combined short flags like `perl -ne`, `deno eval`): the payload is code ADE
 * cannot inspect, so the command fails closed.
 */
function interpreterEvalRisk(program: string, args: readonly string[]): boolean {
  if (!GATE_INTERPRETERS.has(program)) return false;
  if (program === "deno" && args.some((a) => a.toLowerCase() === "eval")) return true;
  return args.some((a) => {
    const flag = a.split("=", 1)[0]!.toLowerCase();
    if (GATE_EVAL_FLAGS.has(flag)) return true;
    return /^-[a-zA-Z]{2,}$/.test(a) && /[ecpr]/.test(a.slice(1));
  });
}

/** `(`, `{` and closing `)`/`}` around a word (`(sudo`, `id)`) are syntax, not names. */
function cleanWord(word: string): string {
  return word.replace(/^[({]+/, "").replace(/[)}]+$/, "");
}

/**
 * Tokenize a shell command line for `classifySetupPermission`. Each returned
 * token carries the risk flags: `destructive` (shared ADE denylist patterns),
 * `privileged` (sudo/su/doas/…, system package managers, shells, wrappers
 * whose payload cannot be verified, user-level installers writing outside the
 * roots), `remoteScript` (curl/wget/… or a URL handed to a shell),
 * `pathOutside` (a path-like word — including redirect targets, `--flag=path`
 * and `VAR=path` values — resolving outside `roots`, defaulting to `cwd`, or
 * an expansion that cannot be resolved), `outward` (remote shells/transfer,
 * service/process control, `git push` — programs that need a person even with
 * no path on the line) and `cdUnparseable` (a `cd`/`pushd` target that cannot
 * be resolved to a concrete path). `opts.home` overrides `~` expansion for
 * sandboxed sessions. Command substitutions (`$(…)`, backticks, `<(…)`) and
 * `sh -c` payloads are tokenized recursively.
 */
export function tokenizeShell(
  command: string,
  opts: { cwd?: string; roots?: readonly string[]; home?: string } = {},
  depth = 0,
): SetupToken[] {
  const cwd = opts.cwd?.trim() ? resolveUserPath(opts.cwd) : process.cwd();
  const roots = (opts.roots ?? []).map(resolveUserPath);
  const home = opts.home?.trim() ? resolveUserPath(opts.home) : undefined;
  const effectiveRoots = roots.length > 0 ? roots : [cwd];
  const tokens: SetupToken[] = [];

  for (const segment of splitSegments(command)) {
    const destructive = DESTRUCTIVE_COMMAND_PATTERNS.some((re) => re.test(segment));
    // Command substitutions run their own commands: inspect them too.
    if (depth < 4) {
      for (const body of substitutionBodies(segment)) {
        tokens.push(...tokenizeShell(body, opts, depth + 1));
      }
    }
    const { words, unbalanced } = splitWords(segment);
    if (words.length === 0) continue;

    const texts = words.map((w) => cleanWord(w.text));
    let program = path.basename(texts[0] ?? "").toLowerCase();
    let payloadIdx = 0;
    let wrapperUnverifiable = false;
    const wrapperSpec = GATE_WRAPPER_SPECS[program];
    if (wrapperSpec) {
      const idx = wrapperPayloadIndex(words, wrapperSpec);
      if (idx === -1) {
        wrapperUnverifiable = true;
      } else {
        payloadIdx = idx;
        program = path.basename(texts[idx] ?? "").toLowerCase();
      }
    } else if (GATE_REFUSED_WRAPPERS.has(program)) {
      wrapperUnverifiable = true;
    }
    // `eval` runs its arguments as shell code, like `sh -c`: flag it and recurse.
    const isShell = GATE_SHELLS.has(program) || program === "eval";
    const segmentArgs = texts.slice(payloadIdx + 1);
    // `git -C dir reset --hard`-style invocations evade the adjacent-word regexes;
    // check the parsed subcommand too so they still deny.
    const destructiveGit = program === "git" && gitDestructiveArgs(segmentArgs);
    // System package managers change the machine, not just the workspace; shells,
    // `eval`, unverifiable wrappers and interpreter eval flags run code ADE cannot see.
    const privilegedProgram =
      wrapperUnverifiable ||
      GATE_PRIVILEGE.has(program) ||
      GATE_PACKAGE_MANAGERS.has(program) ||
      isShell ||
      interpreterEvalRisk(program, segmentArgs) ||
      setupInstallRisk(program, segmentArgs, cwd, effectiveRoots, home);
    const remoteProgram = GATE_REMOTE_FETCHERS.has(program);
    // Outward-facing programs and `git push` need a person even though they carry
    // no path-like token that could land outside the roots.
    const outwardProgram =
      SETUP_OUTWARD_PROGRAMS.has(program) || (program === "git" && gitPushRisk(segmentArgs));

    // `sh -c "…"` / `bash -c '…'`: the payload is a whole command line.
    if (isShell && depth < 4) {
      for (const w of words.slice(payloadIdx + 1)) {
        if (/[\s;&|`$()]/.test(w.text)) {
          tokens.push(...tokenizeShell(w.text, opts, depth + 1));
        }
      }
    }

    words.forEach((word, index) => {
      const text = texts[index]!;
      const base = path.basename(text).toLowerCase();
      const token: SetupToken = {
        text,
        destructive: destructive || destructiveGit,
        // Risky programs are flagged on every token that names them, not only
        // the first word (`env sudo …`, `(sudo …)`, `xargs sudo …`).
        privileged:
          privilegedProgram ||
          wrapperUnverifiable ||
          GATE_PRIVILEGE.has(base) ||
          GATE_PACKAGE_MANAGERS.has(base) ||
          GATE_SHELLS.has(base),
        remoteScript:
          remoteProgram ||
          GATE_REMOTE_FETCHERS.has(base) ||
          (isShell && index > payloadIdx && /^https?:\/\//i.test(text)),
        outward:
          outwardProgram ||
          SETUP_OUTWARD_PROGRAMS.has(base) ||
          (base === "git" && gitPushRisk(texts.slice(index + 1))),
        pathOutside: false,
        cdUnparseable: false,
      };
      for (const candidate of pathCandidates(text)) {
        if (word.expansion) {
          // An unresolvable expansion in a path position fails closed.
          if (looksLikePath(candidate) || candidate.startsWith("~")) token.pathOutside = true;
          continue;
        }
        if (candidate.startsWith("~") && candidate !== "~" && !candidate.startsWith("~/")) {
          token.pathOutside = true; // ~user is not resolvable here: fail closed
          continue;
        }
        if (looksLikePath(candidate)) {
          const resolved = resolvePathCandidate(candidate, cwd, home);
          if (!effectiveRoots.some((root) => isWithinRoot(resolved, root))) token.pathOutside = true;
        }
      }
      tokens.push(token);
    });

    // A `cd`/`pushd` whose target cannot be resolved to a concrete path needs a person.
    if ((program === "cd" || program === "pushd") && payloadIdx + 1 < words.length) {
      const target = words[payloadIdx + 1]!;
      const targetText = texts[payloadIdx + 1]!;
      const unparseable =
        unbalanced || target.expansion || /[$`*?[\]{}]/.test(targetText) || targetText === "";
      const idx = tokens.findIndex((t) => t.text === targetText);
      if (unparseable && idx !== -1) tokens[idx]!.cdUnparseable = true;
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Per-cwd serialization: gates run one at a time in the same directory.
// ---------------------------------------------------------------------------

const cwdTails = new Map<string, Promise<void>>();

/**
 * Run `fn` after every earlier `withCwdLock` call on the same resolved cwd has
 * finished. Different cwds run concurrently; the same cwd is serialized.
 */
export async function withCwdLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(cwd);
  const prev = cwdTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  cwdTails.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    void tail.then(() => {
      if (cwdTails.get(key) === tail) cwdTails.delete(key);
    });
  }
}

// ---------------------------------------------------------------------------
// Engine integration: baseline contexts, gate execution, forum posts.
// `debate-engine.ts` keeps only short calls into this section.
// ---------------------------------------------------------------------------

import type { AdeRun, WorkspaceTaskPlan, WorkspaceTargetInput } from "../../shared/contracts";
import { firstExecutionTarget, isExecutionTarget } from "../../shared/contracts";
import { forumThreadIdForTask, GENERAL_THREAD_ID } from "../../shared/forum";
import type { AdeRunStore } from "../store";

/** Per-task gate configuration resolved once per execution phase. */
export interface TaskGateContext {
  deslop?: {
    config: DeslopGateConfig;
    baseline?: DeslopBaseline;
    baselineError?: string;
  };
  e2e?: E2eGateConfig;
  maxGateAttempts: number;
}

export interface GateRunOutcome {
  results: GateResult[];
  /** Reviewer-facing issues when a gate failed; empty when every gate passed/skipped. */
  issues: string[];
  /** True when the cycle's only failure came from quality gates (review+conformance approved). */
  gateOnly: boolean;
}

/** The settings slice gate execution needs (a full `SettingsValues` satisfies it). */
export interface GateSettingsSlice {
  qualityGates?: {
    deslop?: {
      enabled?: boolean;
      binaryPath?: string;
      lang?: string;
      ignoreLints?: string[];
      timeoutSeconds?: number;
    };
    e2e?: {
      enabled?: boolean;
      command?: string[];
      commandSource?: "settings" | "manifest";
      timeoutSeconds?: number;
    };
  };
  maxGateAttempts?: number;
}

function gateExecutionTarget(
  run: AdeRun,
  task: WorkspaceTaskPlan,
): { target?: WorkspaceTargetInput; matched: boolean } {
  const executionTargets = run.targets.filter(isExecutionTarget);
  const matchedTarget =
    executionTargets.find((t) => t.cwd === task.targetCwd) ??
    executionTargets.find((t) => t.workspaceId === task.targetWorkspaceId);
  const target = matchedTarget ?? firstExecutionTarget(run.targets);
  return { target, matched: Boolean(matchedTarget) };
}

/**
 * Compute every deslop baseline before any task executor starts. Worktree tasks baseline a
 * detached checkout of the source cwd's HEAD; non-worktree tasks baseline the cwd as-is (with
 * a Run coordination warning that uncommitted debt is included). Baseline failures become
 * `error` gate results at gate time rather than blocking execution.
 */
export async function buildTaskGateContexts(input: {
  store: AdeRunStore;
  runId: string;
  run: AdeRun;
  settings: GateSettingsSlice | null;
  signal: AbortSignal;
}): Promise<Map<string, TaskGateContext>> {
  const { store, runId, run, settings: s, signal } = input;
  const contexts = new Map<string, TaskGateContext>();
  const qg = s?.qualityGates;
  const deslopConfig: DeslopGateConfig | undefined = qg?.deslop?.enabled
    ? {
        binaryPath: qg.deslop.binaryPath ?? "deslop-please",
        lang: qg.deslop.lang ?? "auto",
        ignoreLints: qg.deslop.ignoreLints ?? [],
        timeoutSeconds: qg.deslop.timeoutSeconds ?? 120,
      }
    : undefined;
  const e2eConfig: E2eGateConfig | undefined = qg?.e2e?.enabled
    ? {
        command: qg.e2e.command ?? [],
        commandSource: qg.e2e.commandSource ?? "settings",
        timeoutSeconds: qg.e2e.timeoutSeconds ?? 300,
      }
    : undefined;
  if (!deslopConfig && !e2eConfig) return contexts;
  const maxGateAttempts = s?.maxGateAttempts ?? 2;

  for (const task of run.tasksPlan) {
    if (task.kind === "formal") continue;
    const { target } = gateExecutionTarget(run, task);
    if (!target) continue;
    const context: TaskGateContext = { maxGateAttempts };
    if (deslopConfig) {
      const useWorktree = Boolean(task.useWorktree && target.isGit && run.config.autoCreateWorktree);
      try {
        const baseline = await computeDeslopBaseline({
          runId,
          cwd: target.cwd,
          useWorktree,
          config: deslopConfig,
          signal,
        });
        if (baseline.warning) {
          store.appendLog(runId, "warn", `Task "${task.title}": ${baseline.warning}`);
          store.ensureForumThread(runId, {
            id: GENERAL_THREAD_ID,
            kind: "general",
            title: "Run coordination",
          });
          store.addForumPost(runId, {
            threadId: GENERAL_THREAD_ID,
            authorRole: "system",
            agentId: null,
            kind: "status",
            summary: `Deslop baseline warning for "${task.title}"`,
            body: baseline.warning,
          });
        }
        context.deslop = { config: deslopConfig, baseline };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        store.appendLog(runId, "warn", `Deslop baseline for "${task.title}" failed: ${message}`);
        context.deslop = { config: deslopConfig, baselineError: message };
      }
    }
    if (e2eConfig) context.e2e = e2eConfig;
    contexts.set(task.id, context);
  }
  return contexts;
}

function appendGateResult(store: AdeRunStore, runId: string, result: GateResult): void {
  store.mutate(runId, (r) => {
    r.gates = [...(r.gates ?? []), result];
  });
}

function nextGateAttempts(
  store: AdeRunStore,
  runId: string,
  gate: GateResult["gate"],
  taskId: string,
  cwd: string,
): number {
  let attempts = 0;
  for (const g of store.get(runId)?.gates ?? []) {
    if (g.gate === gate && g.taskId === taskId && g.cwd === cwd && g.finished) {
      attempts = Math.max(attempts, g.attempts);
    }
  }
  return attempts + 1;
}

function postGateResult(
  store: AdeRunStore,
  runId: string,
  task: WorkspaceTaskPlan,
  result: GateResult,
  parentId?: string,
): void {
  const label = result.gate === "deslop" ? "Deslop" : result.gate === "e2e" ? "E2E" : "Spec";
  const verdict =
    result.status === "failed" || result.status === "error" ? "GATE_FAILED" : "GATE_PASSED";
  store.addForumPost(runId, {
    threadId: forumThreadIdForTask(task.id),
    ...(parentId ? { parentId } : {}),
    authorRole: "system",
    agentId: null,
    kind: "verification",
    verdict,
    summary: `${label} gate ${result.status.toUpperCase()} for "${task.title}" (attempt ${result.attempts})`,
    body: formatGateResultBody(result),
  });
}

function gateReviewIssues(result: GateResult): string[] {
  if (result.status === "passed" || result.status === "skipped") return [];
  const label = result.gate === "deslop" ? "deslop" : result.gate === "e2e" ? "e2e" : "spec";
  const findings = [...result.counted, ...result.inherited].map((i) => `${i.lint} ${i.key}`.trim());
  const detail = findings.length > 0 ? ` Findings: ${findings.slice(0, 8).join("; ")}` : "";
  const tail = result.outputTail ? ` ${result.outputTail.slice(0, 500)}` : "";
  return [`${label} gate ${result.status}${result.exitCode !== undefined ? ` (exit ${result.exitCode})` : ""}.${detail}${tail}`.trim()];
}

/**
 * Run the task's configured quality gates once, serialized per execution cwd. Results are
 * appended to `run.gates` inside the lock so a concurrent task in the same cwd sees finished
 * deslop attribution from this task before its own gate runs.
 */
export async function runTaskQualityGates(
  store: AdeRunStore,
  input: {
    runId: string;
    task: WorkspaceTaskPlan;
    executionCwd: string;
    gateContext?: TaskGateContext;
    parentId?: string;
    signal: AbortSignal;
  },
): Promise<GateRunOutcome> {
  const { runId, task, executionCwd, gateContext, parentId, signal } = input;
  const results: GateResult[] = [];
  if (!gateContext || (!gateContext.deslop && !gateContext.e2e)) {
    return { results, issues: [], gateOnly: false };
  }

  await withCwdLock(executionCwd, async () => {
    const priorResults = store.get(runId)?.gates ?? [];
    if (gateContext.deslop) {
      const cwd = path.resolve(executionCwd);
      let result: GateResult;
      if (gateContext.deslop.baselineError || !gateContext.deslop.baseline) {
        result = {
          gate: "deslop",
          taskId: task.id,
          cwd,
          status: "error",
          attempts: nextGateAttempts(store, runId, "deslop", task.id, cwd),
          counted: [],
          inherited: [],
          at: new Date().toISOString(),
          finished: true,
          outputTail: gateContext.deslop.baselineError ?? "deslop baseline unavailable",
        };
      } else {
        result = await runDeslopGate({
          cwd,
          taskId: task.id,
          attempts: nextGateAttempts(store, runId, "deslop", task.id, cwd),
          baseline: gateContext.deslop.baseline,
          priorResults,
          config: gateContext.deslop.config,
          signal,
        });
      }
      appendGateResult(store, runId, result);
      results.push(result);
    }
    if (gateContext.e2e) {
      const cwd = path.resolve(executionCwd);
      const result = await runE2eGate({
        cwd,
        taskId: task.id,
        attempts: nextGateAttempts(store, runId, "e2e", task.id, cwd),
        config: gateContext.e2e,
        signal,
      });
      appendGateResult(store, runId, result);
      results.push(result);
    }
  });

  for (const result of results) postGateResult(store, runId, task, result, parentId);
  const issues = results.flatMap((r) => gateReviewIssues(r));
  return { results, issues, gateOnly: issues.length > 0 };
}
