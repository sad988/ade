import { access, constants as fsConstants, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../../shared/settings";
import type {
  GatePreflightCheck,
  SetupReportPath,
  SetupSession,
} from "../../shared/contracts";
import { isWithinRoot, resolveToolPath, resolveUserPath } from "../docs-reader";
import type { AdeRunStore } from "../store";
import {
  anttConfigFromSettings,
  anttEnv,
  ensureFormalProject,
  FORMAL_LIBRARY_NAME,
  type AnttConfig,
} from "../formal";
import { isSafeGateArgv } from "./quality-gates";
import { runProcess } from "../process-runner";
import { SPEC_FIXTURE_FILES } from "./spec-fixture";

export { resolveToolPath };

// ---------------------------------------------------------------------------
// ade.gates.preflight: probe every quality-gate tool before the user enables it.
//   deslop   → `<binaryPath> -V`
//   antt     → `antt check` on a scratch copy of tests/fixtures/formal-pipeline
//   antt-core→ `<coreBinary> --version` (any executed outcome counts: it proves the binary runs)
//   e2e      → `<command[0]> --version` for bare names; existence check for path argv
// ---------------------------------------------------------------------------

const PROBE_TIMEOUT_MS = 30_000;
/** The fixture model is small; a real antt check stays well under this even cold. */
const ANTT_PREFLIGHT_TIMEOUT_MS = 120_000;

/**
 * `resolveToolPath` lives in docs-reader.ts so the gate runners and this preflight share
 * one resolution (bare name → PATH, path-like → resolveUserPath).
 */

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim());
  return (line ?? "").trim().slice(0, 240);
}

interface ProbeOutcome {
  status: "ok" | "missing" | "error";
  detail: string;
}

/**
 * Run a version probe. `lenient` treats any executed outcome (even a non-zero exit, e.g. a
 * binary without `--version`) as ok — it proves the tool runs; strict maps it to error.
 */
async function probeVersion(
  argv: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  opts: { lenient?: boolean } = {},
): Promise<ProbeOutcome> {
  const res = await runProcess(argv[0]!, argv.slice(1), {
    cwd,
    timeoutMs,
    ...(signal ? { signal } : {}),
  });
  if (res.outcome === "unavailable") {
    return { status: "missing", detail: firstLine(res.stderr) || `${argv[0]}: not found` };
  }
  if (res.outcome === "timeout") {
    return { status: "error", detail: `timed out after ${Math.round(timeoutMs / 1000)}s` };
  }
  const detail = firstLine(res.stdout) || firstLine(res.stderr) || `exit ${res.exitCode ?? res.outcome}`;
  if (res.outcome === "accepted") return { status: "ok", detail };
  if (opts.lenient) {
    return { status: "ok", detail: `${detail} (exit ${res.exitCode ?? res.outcome})` };
  }
  return { status: "error", detail: `${detail} (exit ${res.exitCode ?? res.outcome})` };
}

async function preflightDeslop(
  s: Partial<AdeSettings> | null,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<GatePreflightCheck> {
  const configured = s?.qualityGates?.deslop?.binaryPath?.trim() || "deslop-please";
  const bin = resolveToolPath(configured);
  const probe = await probeVersion([bin, "-V"], cwd, PROBE_TIMEOUT_MS, signal);
  return {
    id: "deslop",
    label: "deslop-please",
    status: probe.status,
    detail: probe.detail,
    command: [bin, "-V"],
  };
}

/**
 * The bundled AnTT smoke fixture (`server/fixtures/formal-pipeline`, shipped with the
 * plugin). Resolved relative to this module when unbundled, else relative to cwd.
 */
export function defaultSpecFixtureDir(): string {
  const candidates: string[] = [];
  try {
    // Shipped with the plugin under server/ (package.json "files"), so a packaged
    // build finds it relative to this module.
    candidates.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "formal-pipeline"));
  } catch {
    // Bundled plugin: import.meta.url may not point into the source tree.
  }
  candidates.push(path.resolve(process.cwd(), "server", "fixtures", "formal-pipeline"));
  candidates.push(path.resolve(process.cwd(), "tests", "fixtures", "formal-pipeline"));
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "src"))) return candidate;
  }
  return candidates[0]!;
}

/**
 * `antt check` on a scratch copy of the bundled fixture — the same probe the preflight
 * runs and the stronger "ADE's check" applied to a reported anttBinaryPath at apply time.
 */
