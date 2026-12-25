import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AnttOutcome,
  type FormalProperty,
  type FormalPropertyState,
  type FormalState,
  normalizeStatementText,
  normalizeTheoremName,
} from "../shared/formal";
import type { AdeSettings } from "../shared/settings";
import { isWithinRoot, resolveToolPath, resolveUserPath } from "./docs-reader";
import { runProcess } from "./process-runner";

/** Text of errors handed to the prover per attempt. */
const MAX_ISSUE_CHARS = 6_000;

export interface AnttConfig {
  binary: string;
  coreBinary: string;
  /** Folder of AnTT's standard library (`ANTT/lib`); empty = no `std` mount. */
  libPath: string;
  timeoutMs: number;
  /** Absolute cache folder for this run (ANTT_CACHE_DIR). */
  cacheDir: string;
  allowedAxioms: string[];
  nativeExtensions: string[];
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function tail(text: string, max = MAX_ISSUE_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

/** AnTT config for one run from host settings; a run's own formal state pins axioms/extensions. */
export function anttConfigFromSettings(
  s: Partial<AdeSettings> | null,
  runId: string,
  formal?: { allowedAxioms: string[]; nativeExtensions: string[] } | null,
): AnttConfig {
  return {
    // resolveToolPath keeps bare names bare (PATH lookup) — the same resolution the
    // ade.gates.preflight probes use, so a green preflight means the gate finds the tool.
    binary: resolveToolPath(s?.anttBinaryPath?.trim() || "antt"),
    coreBinary: resolveToolPath(s?.anttCoreBinaryPath?.trim() || "antt-core"),
    libPath: s?.anttLibPath?.trim() ? resolveUserPath(s.anttLibPath.trim()) : "",
    timeoutMs: (s?.anttCheckTimeoutSeconds ?? 600) * 1000,
    cacheDir: anttCacheDirForRun(runId),
    allowedAxioms: formal?.allowedAxioms ?? s?.allowedAxioms ?? [],
    nativeExtensions: formal?.nativeExtensions ?? s?.allowedNativeExtensions ?? ["nat"],
  };
}

export function anttEnv(cacheDir: string): NodeJS.ProcessEnv {
  return { ...process.env, ANTT_CACHE_DIR: cacheDir };
}

export function defaultAnttCacheRoot(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "ade-antt-cache");
}

/** Per-run cache: never shared across runs (AnTT trusts its cache). */
export function anttCacheDirForRun(runId: string, root = defaultAnttCacheRoot()): string {
  return path.join(root, runId.replace(/[^A-Za-z0-9_-]/g, "_"));
}

/** Library name of every ADE-managed model; theorems are `model.<Module>.<name>`. */
export const FORMAL_LIBRARY_NAME = "model";

// ---------------------------------------------------------------------------
// Project scaffold & integrity
// ---------------------------------------------------------------------------

export interface ProjectFileContent {
  name: string;
  mounts: Record<string, string>;
  "native-extensions": string[];
  axioms: string[];
}

export function expectedProjectFile(cfg: Pick<AnttConfig, "libPath" | "nativeExtensions" | "allowedAxioms">, libraryName: string): ProjectFileContent {
  const mounts: Record<string, string> = {};
  if (cfg.libPath.trim()) {
    const lib = path.resolve(cfg.libPath.trim());
    mounts.std = lib;
    mounts.native = path.join(lib, "native");
  }
  return {
    name: libraryName,
    mounts,
    "native-extensions": [...cfg.nativeExtensions],
    axioms: [...cfg.allowedAxioms],
  };
}

const LIB_HEADER = (libraryName: string) =>
  [
    `-- ${libraryName}: formal model managed by ADE.`,
    "-- Each module file must be named by its parent: `pub mod Foo` here makes src/Foo.antt the module",
    `-- ${libraryName}.Foo. Theorems agreed in the plan must be declared with the exact approved names.`,
    "",
  ].join("\n");

/**
 * Create `<root>/antt-project.json` and `<root>/src/Lib.antt` if missing, and restore the
 * project file when it differs from what ADE expects. Returns issues for any tampering.
 */
export async function ensureFormalProject(
  root: string,
  libraryName: string,
  cfg: Pick<AnttConfig, "libPath" | "nativeExtensions" | "allowedAxioms">,
): Promise<{ created: boolean; issues: string[] }> {
  const issues: string[] = [];
  await mkdir(path.join(root, "src"), { recursive: true });
  const projectPath = path.join(root, "antt-project.json");
  const expected = expectedProjectFile(cfg, libraryName);
  const expectedText = `${JSON.stringify(expected, null, 2)}\n`;
  let created = false;
  let existing: string | null = null;
  try {
    existing = await readFile(projectPath, "utf8");
  } catch {
    existing = null;
  }
  if (existing === null) {
    created = true;
  } else {
    let same = false;
    try {
      same = JSON.stringify(JSON.parse(existing)) === JSON.stringify(expected);
    } catch {
      same = false;
    }
    if (!same) {
      issues.push(
        "antt-project.json was changed (axioms, native extensions or mounts). ADE manages this file; it was restored. Do not edit it — prove the properties without extra axioms.",
      );
    }
  }
  if (existing === null || issues.length > 0) {
    await writeFile(projectPath, expectedText, "utf8");
  }
  const libPath = path.join(root, "src", "Lib.antt");
  try {
    await readFile(libPath, "utf8");
  } catch {
    await writeFile(libPath, LIB_HEADER(libraryName), "utf8");
    created = true;
  }
  return { created, issues };
}

/** Source text of the line(s) that declare `name`'s signature (top level, `name … : type`). */
export function extractSignatureText(source: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = source.split("\n");
  const head = new RegExp(`^(?:(?:pattern|unfoldable|abbrev|pub|instance|axiom)\\s+)*${escaped}(?:\\s+\\{[^}]*\\})*\\s+:(?:\\s|$)`);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!head.test(line)) continue;
    const collected = [line.slice(line.indexOf(":") + 1)];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (next.trim() === "" || !/^\s/.test(next)) break;
      if (/^\s+unfolding\b/.test(next)) break;
      collected.push(next);
    }
    return normalizeStatementText(collected.join(" "));
  }
  return null;
}

