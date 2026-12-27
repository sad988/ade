/**
 * The AnTT model of ADE's scheduler, result gate, circuit breaker and commit types (`proofs/`).
 *
 * Runs whenever AnTT is available, so a change to `server/scheduler.ts` that the model does not
 * describe fails `npm test`:
 *   - ANTT_BIN + ANTT_LIB (+ ANTT_CORE_BIN, default: antt-core beside ANTT_BIN), or else
 *   - the AnTT paths of ADE's own settings (anttBinaryPath, anttLibPath, anttCoreBinaryPath in
 *     $PASEO_HOME/plugin-settings/ade/ade-config.json, PASEO_HOME defaulting to ~/.paseo).
 * Skipped when neither gives an existing checker and library. ADE_SKIP_PROOFS=1 skips it too.
 *
 *  1. `antt check src` of the model into an empty cache: every declaration admitted, no hole, and
 *     no axiom (the project file allows none).
 *  2. `antt-core`, the proved kernel, re-checks the headline theorems: each rests on no axiom.
 *  3. Differential test: random operation traces on the real RunScheduler and on the model
 *     (`antt nf`) give the same active set and the same waiting order after every step.
 * The acceptance tests at the end of this file (FP-1, FP-2, BUG-1) need no AnTT.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bentRules, isRunGreen } from "../server/debate-engine";
import { resolveUserPath } from "../server/docs-reader";
import { expectedProjectFile } from "../server/formal";
import { RunScheduler } from "../server/scheduler";
import type { AdeRun } from "../shared/contracts";
import type { FlowPhase } from "../shared/flows";
import { storedFlows } from "./support/fake-job";

const PROOFS_SRC = path.join(__dirname, "..", "proofs", "src");
const LIBRARY = "adeself";

/** Theorems re-checked by the proved kernel (module.name). Renaming one in proofs/ must update this list. */
const HEADLINE_THEOREMS = [
  "Scheduler.S1a-no-start-past-limit",
  "Scheduler.S1b-slot-invariant",
  "Scheduler.S1c-slot-bound-trace",
  "Scheduler.S2-paused-starts-only-resume-or-bypass",
  "Scheduler.S3-started-has-max-score",
  "Scheduler.S4-gate-holds-no-slot",
  "Scheduler.S4c-gate-holds-no-slot-reachable",
  "Scheduler.S5-work-conserving",
  "Scheduler.I1-acquire-waiting-is-noop",
  "Scheduler.I2-one-waiter-per-run",
  "Scheduler.L1-starts-bounded",
  "Scheduler.L2-aged-bound",
  "Scheduler.L3-liveness",
  "Scheduler.L4-old-starvation-ends",
  "Scheduler.B2-breaker-before-release",
  "Breaker.B1-breaker-trips",
  "Gate.G1-green-never-asks",
  "Gate.G2-open-question-waits",
  "Gate.G17-bent-rules-ask",
  "Gate.G3-auto-approve-only-if-green",
  "Gate.G7-green-sound",
  "Gate.G8-auto-approved-means-tested",
  "Gate.G15-green-with-gates",
  "Gate.G16-failed-gate-needs-human-to-commit",
  "CommitType.C1-normalize-idempotent",
  "CommitType.C2-prefix-iff-normalizes",
  "CommitType.C3-prefix-stripped",
  "CommitType.C4-every-type-word-stripped",
];

interface AnttTools {
  bin: string;
  core: string;
  lib: string;
}

function findAntt(): AnttTools | null {
  if (process.env.ADE_SKIP_PROOFS === "1") return null;
  let bin = process.env.ANTT_BIN ?? "";
  let lib = process.env.ANTT_LIB ?? "";
  let core = process.env.ANTT_CORE_BIN ?? "";
  if (!bin || !lib) {
    // The checker ADE itself is configured to use for formal runs.
    const home = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
    try {
      const file = JSON.parse(readFileSync(path.join(home, "plugin-settings", "ade", "ade-config.json"), "utf8"));
      const v = (file.values ?? file) as Record<string, unknown>;
      bin ||= typeof v.anttBinaryPath === "string" ? v.anttBinaryPath : "";
      lib ||= typeof v.anttLibPath === "string" ? v.anttLibPath : "";
      core ||= typeof v.anttCoreBinaryPath === "string" ? v.anttCoreBinaryPath : "";
    } catch {
      return null;
    }
  }
  if (!bin || !lib) return null;
  bin = resolveUserPath(bin);
  lib = resolveUserPath(lib);
  core = core ? resolveUserPath(core) : path.join(path.dirname(bin), "antt-core");
  if (!existsSync(bin) || !existsSync(lib)) return null;
  return { bin, core, lib };
}