async function runAnttFixtureCheck(opts: {
  binary: string;
  coreBinary: string;
  libPath?: string;
  allowedAxioms?: string[];
  nativeExtensions?: string[];
  fixtureDir?: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<ProbeOutcome & { argv?: string[] }> {
  const fixture = opts.fixtureDir ?? defaultSpecFixtureDir();
  const fixtureOnDisk = await access(path.join(fixture, "src")).then(() => true).catch(() => false);
  if (!fixtureOnDisk && opts.fixtureDir) {
    return { status: "error", detail: `fixture not found: ${fixture}` };
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-gates-preflight-"));
  try {
    const root = path.join(dir, "formal");
    if (fixtureOnDisk) {
      await cp(fixture, root, { recursive: true });
    } else {
      // Bundled plugin: the fixture ships as embedded strings (server/gates/spec-fixture.ts)
      // because import.meta.url/cwd cannot reach the source tree from the bundle.
      for (const [rel, content] of Object.entries(SPEC_FIXTURE_FILES)) {
        const target = path.join(root, rel);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    }
    const cfg: AnttConfig = {
      binary: opts.binary,
      coreBinary: opts.coreBinary,
      libPath: opts.libPath ?? "",
      timeoutMs: opts.timeoutMs,
      cacheDir: path.join(dir, "cache"),
      allowedAxioms: opts.allowedAxioms ?? [],
      nativeExtensions: opts.nativeExtensions ?? ["nat"],
    };
    const argv = [cfg.binary, "check", path.join(root, "src")];
    await ensureFormalProject(root, FORMAL_LIBRARY_NAME, cfg);
    await mkdir(cfg.cacheDir, { recursive: true });
    const res = await runProcess(cfg.binary, ["check", path.join(root, "src")], {
      cwd: root,
      env: anttEnv(cfg.cacheDir),
      timeoutMs: cfg.timeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.outcome === "unavailable") {
      return { status: "missing", detail: firstLine(res.stderr) || `${cfg.binary}: not found`, argv };
    }
    if (res.outcome === "timeout") {
      return { status: "error", detail: `antt check timed out after ${Math.round(cfg.timeoutMs / 1000)}s`, argv };
    }
    if (res.outcome === "accepted") {
      return { status: "ok", detail: "fixture model checks (no holes)", argv };
    }
    const tail = [res.stdout, res.stderr].filter((t) => t.trim()).join("\n").trim();
    return {
      status: "error",
      detail: `antt check refused the fixture (exit ${res.exitCode ?? res.outcome}): ${firstLine(tail) || "no output"}`,
      argv,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function preflightAntt(
  s: Partial<AdeSettings> | null,
  cwd: string,
  fixtureDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<GatePreflightCheck> {
  const check: GatePreflightCheck = {
    id: "antt",
    label: "AnTT (antt)",
    status: "error",
    detail: "",
  };
  const base = anttConfigFromSettings(s ?? null, "preflight", null);
  const cfg: AnttConfig = {
    ...base,
    cacheDir: path.join(os.tmpdir(), "ade-preflight-cache"),
    timeoutMs: Math.min(base.timeoutMs, ANTT_PREFLIGHT_TIMEOUT_MS),
  };
  const probe = await runAnttFixtureCheck({
    binary: cfg.binary,
    coreBinary: cfg.coreBinary,
    libPath: cfg.libPath,
    allowedAxioms: cfg.allowedAxioms,
    nativeExtensions: cfg.nativeExtensions,
    fixtureDir,
    cwd,
    timeoutMs: cfg.timeoutMs,
    ...(signal ? { signal } : {}),
  });
  if (probe.argv) check.command = probe.argv;
  check.status = probe.status === "missing" ? "missing" : probe.status;
  check.detail = probe.detail;
  return check;
}

async function preflightAnttCore(
  s: Partial<AdeSettings> | null,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<GatePreflightCheck> {
  const core = resolveToolPath(s?.anttCoreBinaryPath?.trim() || "antt-core");
  const probe = await probeVersion([core, "--version"], cwd, PROBE_TIMEOUT_MS, signal, { lenient: true });
  return {
    id: "antt-core",
    label: "AnTT kernel (antt-core)",
    status: probe.status,
    detail: probe.detail,
    command: [core, "--version"],
  };
}

async function preflightE2e(
  s: Partial<AdeSettings> | null,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<GatePreflightCheck> {
  const e2e = s?.qualityGates?.e2e;
  const command = (e2e?.command ?? []).map((v) => v.trim()).filter(Boolean);
  const check: GatePreflightCheck = {
    id: "e2e",
    label: "E2E command",
    ...(command.length > 0 ? { command } : {}),
    status: "skipped",
    detail: "",
  };
  if (!e2e?.enabled) {
    return { ...check, detail: "e2e gate is disabled in settings" };
  }
  if (command.length === 0) {
    if ((e2e.commandSource ?? "settings") === "manifest") {
      // The command comes from each project's .ade/e2e.json at gate time; there is
      // nothing global to probe.
      return {
        ...check,
        detail: "command resolved per project from .ade/e2e.json (commandSource=manifest)",
      };
    }
    return { ...check, status: "error", detail: "e2e gate is enabled but no command is configured" };
  }
  if (!isSafeGateArgv(command)) {
    return { ...check, status: "error", detail: `configured command refused by isSafeGateArgv: ${command.join(" ")}` };
  }
  const exe = resolveToolPath(command[0]!);
  // A path-like argv[0] is a project script: check it exists and is executable rather than
  // running it with --version (the script may not understand the flag or may have effects).
  if (/[/\\]/.test(command[0]!) || command[0]!.startsWith("~")) {
    try {
      await access(exe, fsConstants.X_OK);
      // The configured argv is what the gate runs; --version was never executed.
      return { ...check, status: "ok", detail: `${exe} is executable` };
    } catch {
      return { ...check, status: "missing", detail: `${exe}: not found or not executable` };
    }
  }
  const probe = await probeVersion([exe, "--version"], cwd, PROBE_TIMEOUT_MS, signal, { lenient: true });
  return { ...check, status: probe.status, detail: probe.detail, command: [exe, "--version"] };
}

export interface GatesPreflightOptions {
  /** Host settings (ade-config values); null/undefined probes the defaults. */
  settings?: Partial<AdeSettings> | null;
  /** Working directory for bare-name PATH probes and the e2e check. */
  cwd?: string;
  /** Override the bundled AnTT fixture dir (tests). */
  fixtureDir?: string;
  signal?: AbortSignal;
}

/** Probe deslop, AnTT (+ its kernel) and the e2e command; never throws for a missing tool. */
export async function runGatesPreflight(
  opts: GatesPreflightOptions = {},
): Promise<{ checks: GatePreflightCheck[]; at: string }> {
  const s = opts.settings ?? null;
  const cwd = opts.cwd?.trim() ? resolveUserPath(opts.cwd) : process.cwd();
  const checks: GatePreflightCheck[] = [];
  checks.push(await preflightDeslop(s, cwd, opts.signal));
  checks.push(await preflightAntt(s, cwd, opts.fixtureDir, opts.signal));
  checks.push(await preflightAnttCore(s, cwd, opts.signal));
  checks.push(await preflightE2e(s, cwd, opts.signal));
  return { checks, at: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// ade.gates.setup: launch the installer agent, verify its report, apply it.
// ---------------------------------------------------------------------------

/** Where the host keeps plugin settings files: $PASEO_HOME/plugin-settings/<id>/<id>-config.json. */
export function defaultPluginSettingsPath(paseoHome?: string): string {
  const home = paseoHome ?? process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
  return path.join(home, "plugin-settings", "ade", "ade-config.json");
}

/**
 * Settings the installer may fill, with the filesystem check ADE applies to each.
 * Anything else the agent reports is recorded but never written.
 */
const SETUP_SETTING_SPECS: Record<string, { kind: "binary" | "dir" | "file"; label: string }> = {
  "qualityGates.deslop.binaryPath": { kind: "binary", label: "deslop-please binary" },
  anttBinaryPath: { kind: "binary", label: "AnTT binary (antt)" },
  anttCoreBinaryPath: { kind: "binary", label: "AnTT kernel binary (antt-core)" },
  anttLibPath: { kind: "dir", label: "AnTT standard library directory" },
  anttSkillPath: { kind: "file", label: "AnTT SKILL.md" },
};

export interface SetupPathCheck extends SetupReportPath {
  inRoots: boolean;
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/** Co-reported companions that may substitute for the configured AnTT core/lib in probes. */
export interface SetupProbeOverlay {
  coreBinary?: string;
  libPath?: string;
}

/**
 * Run the preflight probe that matches a reported binary setting. Returns verified=false
 * with the probe's detail when the candidate does not survive ADE's own check.
 */
async function probeSetupBinary(
  setting: string,
  bin: string,
  ctx: SetupProbeContext,
): Promise<{ verified: boolean; detail: string }> {
  const s = ctx.settings ?? null;
  const cwd = ctx.cwd?.trim() ? resolveUserPath(ctx.cwd) : process.cwd();
  if (setting === "qualityGates.deslop.binaryPath") {
    const p = await probeVersion([bin, "-V"], cwd, PROBE_TIMEOUT_MS, ctx.signal);
    return { verified: p.status === "ok", detail: p.detail };
  }
  if (setting === "anttBinaryPath") {
    const base = anttConfigFromSettings(s, "setup-verify", null);
    const p = await runAnttFixtureCheck({
      binary: bin,
      // Prefer companions reported in the same report (already roots- and
      // type-checked): the fixture imports std/native, so probing against stale
      // settings fails whenever the report is what installs the library.
      coreBinary: ctx.overlay?.coreBinary ?? base.coreBinary,
      libPath: ctx.overlay?.libPath ?? base.libPath,
      allowedAxioms: base.allowedAxioms,
      nativeExtensions: base.nativeExtensions,
      fixtureDir: ctx.fixtureDir,
      cwd,
      timeoutMs: Math.min(base.timeoutMs, ANTT_PREFLIGHT_TIMEOUT_MS),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    return { verified: p.status === "ok", detail: p.detail };
  }
  if (setting === "anttCoreBinaryPath") {
    const p = await probeVersion([bin, "--version"], cwd, PROBE_TIMEOUT_MS, ctx.signal, { lenient: true });
    return { verified: p.status === "ok", detail: p.detail };
  }
  return { verified: true, detail: "" };
}

/** Context for the stronger per-setting probes (the same probes preflight runs). */
export interface SetupProbeContext {
  /** Current ade-config values (core binary, lib path, axioms for the antt check). */
  settings?: Partial<AdeSettings> | null;
  fixtureDir?: string;
  cwd?: string;
  signal?: AbortSignal;
  /** Verified co-reported antt companions, preferred over `settings` for the fixture check. */
  overlay?: SetupProbeOverlay;
}

/**
 * ADE's own verification of installer-reported paths. A path is writable only when it is
 * absolute, resolves (realpath) inside `setupAllowedRoots` ∪ the project dir ∪ the daemon
 * PATH, names a setting ADE knows, and passes that setting's check: binaries must be a
 * regular executable file AND survive the matching preflight probe (`deslop -V`, the AnTT
 * fixture `check`, `antt-core --version`); dirs/files must exist with the right type.
 */
export async function verifySetupPaths(input: {
  paths: readonly { setting: string; path: string; detail?: string }[];
  projectPath: string;
  allowedRoots: readonly string[];
  pathEnv?: string;
  probe?: SetupProbeContext;
}): Promise<SetupPathCheck[]> {
  const roots = [
    ...input.allowedRoots.map((r) => resolveUserPath(r)),
    resolveUserPath(input.projectPath),
    ...(input.pathEnv ?? process.env.PATH ?? "")
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter(Boolean),
  ];
  const realRoots = await Promise.all(roots.map(realpathOrSelf));

  const out: SetupPathCheck[] = [];
  // Pass 1: absolute/in-roots/known-setting/filesystem checks for every reported path.
  // `realBySetting` remembers the realpath of verified in-root entries so the probe pass
  // can overlay co-reported AnTT companions (lib/core) onto the fixture check.
  const realBySetting = new Map<string, string>();
  const probeQueue: { index: number; setting: string; real: string }[] = [];
  for (const [index, reported] of input.paths.entries()) {
    const spec = SETUP_SETTING_SPECS[reported.setting];
    const raw = reported.path.trim();
    const base: SetupPathCheck = {
      setting: reported.setting,
      path: raw,
      verified: false,
      inRoots: false,
      ...(reported.detail ? { detail: reported.detail } : {}),
    };
    if (!path.isAbsolute(raw)) {
      out.push({ ...base, detail: reported.detail ?? "path is not absolute" });
      continue;
    }
    const resolved = resolveUserPath(raw);
    const real = await realpathOrSelf(resolved);
    const inRoots = realRoots.some((root) => isWithinRoot(real, root));
    if (!spec) {
      out.push({
        ...base,
        path: resolved,
        inRoots,
        detail: reported.detail ?? `unknown setting "${reported.setting}"`,
      });
      continue;
    }
    let verified = false;
    let detail = "";
    try {
      if (spec.kind === "binary") {
        // A searchable directory passes X_OK, so require a regular file first.
        const st = await stat(real);
        if (!st.isFile()) {
          detail = "not a regular file";
        } else {
          await access(real, fsConstants.X_OK);
          verified = true;
        }
      } else {
        const st = await stat(real);
        verified = spec.kind === "dir" ? st.isDirectory() : st.isFile();
        if (!verified) detail = spec.kind === "dir" ? "not a directory" : "not a file";
      }
    } catch {
      detail = "not found or not executable";
    }
    if (verified && inRoots) realBySetting.set(reported.setting, real);
    if (verified && spec.kind === "binary" && input.probe) {
      probeQueue.push({ index, setting: reported.setting, real });
    }
    out.push({
      ...base,
      path: resolved,
      verified,
      inRoots,
      detail: detail || reported.detail,
    });
  }

  // Pass 2: run the preflight probes. The AnTT fixture imports std/native, so the
  // anttBinaryPath check prefers the lib/core companions reported in the same report
  // (already roots- and type-checked above) over whatever the current settings hold.
  if (input.probe && probeQueue.length > 0) {
    const overlay: SetupProbeOverlay = {
      ...(realBySetting.has("anttCoreBinaryPath")
        ? { coreBinary: realBySetting.get("anttCoreBinaryPath") }
        : {}),
      ...(realBySetting.has("anttLibPath") ? { libPath: realBySetting.get("anttLibPath") } : {}),
    };
    const ctx: SetupProbeContext = { ...input.probe, overlay };
    for (const item of probeQueue) {
      const probe = await probeSetupBinary(item.setting, item.real, ctx);
      if (!probe.verified) {
        const check = out[item.index]!;
        check.verified = false;
        check.detail = probe.detail || check.detail;
      }
    }
  }
  return out;
}

function setDotted(target: Record<string, unknown>, dotted: string, value: string): void {
  const parts = dotted.split(".");
  let cur = target;
  for (const part of parts.slice(0, -1)) {
    const next = cur[part];
    cur[part] = next && typeof next === "object" && !Array.isArray(next) ? next : {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

/** Merge the verified paths into the ade-config values object (in place on a clone). */
export function applySetupPatches(values: AdeSettings, checks: readonly SetupPathCheck[]): AdeSettings {
  const next = structuredClone(values) as unknown as Record<string, unknown>;
  for (const check of checks) {
    if (check.inRoots && check.verified && SETUP_SETTING_SPECS[check.setting]) {
      setDotted(next, check.setting, check.path);
    }
  }
  return next as AdeSettings;
}

/**
 * Write `$PASEO_HOME/plugin-settings/ade/ade-config.json` with the patched values. The file
 * keeps every other setting: existing values are parsed through the schema (which fills
 * defaults for anything missing) and only the reported keys are overwritten. Falls back to
 * the raw stored values when they no longer parse, so a corrupt file is not silently reset.
 *
 * NOTE: the plugin server SDK (0.21.5) exposes no settings-write API — `PluginSettings`
 * is read-only and `PaseoApi` has no settings surface — so the file is written directly.
 * The host's `settings.read()` re-reads this file; if a host ever caches values in memory
 * and a UI save overwrites the file, the applied paths would need re-applying. The file
 * shape `{version, values}` matches what the host itself writes.
 */
async function writePluginSettingsFile(
  filePath: string,
  values: AdeSettings,
): Promise<void> {
  let base: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(await readFile(filePath, "utf8")) as { values?: unknown };
    if (raw && typeof raw === "object") {
      const parsed = adeSettingsSchema.safeParse(raw.values ?? {});
      base = parsed.success
        ? (parsed.data as unknown as Record<string, unknown>)
        : raw.values && typeof raw.values === "object" && !Array.isArray(raw.values)
          ? { ...(raw.values as Record<string, unknown>) }
          : {};
    }
  } catch {
    // Missing or unreadable file: start from the schema defaults for this plugin version.
    base = adeSettingsSchema.parse({}) as unknown as Record<string, unknown>;
  }
  // `values` is a complete AdeSettings (all keys present), so a shallow spread would replace
  // nested objects like `qualityGates` wholesale and drop unrelated sub-keys the stored file
  // may carry. Merge one level deep instead: scalar/array values replace, plain objects merge.
  const merged: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(values as unknown as Record<string, unknown>)) {
    const prev = merged[key];
    merged[key] =
      val && typeof val === "object" && !Array.isArray(val) && prev && typeof prev === "object" && !Array.isArray(prev)
        ? { ...(prev as Record<string, unknown>), ...(val as Record<string, unknown>) }
        : val;
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  // The merged values are a complete v9 AdeSettings, so the file is stamped with the
  // current schema version; the host's migrate() is idempotent on them anyway.
  await writeFile(tmp, JSON.stringify({ version: adeSettings.version, values: merged }, null, 2), "utf8");
  await rename(tmp, filePath);
}

export interface ApplySetupReportInput {
  store: AdeRunStore;
  sessionId: string;
  /** A person pressed apply (ade.gates.setup.apply). */
  confirmed: boolean;
  /** Current ade-config values (for setupAllowedRoots and setupAutoApply). */
  settingsValues: AdeSettings;
  /** Override the settings file location (tests). */
  settingsFilePath?: string;
}

export interface ApplySetupReportResult {
  session: SetupSession;
  applied: boolean;
  reason?: string;
  checks: SetupPathCheck[];
}

/**
 * REQ-5 / FP-5: settings are written only when the report is non-empty, every reported path
 * is absolute, inside the allowed roots and passes ADE's own check, and either the user
 * confirmed or `setupAutoApply` is on. Anything else leaves the session "reported".
 */
export async function applySetupReport(input: ApplySetupReportInput): Promise<ApplySetupReportResult> {
  const session = input.store.getSetupSession(input.sessionId);
  if (!session) throw new Error(`Unknown setup session ${input.sessionId}`);
  if (session.status === "applied") {
    return { session, applied: true, reason: "already applied", checks: [] };
  }

  const reported = session.report?.paths ?? [];
  const finish = async (
    status: "reported" | "applied",
    fields: Partial<SetupSession>,
    audit?: { kind: "apply" | "note"; summary: string },
  ): Promise<ApplySetupReportResult> => {
    // Re-read: verification and probes take time, and the permission hook may have
    // appended audit entries meanwhile — never upsert the stale snapshot.
    const fresh = input.store.getSetupSession(session.id) ?? session;
    let next = input.store.upsertSetupSession({ ...fresh, ...fields, status });
    if (audit) next = input.store.appendSetupAudit(session.id, audit) ?? next;
    return { session: next, applied: status === "applied", checks: [] };
  };

  if (reported.length === 0) {
    const res = await finish("reported", {}, { kind: "note", summary: "apply refused: the installer reported no paths" });
    return { ...res, reason: "the installer has not reported any paths" };
  }

  const checks = await verifySetupPaths({
    paths: reported.map((p) => ({ setting: p.setting, path: p.path, ...(p.detail ? { detail: p.detail } : {}) })),
    projectPath: session.projectPath,
    allowedRoots: input.settingsValues.setupAllowedRoots,
    probe: { settings: input.settingsValues, cwd: session.projectPath },
  });
  const reportPaths: SetupReportPath[] = checks.map((c) => ({
    setting: c.setting,
    path: c.path,
    verified: c.verified,
    inRoots: c.inRoots,
    ...(c.detail ? { detail: c.detail } : {}),
  }));
  const allOk = checks.every((c) => c.inRoots && c.verified);
  const consent = input.confirmed || input.settingsValues.setupAutoApply === true;

  const withReport: Partial<SetupSession> = {
    report: { paths: reportPaths, ...(session.report?.notes ? { notes: session.report.notes } : {}) },
  };

  if (!allOk) {
    const res = await finish("reported", withReport, {
      kind: "apply",
      summary: "apply refused: a reported path is outside the allowed roots or failed ADE's check",
    });
    return {
      ...res,
      checks,
      reason: "one or more reported paths are outside setupAllowedRoots or failed verification",
    };
  }
  if (!consent) {
    const res = await finish("reported", withReport, {
      kind: "apply",
      summary: "apply refused: waiting for the user to confirm (ade.gates.setup.apply)",
    });
    return { ...res, checks, reason: "paths verified; confirm with ade.gates.setup.apply" };
  }

  const patched = applySetupPatches(input.settingsValues, checks);
  await writePluginSettingsFile(input.settingsFilePath ?? defaultPluginSettingsPath(), patched);
  const written = checks.filter((c) => SETUP_SETTING_SPECS[c.setting]).map((c) => c.setting);
  const now = new Date().toISOString();
  const res = await finish(
    "applied",
    { ...withReport, appliedAt: now },
    { kind: "apply", summary: `wrote settings: ${written.join(", ") || "(none)"}` },
  );
  return { ...res, checks, applied: true };
}

// ---------------------------------------------------------------------------
// Installer launch (ade.gates.setup)
// ---------------------------------------------------------------------------

export interface AskingLaunch {
  provider: string;
  model: string;
  providerModel: string;
  modeId?: string;
}

/** Modes that cannot install anything (plan/read-only); an installer launched there is useless. */
const PLANISH_MODE = /plan|read.?only|ask/i;
/** Asking modes known to allow edits, in preference order (mirrors pickModeForRole). */
const EDIT_CAPABLE_MODES = ["accept-edits", "auto", "build", "auto_edit", "smart", "default", "agent", "code", "edit"];

function modeIsPlanish(mode: { id: string; label?: string }): boolean {
  return PLANISH_MODE.test(mode.id) || (mode.label ? PLANISH_MODE.test(mode.label) : false);
}

/**
   * Pick the first ready provider that exposes an asking, edit-capable mode — the
   * installer must be able to pause for a person on risky commands and must be able to
   * actually install. Providers whose only modes are unattended or plan/read-only are
   * skipped.
   */
export async function pickAskingLaunch(paseo: PaseoApi): Promise<AskingLaunch | null> {
  const snapshot = await paseo.providers.waitForReady({ timeoutMs: 8000 }).catch(() => paseo.providers.snapshot());
  for (const entry of snapshot.entries) {
    if (!entry.enabled || entry.status !== "ready") continue;
    let modes = entry.modes ?? [];
    if (modes.length === 0) {
      modes =
        (await paseo.providers.listModes(entry.provider).catch(() => null))?.modes ?? [];
    }
    // Asking AND able to change things: unattended modes never ask, plan/read-only
    // modes ask but cannot install.
    const asking = modes.filter((m) => m.isUnattended !== true && !modeIsPlanish(m));
    if (asking.length === 0) continue;

    let models: { id: string; label: string; isSelectable?: boolean; isDefault?: boolean }[] =
      entry.models ?? [];
    if (models.length === 0) {
      models =
        (await paseo.providers.listModels(entry.provider).catch(() => null))?.models?.map((m) => ({
          id: m.id,
          label: m.label,
          isSelectable: m.isSelectable,
          isDefault: m.isDefault,
        })) ?? [];
    }
    const model =
      models.find((m) => m.isDefault && m.isSelectable !== false) ??
      models.find((m) => m.isSelectable !== false);
    if (!model) continue;

    const preferred = EDIT_CAPABLE_MODES.find((id) => asking.some((m) => m.id === id));
    const modeId =
      entry.defaultModeId && asking.some((m) => m.id === entry.defaultModeId)
        ? entry.defaultModeId
        : (preferred ?? asking[0]!.id);
    return {
      provider: entry.provider,
      model: model.id,
      providerModel: `${entry.provider}/${model.id}`,
      modeId,
    };
  }
  return null;
}

export function buildInstallerPrompt(input: {
  projectPath: string;
  tools: readonly string[];
  allowedRoots: readonly string[];
  sandboxHome?: string;
}): string {
  const roots = input.allowedRoots.map((r) => `- ${r}`).join("\n") || "- (none configured)";
  const steps: string[] = [];
  const wants = (t: string) => input.tools.length === 0 || input.tools.includes(t);
  if (wants("antt")) {
    steps.push(
      "1. AnTT prover: locate the existing antt/antt-core install (check PATH and the usual install locations). " +
        "Do NOT rebuild AnTT from source — a release build takes ~15 minutes and ~9 GiB — unless the project has " +
        "explicitly opted in to a rebuild (an opt-in flag or documented build step); then build only what that flag " +
        "asks for. Verify `antt check` runs on a tiny project. Report: anttBinaryPath, anttCoreBinaryPath, " +
        "anttLibPath (directory holding the AnTT standard library and native/ modules) and anttSkillPath (the " +
        "SKILL.md, if one exists).",
    );
  }
  if (wants("deslop")) {
    steps.push(
      "2. deslop-please: if it is not runnable, install it into a user-writable location and report qualityGates.deslop.binaryPath.",
    );
  }
  if (wants("e2e")) {
    steps.push(
      "3. e2e gate: find or configure the project's end-to-end test command; when the project uses .ade/e2e.json, " +
        "create it inside the project directory and install the e2e runner the project needs there (user-writable, " +
        "no system package managers), then mention the path in the report notes. A suite the project has keeps its tool; " +
        "for a new one drive the browser with `agent-browser --engine lightpanda`.",
    );
  }
  const numbered = steps.map((s, i) => s.replace(/^\d+\. /, `${i + 1}. `));
  return [
    `You are the ADE gate-tools installer for the project at ${input.projectPath}.`,
    `Requested tools: ${input.tools.join(", ") || "all"}.`,
    "",
    "Make the requested ADE quality gates runnable on this machine, then report every artifact.",
    "",
    "Do all of:",
    ...numbered,
    "",
    "Hard rules:",
    "- NEVER use sudo, su, doas, or system package managers; install only into user-writable locations.",
    `- Stay inside the project directory and these allowed roots:\n${roots}`,
    "  Anything outside them will be refused — ask through the normal permission prompt instead of bypassing.",
    input.sandboxHome ? `- This session runs with HOME=${input.sandboxHome}; treat it as scratch space.` : "",
    "",
    "When done — or when a tool cannot be installed — call the ade_gate_setup_report tool ONCE with every artifact as {setting, path} pairs (setting is the ade-config key, path is absolute), then reply with a short summary. ADE verifies each path and writes settings only after the user confirms (or immediately when setupAutoApply is on).",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export interface StartGateSetupDeps {
  paseo: PaseoApi;
  store: AdeRunStore;
  settingsValues: AdeSettings | null;
  notifications?: PluginNotifications;
}

export interface StartGateSetupInput {
  projectPath: string;
  tools: string[];
  sandboxHome?: string;
}

function newSetupSessionId(): string {
  return `setup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Launch the installer. Refusals (no allowed roots, no asking-mode provider, bad project
 * path) still produce a session with status "refused"/"failed" plus an audit entry, so the
 * UI and the audit log can show why setup did not run.
 */
export async function startGateSetup(
  deps: StartGateSetupDeps,
  input: StartGateSetupInput,
): Promise<SetupSession> {
  const projectPath = resolveUserPath(input.projectPath.trim());
  const now = () => new Date().toISOString();
  const st = await stat(projectPath).catch(() => null);
  if (!st?.isDirectory()) {
    throw new Error(`setup project path is not a directory: ${projectPath}`);
  }

  const base: SetupSession = {
    id: newSetupSessionId(),
    projectPath,
    tools: input.tools,
    ...(input.sandboxHome ? { sandboxHome: resolveUserPath(input.sandboxHome) } : {}),
    status: "launching",
    audit: [],
    createdAt: now(),
    updatedAt: now(),
  };
  deps.store.upsertSetupSession(base);

  const refuse = async (reason: string): Promise<SetupSession> => {
    deps.store.appendSetupAudit(base.id, { kind: "launch", summary: `refused: ${reason}` });
    const session = deps.store.upsertSetupSession({
      ...deps.store.getSetupSession(base.id)!,
      status: "refused",
      error: reason,
    });
    await deps.notifications
      ?.send({
        title: "ADE gate setup unavailable",
        body: reason,
        key: `ade-setup-refused-${base.id}`,
      })
      .catch(() => {});
    return session;
  };

  const s = deps.settingsValues;
  const allowedRoots = (s?.setupAllowedRoots ?? []).map((r) => r.trim()).filter(Boolean);
  if (!s) {
    return refuse("ade-config settings are unavailable");
  }
  if (allowedRoots.length === 0) {
    return refuse("setupAllowedRoots is empty — set at least one absolute root in ADE settings to enable gate setup");
  }

  const launch = await pickAskingLaunch(deps.paseo);
  if (!launch) {
    return refuse("no enabled provider exposes an asking (non-unattended) mode — the installer needs one so a person can approve risky commands");
  }

  let agent;
  try {
    agent = await deps.paseo.agents.create({
      config: {
        provider: launch.providerModel,
        ...(launch.modeId ? { modeId: launch.modeId } : {}),
      },
      cwd: projectPath,
      title: "[ADE Setup] Quality-gate tools",
      labels: {
        "ade/tools": "true",
        "ade/role": "installer",
        "ade/setup": base.id,
      },
      ...(base.sandboxHome ? { env: { HOME: base.sandboxHome } } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.store.appendSetupAudit(base.id, { kind: "launch", summary: `launch failed: ${message}` });
    const session = deps.store.upsertSetupSession({
      ...deps.store.getSetupSession(base.id)!,
      status: "failed",
      error: `could not create the installer agent: ${message}`,
    });
    await deps.notifications
      ?.send({
        title: "ADE gate setup failed",
        body: session.error ?? message,
        key: `ade-setup-failed-${base.id}`,
      })
      .catch(() => {});
    return session;
  }

  deps.store.appendSetupAudit(base.id, {
    kind: "launch",
    summary: `launched installer ${agent.id} (${launch.providerModel}${launch.modeId ? `, mode ${launch.modeId}` : ""})`,
  });
  const running = deps.store.upsertSetupSession({
    ...deps.store.getSetupSession(base.id)!,
    agentId: agent.id,
    provider: launch.provider,
    model: launch.model,
    status: "running",
  });

  const prompt = buildInstallerPrompt({
    projectPath,
    tools: input.tools,
    allowedRoots,
    ...(base.sandboxHome ? { sandboxHome: base.sandboxHome } : {}),
  });

  // The installer turn runs in the background; the report tool flips the session to
  // "reported". A finished turn without a report is noted but not fatal — the user can
  // keep prompting the agent, and a late ade_gate_setup_report still applies.
  void agent
    .run(prompt, { timeoutMs: 45 * 60 * 1000 })
    .then((result) => {
      const current = deps.store.getSetupSession(base.id);
      if (!current) return;
      if (result.status === "error") {
        if (current.status === "launching" || current.status === "running") {
          deps.store.upsertSetupSession({
            ...current,
            status: "failed",
            error: result.error ?? "installer turn failed",
          });
        }
        deps.store.appendSetupAudit(base.id, {
          kind: "note",
          summary: `installer turn failed: ${result.error ?? "unknown error"}`,
        });
        return;
      }
      deps.store.appendSetupAudit(base.id, {
        kind: "note",
        summary:
          result.status === "idle"
            ? "installer turn finished"
            : `installer turn ended with status ${result.status}`,
      });
    })
    .catch((err: unknown) => {
      const current = deps.store.getSetupSession(base.id);
      if (!current) return;
      if (current.status === "launching" || current.status === "running") {
        deps.store.upsertSetupSession({
          ...current,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      deps.store.appendSetupAudit(base.id, {
        kind: "note",
        summary: `installer turn error: ${err instanceof Error ? err.message : String(err)}`,
      });
    });

  return running;
}