/** Hash identifying the approved property list (what the human approved at the plan gate). */
export function approvedPropertiesHash(
  properties: readonly Pick<FormalProperty, "id" | "statement" | "theorem" | "signature">[],
): string {
  const canonical = [...properties]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => ({
      id: p.id,
      statement: normalizeStatementText(p.statement),
      theorem: p.theorem,
      signature: p.signature ? normalizeStatementText(p.signature) : "",
    }));
  return sha256(JSON.stringify(canonical));
}

export function statementHash(typeText: string): string {
  return sha256(normalizeStatementText(typeText));
}

// ---------------------------------------------------------------------------
// The proof gate
// ---------------------------------------------------------------------------

interface ReportModule {
  name?: string;
  file?: string;
}

interface ParsedReport {
  verdict?: string;
  exitStatus?: number;
  axioms: string[];
  axiomsNotAccepted: string[];
  holes: number;
  /** module name -> declared names */
  declared: Record<string, string[]>;
  /** module name -> file */
  moduleFiles: Record<string, string>;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string" ? (v as { name: string }).name : null))
    .filter((v): v is string => Boolean(v));
}

/** Parse `antt report DIR --declared` JSON defensively. */
export function parseReport(stdout: string): ParsedReport | null {
  const start = stdout.indexOf("{");
  if (start === -1) return null;
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  } catch {
    return null;
  }
  let holes = 0;
  const libraries = Array.isArray(doc.libraries) ? (doc.libraries as Record<string, unknown>[]) : [];
  for (const lib of libraries) {
    const sums = lib?.sums as Record<string, unknown> | null | undefined;
    if (sums && typeof sums.modules_with_holes === "number") holes += sums.modules_with_holes;
  }
  const declared: Record<string, string[]> = {};
  if (doc.declared && typeof doc.declared === "object") {
    for (const [mod, names] of Object.entries(doc.declared as Record<string, unknown>)) {
      declared[mod] = asStringArray(names);
    }
  }
  const moduleFiles: Record<string, string> = {};
  const modules = Array.isArray(doc.modules) ? (doc.modules as ReportModule[]) : [];
  for (const m of modules) {
    if (m && typeof m.name === "string" && typeof m.file === "string") moduleFiles[m.name] = m.file;
    const mm = m as Record<string, unknown>;
    const h = mm.holes as Record<string, unknown> | undefined;
    if (h && typeof h.declarations === "number" && libraries.length === 0) holes += h.declarations;
  }
  return {
    ...(typeof doc.verdict === "string" ? { verdict: doc.verdict } : {}),
    ...(typeof doc.exit_status === "number" ? { exitStatus: doc.exit_status } : {}),
    axioms: asStringArray(doc.axioms),
    axiomsNotAccepted: asStringArray(doc.axioms_not_accepted),
    holes,
    declared,
    moduleFiles,
  };
}