const antt = findAntt();

/** A throwaway AnTT project holding a copy of proofs/src (plus optional extra modules). */
function makeProject(root: string, tools: AnttTools, extraModules: Record<string, string> = {}): string {
  const dir = path.join(root, "project");
  mkdirSync(dir, { recursive: true });
  cpSync(PROOFS_SRC, path.join(dir, "src"), { recursive: true });
  const project = expectedProjectFile({ libPath: tools.lib, nativeExtensions: ["nat"], allowedAxioms: [] }, LIBRARY);
  writeFileSync(path.join(dir, "antt-project.json"), `${JSON.stringify(project, null, 2)}\n`);
  for (const [name, text] of Object.entries(extraModules)) {
    writeFileSync(path.join(dir, "src", `${name}.antt`), text);
    writeFileSync(path.join(dir, "src", "Lib.antt"), `${readFileSync(path.join(dir, "src", "Lib.antt"), "utf8").trimEnd()}\npub mod ${name}\n`);
  }
  return dir;
}

function run(cmd: string, args: string[], cwd: string, cacheDir: string): { status: number | null; out: string } {
  const r = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ANTT_CACHE_DIR: cacheDir },
    encoding: "utf8",
    maxBuffer: 1 << 28,
    timeout: 600_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe.skipIf(!antt)("AnTT model of the scheduler, gates and commit types (proofs/)", () => {
  let tmp = "";
  let project = "";
  let cache = "";

  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "ade-proofs-"));
    project = makeProject(path.join(tmp, "main"), antt!);
    cache = path.join(tmp, "cache");
    mkdirSync(cache);
  });

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("checks every declaration of the model, with no hole and no axiom", () => {
    const r = run(antt!.bin, ["check", "src"], project, cache);
    expect(r.out).toMatch(new RegExp(`library \`${LIBRARY}\`: \\d+ module\\(s\\), \\d+ declaration\\(s\\) admitted, 0 not`));
    expect(r.status, r.out.slice(-4000)).toBe(0);
  }, 600_000);

  it("re-checks the headline theorems with the proved kernel (antt-core): no axioms", () => {
    expect(existsSync(antt!.core), `antt-core not found at ${antt!.core}`).toBe(true);
    const shows = HEADLINE_THEOREMS.flatMap((name) => ["--show", `${LIBRARY}.${name}`]);
    const r = run(antt!.core, ["--allow-native-ext", "nat", ...shows, cache], project, cache);
    expect(r.status, r.out.slice(-4000)).toBe(0);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("passed");
    const verdicts = r.out.split("\n").filter((l) => l.startsWith("-- it rests on"));
    expect(verdicts).toHaveLength(HEADLINE_THEOREMS.length);
    expect(verdicts.every((l) => l.endsWith("axioms: none"))).toBe(true);
  }, 600_000);

  it("agrees with the real RunScheduler on random operation traces", () => {
    const traces = Array.from({ length: Number(process.env.ADE_PROOFS_TRACES ?? 400) }, (_, i) => genTrace(rng(20261222 + i), 30));
    const diff = makeProject(path.join(tmp, "diff"), antt!, { Diff: diffModule(traces) });
    const diffCache = path.join(tmp, "diff-cache");
    mkdirSync(diffCache);
    const checked = run(antt!.bin, ["check", "src/Diff.antt"], diff, diffCache);
    expect(checked.status, checked.out.slice(-4000)).toBe(0);
    const nf = run(antt!.bin, ["nf", "src/Diff.antt", "allCases"], diff, diffCache);
    expect(nf.status, nf.out.slice(-4000)).toBe(0);
    const model = parseNf(nf.out) as V[];
    expect(model).toHaveLength(traces.length);
    let starts = 0;
    traces.forEach((trace, i) => {
      const actual = runScheduler(trace);
      const expected = (model[i] as V[]).map((step) => {
        const [active, waiting] = (step as { pair: [V, V] }).pair;
        return [(active as number[]).slice().sort((a, b) => a - b), (waiting as number[]).slice()];
      });
      expect({ trace: i, steps: actual }).toEqual({ trace: i, steps: expected });
      starts += actual.filter(([a], j) => j > 0 && a.some((x) => !actual[j - 1]![0].includes(x))).length;
    });
    expect(starts).toBeGreaterThan(traces.length); // the traces do exercise starts
  }, 600_000);
});

// ---------------------------------------------------------------------------
// Differential test helpers. Operations mirror the model's (proofs/src/Scheduler.antt `Op`).
// ---------------------------------------------------------------------------

type Op =
  | { t: "limit"; n: number }
  | { t: "paused"; b: boolean }
  | { t: "reprio"; r: number; p: number }
  | { t: "acquire"; r: number; k: boolean; p: number; q: number; b: boolean }
  | { t: "abort"; n: number }
  | { t: "release"; r: number }
  | { t: "forget"; r: number };

interface Trace {
  limit: number;
  paused: boolean;
  ops: Op[];
}

/** xorshift32: the same traces on every run. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

function genTrace(r: () => number, len: number): Trace {
  const int = (n: number) => Math.floor(r() * n);
  const ops: Op[] = [];
  for (let i = 0; i < len; i++) {
    const c = r();
    if (c < 0.42) ops.push({ t: "acquire", r: 1 + int(8), k: r() < 0.3, p: int(10), q: int(4), b: r() < 0.2 });
    else if (c < 0.66) ops.push({ t: "release", r: 1 + int(8) });
    else if (c < 0.72) ops.push({ t: "forget", r: 1 + int(8) });
    else if (c < 0.79) ops.push({ t: "abort", n: int(10) });
    else if (c < 0.85) ops.push({ t: "paused", b: r() < 0.35 });
    else if (c < 0.91) ops.push({ t: "limit", n: int(3) });
    else ops.push({ t: "reprio", r: 1 + int(8), p: int(10) });
  }
  return { limit: 1 + int(2), paused: r() < 0.2, ops };
}

const iso = (q: number) => new Date(Date.UTC(2026, 0, 1) + q * 1000).toISOString();

/** Active ids (sorted) and waiting ids (in snapshot order) after every operation. */
function runScheduler(trace: Trace): Array<[number[], number[]]> {
  const s = new RunScheduler({ limit: trace.limit, paused: trace.paused });
  const ctrls: AbortController[] = [];
  const out: Array<[number[], number[]]> = [];
  for (const op of trace.ops) {
    switch (op.t) {
      case "limit":
        s.setLimit(op.n);
        break;
      case "paused":
        s.setPaused(op.b);
        break;
      case "reprio":
        s.reprioritize(String(op.r), op.p);
        break;
      case "acquire": {
        const c = new AbortController();
        // The model numbers abort controllers only for calls that create a waiter.
        const willWait = !s.isActive(String(op.r)) && !s.isWaiting(String(op.r));
        s.acquire(
          String(op.r),
          { kind: op.k ? "resume" : "fresh", priority: op.p, queuedAt: iso(op.q), ...(op.b ? { bypassPause: true } : {}) },
          c.signal,
        ).catch(() => {});
        if (willWait) ctrls.push(c);
        break;
      }
      case "abort":
        ctrls[op.n]?.abort();
        break;
      case "release":
        s.release(String(op.r));
        break;
      case "forget":
        s.forget(String(op.r));
        break;
    }
    const snap = s.snapshot();
    out.push([snap.activeRunIds.map(Number).sort((a, b) => a - b), snap.waitingRunIds.map(Number)]);
  }
  return out;
}

const B = (b: boolean) => (b ? "true" : "false");
function opAntt(op: Op): string {
  switch (op.t) {
    case "limit":
      return `opSetLimit ${op.n}`;
    case "paused":
      return `opSetPaused ${B(op.b)}`;
    case "reprio":
      return `opReprio ${op.r} ${op.p}`;
    case "acquire":
      return `opAcquire ${op.r} ${B(op.k)} ${op.p} ${op.q} ${B(op.b)}`;
    case "abort":
      return `opAbort ${op.n}`;
    case "release":
      return `opRelease ${op.r}`;
    case "forget":
      return `opForget ${op.r}`;
  }
}

function diffModule(traces: Trace[]): string {
  return [
    "from Prim.Native.Nat use ℕ",
    "from std.Bool use false, true",
    "from std.List use List, [], ◌∷◌",
    `from ${LIBRARY}.Scheduler use traceOrd, init, opAcquire, opRelease, opSetLimit, opSetPaused, opReprio, opAbort, opForget`,
    "",
    "pub allCases : List (List (List ℕ × List ℕ))",
    "allCases =",
    ...traces.map((tr, i) => `  ${i === 0 ? "" : "∷ "}traceOrd (init ${tr.limit} ${B(tr.paused)}) (${tr.ops.map(opAntt).join(" ∷ ")} ∷ [])`),
    "  ∷ []",
    "",
  ].join("\n");
}

/** Parser for the `antt nf` output of `allCases`: numbers, [], ∷, pairs and parentheses. */
type V = number | V[] | { pair: [V, V] };
function parseNf(text: string): V {
  const toks = text.match(/\[\]|∷|\(|\)|,|\d+/g) ?? [];
  let i = 0;
  const atom = (): V => {
    const t = toks[i++];
    if (t === "[]") return [];
    if (t === "(") {
      const a = term();
      if (toks[i] === ",") {
        i++;
        const b = term();
        i++;
        return { pair: [a, b] };
      }
      i++;
      return a;
    }
    return Number(t);
  };
  const term = (): V => {
    const a = atom();
    if (toks[i] === "∷") {
      i++;
      return [a, ...(term() as V[])];
    }
    return a;
  };
  return term();
}