/**
 * Find where a theorem is declared: returns the fully qualified name and its module.
 */
export function locateTheorem(
  declared: Record<string, string[]>,
  libraryName: string,
  theorem: string,
): { qualifiedName: string; module: string } | null {
  const modules = Object.keys(declared).filter((m) => m === libraryName || m.startsWith(`${libraryName}.`));
  modules.sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const mod of modules) {
    if (declared[mod]!.includes(theorem)) return { qualifiedName: `${mod}.${theorem}`, module: mod };
  }
  return null;
}

export interface PropertyCheck {
  propertyId: string;
  qualifiedName: string;
  status: FormalPropertyState["status"];
  file?: string;
  typeText?: string;
  hash?: string;
  error?: string;
}

/** sha256 over the relative path and content of every file under `<root>/src`, in sorted order. */
export async function modelSourceHash(root: string): Promise<string> {
  const srcDir = path.join(root, "src");
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  await walk(srcDir);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(srcDir, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export interface FormalVerification {
  ok: boolean;
  /** Hash of the model sources this check saw (see `modelSourceHash`). */
  modelHash?: string;
  outcome: AnttOutcome;
  verdict?: string;
  durationMs: number;
  holes: number;
  axioms: string[];
  issues: string[];
  properties: PropertyCheck[];
}

function moduleFileFor(root: string, libraryName: string, module: string, reportFiles: Record<string, string>): string {
  const reported = reportFiles[module];
  if (reported) return path.isAbsolute(reported) ? reported : path.resolve(root, reported);
  const rel = module === libraryName ? "Lib" : module.slice(libraryName.length + 1).replace(/\./g, "/");
  return path.join(root, "src", `${rel}.antt`);
}

/**
 * Source file of the module that declares a qualified name (`model.Pipeline.case-1` →
 * `src/Pipeline.antt`). `nf`/`type` on that file print the module's own field names;
 * through another file they print `‹private …›` names.
 */
export function moduleFileForQualifiedName(root: string, libraryName: string, qualifiedName: string): string {
  const lastDot = qualifiedName.lastIndexOf(".");
  const module = lastDot > 0 ? qualifiedName.slice(0, lastDot) : libraryName;
  if (module !== libraryName && !module.startsWith(`${libraryName}.`)) {
    return path.join(root, "src", "Lib.antt");
  }
  return moduleFileFor(root, libraryName, module, {});
}

/** Keep the end of a long print: the asked-for item comes after everything it mentions. */
function tailOf(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…\n${trimmed.slice(trimmed.length - max)}`;
}

/**
 * The server-side proof gate. Never trusts the agent: restores the project file, runs
 * `antt report <root>/src --declared` (no holes), checks axioms,
 * locates every approved theorem, verifies approved
 * signatures and locked statement hashes.
 */
export async function verifyFormalProject(input: {
  cfg: AnttConfig;
  root: string;
  libraryName: string;
  properties: readonly FormalPropertyState[];
  /** When set, any change to the model sources since this hash was taken marks the proofs tampered. */
  lockedModelHash?: string | undefined;
  signal?: AbortSignal;
}): Promise<FormalVerification> {
  const { cfg, root, libraryName, properties, signal } = input;
  const started = Date.now();
  const issues: string[] = [];
  const integrity = await ensureFormalProject(root, libraryName, cfg);
  issues.push(...integrity.issues);
  const modelHash = await modelSourceHash(root);
  const modelChanged = Boolean(input.lockedModelHash && input.lockedModelHash !== modelHash);
  if (modelChanged) {
    issues.push(
      "The model sources changed after the proofs were accepted (a definition, proof or statement under src/ was edited). Only the prover may change the model, and only through a new proof attempt.",
    );
  }
  await mkdir(cfg.cacheDir, { recursive: true });
  const env = anttEnv(cfg.cacheDir);
  const srcDir = path.join(root, "src");

  const reportArgs = ["report", srcDir, "--declared"];
  const report = await runProcess(cfg.binary, reportArgs, {
    cwd: root,
    env,
    timeoutMs: cfg.timeoutMs,
    ...(signal ? { signal } : {}),
  });

  if (report.outcome === "unavailable" || report.outcome === "timeout") {
    return {
      ok: false,
      outcome: report.outcome,
      modelHash,
      durationMs: Date.now() - started,
      holes: 0,
      axioms: [],
      issues: [...issues, tail(report.stderr || `antt ${report.outcome}`)],
      properties: properties.map((p) => ({ propertyId: p.id, qualifiedName: p.qualifiedName, status: "failed", error: report.outcome })),
    };
  }

  const parsed = parseReport(report.stdout);
  let outcome = report.outcome;
  if (!parsed) {
    issues.push(`antt report gave no JSON (exit ${report.exitCode}). ${tail(report.stderr)}`);
  } else {
    if (parsed.axiomsNotAccepted.length > 0) {
      issues.push(`Axioms not accepted: ${parsed.axiomsNotAccepted.join(", ")}. Remove them; only these axioms are allowed: ${cfg.allowedAxioms.join(", ") || "(none)"}.`);
    }
    const unexpected = parsed.axioms.filter((a) => !cfg.allowedAxioms.includes(a));
    if (unexpected.length > 0 && parsed.axiomsNotAccepted.length === 0) {
      issues.push(`Proof rests on axioms outside the approved list: ${unexpected.join(", ")}.`);
    }
    if (parsed.holes > 0) issues.push(`${parsed.holes} module(s) still have holes.`);
  }

  if (report.outcome !== "accepted") {
    // Human-readable errors for the prover (same cache, so this is quick).
    const check = await runProcess(cfg.binary, ["check", srcDir], {
      cwd: root,
      env,
      timeoutMs: cfg.timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const text = [check.stdout, check.stderr].filter((t) => t.trim()).join("\n");
    issues.push(`antt check refused the model (verdict ${parsed?.verdict ?? report.outcome}):\n${tail(text || report.stderr)}`);
    if (check.outcome === "limit" || report.outcome === "limit") outcome = "limit";
  }

  const globalOk =
    report.outcome === "accepted" &&
    parsed !== null &&
    parsed.axiomsNotAccepted.length === 0 &&
    parsed.axioms.every((a) => cfg.allowedAxioms.includes(a)) &&
    parsed.holes === 0;

  const sources = new Map<string, string>();
  const readSource = async (file: string): Promise<string> => {
    if (!sources.has(file)) {
      sources.set(file, await readFile(file, "utf8").catch(() => ""));
    }
    return sources.get(file)!;
  };

  const results: PropertyCheck[] = [];
  for (const prop of properties) {
    const located = parsed ? locateTheorem(parsed.declared, libraryName, prop.theorem) : null;
    if (!located) {
      results.push({
        propertyId: prop.id,
        qualifiedName: prop.qualifiedName,
        status: "missing",
        error: `Theorem \`${prop.theorem}\` (${prop.id}) is not declared in the model library \`${libraryName}\`.`,
      });
      issues.push(`Missing theorem \`${prop.theorem}\` for ${prop.id}: ${prop.statement}`);
      continue;
    }
    const file = moduleFileFor(root, libraryName, located.module, parsed?.moduleFiles ?? {});
    const source = await readSource(file);
    const sourceSignature = extractSignatureText(source, prop.theorem);
    const typeRes = await runProcess(cfg.binary, ["type", file, located.qualifiedName], {
      cwd: root,
      env,
      timeoutMs: cfg.timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const typeText = typeRes.outcome === "accepted" ? typeRes.stdout.trim() : "";
    const hash = typeText ? statementHash(typeText) : undefined;
    // The approved signature must match the checker's canonical type (`antt type`).
    // When it cannot be printed, the source signature is the fallback form.
    const signatureForms = [typeText, sourceSignature ?? ""]
      .map((t) => normalizeStatementText(t))
      .filter((t) => t.length > 0);
    const approvedSignature = prop.signature ? normalizeStatementText(prop.signature) : "";
    if (approvedSignature && signatureForms.length > 0 && !signatureForms.includes(approvedSignature)) {
      results.push({
        propertyId: prop.id,
        qualifiedName: located.qualifiedName,
        status: "tampered",
        file,
        error: `Signature of \`${prop.theorem}\` differs from the approved one.`,
      });
      issues.push(
        `${prop.id}: the signature of \`${prop.theorem}\` must be exactly the approved one:\n  ${prop.signature}\nFound:\n  ${signatureForms.join("\n  ")}`,
      );
      continue;
    }
    if (prop.lockedHash && hash && hash !== prop.lockedHash) {
      results.push({
        propertyId: prop.id,
        qualifiedName: located.qualifiedName,
        status: "tampered",
        file,
        typeText,
        hash,
        error: "Statement changed after it was locked.",
      });
      issues.push(`${prop.id}: the statement of \`${located.qualifiedName}\` changed after it was proved and locked. Restore it.`);
      continue;
    }
    const proved = globalOk && !modelChanged;
    results.push({
      propertyId: prop.id,
      qualifiedName: located.qualifiedName,
      status: modelChanged ? "tampered" : proved ? "proved" : "failed",
      file,
      ...(typeText ? { typeText } : {}),
      ...(hash ? { hash } : {}),
      ...(proved
        ? {}
        : { error: modelChanged ? "Model sources changed after the proof was accepted." : "The model does not check yet." }),
    });
  }

  const allProved = results.length > 0 && results.every((r) => r.status === "proved");
  const ok = report.outcome === "accepted" && issues.length === 0 && (properties.length === 0 || allProved);
  return {
    ok,
    modelHash,
    outcome: ok ? "accepted" : outcome === "accepted" ? "refused" : outcome,
    ...(parsed?.verdict ? { verdict: parsed.verdict } : {}),
    durationMs: Date.now() - started,
    holes: parsed?.holes ?? 0,
    axioms: parsed?.axioms ?? [],
    issues,
    properties: results,
  };
}