// ---------------------------------------------------------------------------
// Acceptance without the person (Gate.antt `finalStep`: FP-1, FP-2, BUG-1). The condition is the
// one in debate-engine.ts's final step, built from the real isRunGreen and bentRules.
// ---------------------------------------------------------------------------

/** The lifecycle accepts a result by itself only when nothing is open, it is green, unconflicted and bent no rules. */
function acceptedWithoutPerson(run: AdeRun, resumeGate: boolean, conflicts: number): boolean {
  return !resumeGate && !run.decidedGate && isRunGreen(run) && conflicts === 0 && !bentRules(run);
}

const FLOW_TASK = { id: "t", title: "t", description: "", targetCwd: "/w/a", acceptanceCriteria: [], dependsOn: [] };
const OPEN_PHASES: FlowPhase[] = ["drafting", "coding", "queued", "testing", "asking"];
const FINAL_STATUSES = ["passed", "passed", "passed", "running", "fixing", "failed"] as const;

/** A run with random flows, final tests, proofs, decided or resumed questions, and file conflicts. */
function acceptanceCase(r: () => number): { run: AdeRun; resumeGate: boolean; conflicts: number } {
  const int = (n: number) => Math.floor(r() * n);
  const tasks = Array.from({ length: 1 + int(3) }, (_, i) => ({ ...FLOW_TASK, id: `t${i}`, title: `t${i}` }));
  const finalStatus = r() < 0.1 ? undefined : FINAL_STATUSES[int(FINAL_STATUSES.length)];
  const board = storedFlows(tasks, "passed", finalStatus ? ({ final: { status: finalStatus, round: 1, steps: [] } } as never) : {});
  for (const flow of board.flows!.flows) {
    flow.phase = r() < 0.75 ? "passed" : OPEN_PHASES[int(OPEN_PHASES.length)]!;
    if (r() < 0.15) flow.weakenedTests = ["tests/old.test.ts"];
    if (r() < 0.15) flow.strayFiles = ["src/other.ts"];
  }
  const run = {
    ...board,
    ...(r() < 0.2 ? { formal: { properties: [{ status: "pending" }] } } : {}),
    ...(r() < 0.15 ? { decidedGate: { kind: "final", decision: "approve" } } : {}),
  } as AdeRun;
  return { run, resumeGate: r() < 0.15, conflicts: r() < 0.2 ? 1 + int(2) : 0 };
}

describe("acceptance without the person matches the model (FP-1, FP-2, BUG-1)", () => {
  const cases = () => Array.from({ length: 2000 }, (_, i) => acceptanceCase(rng(20261227 + i)));

  it("FP-1: a run whose flows bent the rules always asks the person, green or not, conflicted or not, open or not", () => {
    const bent = cases().filter(({ run }) => bentRules(run));
    expect([
      bent.some(({ run }) => isRunGreen(run)),
      bent.some(({ run }) => !isRunGreen(run)),
      bent.some(({ conflicts }) => conflicts > 0),
      bent.some(({ resumeGate, run }) => resumeGate || run.decidedGate != null),
    ]).toEqual([true, true, true, true]);
    for (const { run, resumeGate, conflicts } of bent) {
      expect(acceptedWithoutPerson(run, resumeGate, conflicts)).toBe(false);
    }
  });

  it("FP-2: a result accepted without the person is green, has no open question or decision, no conflict and bent no rules", () => {
    const accepted = cases().filter(({ run, resumeGate, conflicts }) => acceptedWithoutPerson(run, resumeGate, conflicts));
    expect(accepted.length).toBeGreaterThan(0);
    for (const { run, resumeGate, conflicts } of accepted) {
      expect(isRunGreen(run)).toBe(true);
      expect(resumeGate).toBe(false);
      expect(run.decidedGate ?? null).toBeNull();
      expect(conflicts).toBe(0);
      expect(bentRules(run)).toBe(false);
    }
  });

  it("does not accept a green run whose flow weakened a test, without the person (BUG-1)", () => {
    const board = storedFlows([FLOW_TASK], "passed", { final: { status: "passed", round: 1, steps: [] } } as never);
    board.flows!.flows[0]!.weakenedTests = ["tests/old.test.ts"];
    const run = board as AdeRun;
    expect(isRunGreen(run)).toBe(true);
    expect(acceptedWithoutPerson(run, false, 0)).toBe(false);
  });
});