export interface KernelRecheckResult {
  ok: boolean;
  verification: FormalVerification;
  perProperty: Record<
    string,
    { kernel: FormalPropertyState["kernelRecheck"]; standalonePrint?: string; kernelOutput?: string; error?: string }
  >;
}

/**
 * Final-gate recheck: an empty cache folder of its own, the whole check again, then
 * `antt-core --show NAME` (the proved kernel) and `antt print --standalone` per theorem.
 */
export async function finalKernelRecheck(input: {
  cfg: AnttConfig;
  root: string;
  libraryName: string;
  properties: readonly FormalPropertyState[];
  useCoreKernel: boolean;
  lockedModelHash?: string | undefined;
  signal?: AbortSignal;
}): Promise<KernelRecheckResult> {
  const freshCache = await mkdtemp(path.join(os.tmpdir(), "ade-antt-final-"));
  try {
    const cfg = { ...input.cfg, cacheDir: freshCache };
    const verification = await verifyFormalProject({
      cfg,
      root: input.root,
      libraryName: input.libraryName,
      properties: input.properties,
      lockedModelHash: input.lockedModelHash,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const perProperty: KernelRecheckResult["perProperty"] = {};
    // `antt report` of src fills the empty folder; make sure whole module files exist for antt-core.
    await runProcess(cfg.binary, ["check", path.join(input.root, "src")], {
      cwd: input.root,
      env: anttEnv(freshCache),
      timeoutMs: cfg.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    for (const check of verification.properties) {
      if (check.status !== "proved" || !check.file) {
        perProperty[check.propertyId] = { kernel: "not_run", ...(check.error ? { error: check.error } : {}) };
        continue;
      }
      const print = await runProcess(cfg.binary, ["print", "--standalone", check.file, check.qualifiedName], {
        cwd: input.root,
        env: anttEnv(freshCache),
        timeoutMs: cfg.timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const standalonePrint = print.outcome === "accepted" ? tailOf(print.stdout, 6000) : undefined;
      if (!input.useCoreKernel) {
        perProperty[check.propertyId] = { kernel: "not_run", ...(standalonePrint ? { standalonePrint } : {}) };
        continue;
      }
      const coreArgs = ["--show", check.qualifiedName];
      if (cfg.nativeExtensions.length > 0) coreArgs.push("--allow-native-ext", cfg.nativeExtensions.join(","));
      if (cfg.allowedAxioms.length > 0) coreArgs.push("--allow-axioms", cfg.allowedAxioms.join(","));
      coreArgs.push(freshCache);
      const core = await runProcess(cfg.coreBinary, coreArgs, {
        cwd: input.root,
        env: anttEnv(freshCache),
        timeoutMs: cfg.timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      perProperty[check.propertyId] = {
        kernel: core.outcome === "accepted" ? "passed" : core.outcome === "unavailable" ? "unavailable" : "failed",
        ...(standalonePrint ? { standalonePrint } : {}),
        ...(core.stdout.trim() ? { kernelOutput: tailOf(core.stdout, 3000) } : {}),
        ...(core.outcome === "accepted" ? {} : { error: tail(`${core.stdout}\n${core.stderr}`, 2000) }),
      };
    }
    const ok =
      verification.ok &&
      Object.values(perProperty).every((p) => p.kernel === "passed" || (!input.useCoreKernel && p.kernel === "not_run"));
    return { ok, verification, perProperty };
  } finally {
    await rm(freshCache, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Properties from the debate
// ---------------------------------------------------------------------------

/** Normalize `formalProperties` from a proposal JSON object. */
export function normalizeFormalProperties(raw: unknown): FormalProperty[] {
  if (!Array.isArray(raw)) return [];
  const out: FormalProperty[] = [];
  const seenIds = new Set<string>();
  const seenTheorems = new Set<string>();
  for (const entry of raw) {
    if (out.length >= 16) break;
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const statement = typeof obj.statement === "string" ? obj.statement.trim() : "";
    if (!statement) continue;
    let id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "-") : `FP-${out.length + 1}`;
    if (seenIds.has(id)) id = `FP-${out.length + 1}`;
    let theorem = normalizeTheoremName(typeof obj.theorem === "string" ? obj.theorem : "", `property-${out.length + 1}`);
    if (seenTheorems.has(theorem)) theorem = `${theorem}-${out.length + 1}`;
    seenIds.add(id);
    seenTheorems.add(theorem);
    const signature = typeof obj.signature === "string" && obj.signature.trim() ? normalizeStatementText(obj.signature) : undefined;
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : []);
    out.push({
      id,
      statement,
      theorem,
      ...(signature ? { signature } : {}),
      requirementIds: strings(obj.requirementIds).map((r) => r.toUpperCase()),
      codeRefs: strings(obj.codeRefs),
    });
  }
  return out;
}

export function initialPropertyStates(properties: readonly FormalProperty[], libraryName: string): FormalPropertyState[] {
  return properties.map((p) => ({
    ...p,
    qualifiedName: `${libraryName}.${p.theorem}`,
    status: "pending",
    kernelRecheck: "not_run",
    conformance: "none",
    conformanceEvidence: [],
  }));
}

/** Apply a verification to the stored properties; locks statements the first time they pass. */
export function applyVerification(state: FormalState, result: FormalVerification, now = new Date().toISOString()): FormalState {
  const byId = new Map(result.properties.map((p) => [p.propertyId, p]));
  return {
    ...state,
    properties: state.properties.map((prop) => {
      const check = byId.get(prop.id);
      if (!check) return prop;
      const next: FormalPropertyState = {
        ...prop,
        qualifiedName: check.qualifiedName,
        status: check.status,
      };
      if (check.error) next.lastError = check.error;
      else delete next.lastError;
      if (check.status === "proved" && check.hash && !prop.lockedHash) {
        next.lockedHash = check.hash;
        next.lockedAt = now;
        if (check.typeText) next.lockedType = check.typeText.slice(0, 4000);
      }
      return next;
    }),
  };
}

export type AnttToolCommand = "check" | "info" | "type" | "nf" | "print" | "fmt";

/** Run a read-only/diagnostic antt command for an agent, confined to the formal root. */
export async function runAnttForAgent(input: {
  cfg: AnttConfig;
  root: string;
  command: AnttToolCommand;
  file?: string;
  target?: string;
  signal?: AbortSignal;
}): Promise<{ text: string; outcome: AnttOutcome; exitCode: number | null }> {
  const { cfg, root, command } = input;
  const resolveInRoot = (p: string) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p));
  const needsFile = command === "type" || command === "nf" || command === "print";
  const fileArg = input.file?.trim()
    ? input.file.trim()
    : needsFile && input.target?.trim()
      ? moduleFileForQualifiedName(root, FORMAL_LIBRARY_NAME, input.target.trim())
      : "src";
  const location = command === "info" ? fileArg : fileArg.replace(/:\d+(?::\d+)?$/, "");
  const resolved = resolveInRoot(location);
  if (!isWithinRoot(resolved, root)) {
    return { text: `Refused: ${fileArg} is outside the formal model folder ${root}.`, outcome: "usage", exitCode: 2 };
  }
  const suffix = command === "info" ? fileArg.slice(location.length) : "";
  const args: string[] = [command];
  if (command === "check") args.push("--allow-holes");
  if (command === "print") args.push("--standalone");
  args.push(`${resolved}${suffix}`);
  if ((command === "type" || command === "nf" || command === "print") && input.target?.trim()) {
    args.push(input.target.trim());
  }
  await mkdir(cfg.cacheDir, { recursive: true });
  const res = await runProcess(cfg.binary, args, {
    cwd: root,
    env: anttEnv(cfg.cacheDir),
    timeoutMs: cfg.timeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const body = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n").slice(0, 40_000);
  return {
    text: `$ antt ${args.join(" ")}\n(exit ${res.exitCode ?? res.outcome})\n${body}`,
    outcome: res.outcome,
    exitCode: res.exitCode,
  };
}
