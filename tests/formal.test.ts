import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyVerification,
  approvedPropertiesHash,
  extractSignatureText,
  FORMAL_LIBRARY_NAME,
  initialPropertyStates,
  locateTheorem,
  moduleFileForQualifiedName,
  normalizeFormalProperties,
  parseReport,
} from "../server/formal";
import { parseContract } from "../server/flows/replies";
import { formalModelOf, formalWriteViolation, registerAdeHooks } from "../server/hooks";
import type { AdeRun } from "../shared/contracts";
import { FlowBoardSchema, type FlowState } from "../shared/flows";
import { type FormalState, formatTraceabilityTable, normalizeTheoremName } from "../shared/formal";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../shared/settings";
import { block, contractReply } from "./support/fake-job";
import { type JobEngine, jobEngine, type JobEngineOptions, type Turn } from "./support/job-engine";

const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-formal-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const FIXTURE = path.join(__dirname, "..", "server", "fixtures", "formal-pipeline");
const FP_INPUT = [
  {
    id: "FP-1",
    statement: "Executor is never more than one part ahead of the reviewer.",
    theorem: "lag-bound",
    signature: "(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2",
    requirementIds: ["REQ-1"],
    codeRefs: ["src/pool.mjs#run"],
  },
  {
    id: "FP-2",
    statement: "A review never runs ahead of the work it reviews.",
    theorem: "review-after-work",
    requirementIds: ["REQ-1"],
    codeRefs: [],
  },
];

describe("formal: settings and contracts", () => {
  it("migrates v4 settings to v5 with verification off by default", () => {
    expect(adeSettings.version).toBeGreaterThanOrEqual(5);
    const migrated = adeSettingsSchema.parse(adeSettings.migrate!({}, 4));
    expect(migrated.verificationMode).toBe("off");
    expect(migrated.allowedAxioms).toEqual([]);
    expect(migrated.allowedNativeExtensions).toEqual(["nat"]);
    expect(migrated.maxProofAttempts).toBe(3);
    expect(migrated.finalKernelRecheck).toBe(true);
  });

  it("normalizes theorem names and formal properties from a proposal", () => {
    expect(normalizeTheoremName("model.Pipeline.lag-bound", "x")).toBe("lag-bound");
    expect(normalizeTheoremName("  lag bound!! ", "x")).toBe("lag-bound");
    expect(normalizeTheoremName("123", "fallback")).toBe("fallback");
    const props = normalizeFormalProperties([
      { id: "fp-1", statement: "A", theorem: "same", requirementIds: ["req-1"] },
      { id: "FP-1", statement: "B", theorem: "same" },
      { statement: "" },
      "junk",
    ]);
    expect(props.map((p) => [p.id, p.theorem])).toEqual([
      ["FP-1", "same"],
      ["FP-2", "same-2"],
    ]);
    expect(props[0]?.requirementIds).toEqual(["REQ-1"]);
  });

  it("takes the properties of a contract only when AnTT is on, and wants a test for each", () => {
    const tests = [{ selector: "pool.test.ts", covers: ["R1", "fp-1", "FP-2"] }];
    const read = (extra: Record<string, unknown>, formal = true) =>
      parseContract(contractReply(["src/pool.ts"], extra), "/app", { formal, formalFiles: "formal/flows/L1/" });
    const on = read({ formalProperties: FP_INPUT, tests });
    expect(on.ok && on.value.properties.map((p) => p.id)).toEqual(["FP-1", "FP-2"]);
    // The model of the flow belongs to the flow like its code.
    expect(on.ok && on.value.contract.files).toEqual(["src/pool.ts", "formal/flows/L1/"]);
    const off = read({ formalProperties: FP_INPUT, tests }, false);
    expect(off.ok && [off.value.properties, off.value.contract.files]).toEqual([[], ["src/pool.ts"]]);
    expect(read({ formalProperties: FP_INPUT })).toMatchObject({ ok: false, problem: expect.stringContaining("No test covers FP-1, FP-2") });
    expect(read({ noProofReason: "" })).toMatchObject({ ok: false, problem: expect.stringContaining("noProofReason") });
  });

  it("extracts signatures from source and hashes approvals ignoring whitespace", async () => {
    const source = await readFile(path.join(FIXTURE, "src", "Pipeline.antt"), "utf8");
    expect(extractSignatureText(source, "lag-bound")).toBe(
      "(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2",
    );
    expect(extractSignatureText(source, "Inv")).toBe("State → Type 0");
    expect(extractSignatureText(source, "nope")).toBeNull();
    const a = approvedPropertiesHash(normalizeFormalProperties(FP_INPUT));
    const b = approvedPropertiesHash(
      normalizeFormalProperties(FP_INPUT.map((p) => ({ ...p, statement: `  ${p.statement.replace(/ /g, "   ")} ` })).reverse()),
    );
    expect(a).toBe(b);
    const c = approvedPropertiesHash(normalizeFormalProperties(FP_INPUT.map((p) => ({ ...p, statement: `${p.statement} (weaker)` }))));
    expect(c).not.toBe(a);
  });

  it("parses antt report JSON and locates theorems", () => {
    const report = parseReport(
      JSON.stringify({
        verdict: "accepted",
        exit_status: 0,
        declared: { model: [], "model.Pipeline": ["State", "lag-bound", "review-after-work"] },
        libraries: [{ name: "model", sums: { modules_with_holes: 0 } }],
        modules: [{ name: "model.Pipeline", file: "/x/src/Pipeline.antt" }],
      }),
    )!;
    expect(report.verdict).toBe("accepted");
    expect(report.holes).toBe(0);
    expect(locateTheorem(report.declared, "model", "lag-bound")).toEqual({
      qualifiedName: "model.Pipeline.lag-bound",
      module: "model.Pipeline",
    });
    expect(locateTheorem(report.declared, "model", "missing")).toBeNull();
    expect(parseReport("not json")).toBeNull();
    expect(moduleFileForQualifiedName("/f", "model", "model.Pipeline.case-1")).toBe("/f/src/Pipeline.antt");
    expect(moduleFileForQualifiedName("/f", "model", "model.top")).toBe("/f/src/Lib.antt");
  });

  it("locks a statement once", () => {
    const state: FormalState = {
      root: "/f",
      libraryName: "model",
      allowedAxioms: [],
      nativeExtensions: ["nat"],
      properties: initialPropertyStates(normalizeFormalProperties(FP_INPUT), "model"),
      proofAttempts: 0,
      checks: [],
    };
    const first = applyVerification(state, {
      ok: true,
      outcome: "accepted",
      durationMs: 1,
      holes: 0,
      axioms: [],
      issues: [],
      properties: [{ propertyId: "FP-1", qualifiedName: "model.Pipeline.lag-bound", status: "proved", hash: "h1", typeText: "T1" }],
    });
    expect(first.properties[0]?.lockedHash).toBe("h1");
    const second = applyVerification(first, {
      ok: true,
      outcome: "accepted",
      durationMs: 1,
      holes: 0,
      axioms: [],
      issues: [],
      properties: [{ propertyId: "FP-1", qualifiedName: "model.Pipeline.lag-bound", status: "proved", hash: "h2", typeText: "T2" }],
    });
    expect(second.properties[0]?.lockedHash).toBe("h1");
    expect(formatTraceabilityTable(second)).toContain("| REQ-1 | FP-1 | `model.Pipeline.lag-bound` | proved | not_run |");
  });

  /** Two flows with a model each; `prover-1` proves the first, `coder-1` codes it. */
  const provedRun = (rootOf: (id: string) => string): Pick<AdeRun, "flows" | "executions"> => {
    const flow = (id: string): Partial<FlowState> => ({
      id,
      phase: "coding",
      since: "2026-01-01T00:00:00Z",
      proverAgentId: `prover-${id}`,
      formal: { root: rootOf(id), libraryName: "model", allowedAxioms: [], nativeExtensions: [], properties: [], proofAttempts: 0, checks: [] },
    });
    return {
      flows: FlowBoardSchema.parse({ checks: {}, flows: [flow("1"), flow("2")] }),
      executions: [{ taskId: "1", executorAgentId: "coder-1" }] as AdeRun["executions"],
    };
  };

  it("lets only the prover of a flow change its model", () => {
    const run = provedRun((id) => `/ws/formal/flows/${id}`);
    const write = (agent: string, file: string) => formalWriteViolation(run, agent, [file], "/ws");
    expect(write("prover-1", "/ws/formal/flows/1/src/Pipeline.antt")).toBeNull();
    expect(write("prover-1", "formal/flows/1/antt-project.json")).toMatch(/managed by ADE/);
    expect(write("prover-1", "/ws/formal/flows/2/src/Pipeline.antt")).toMatch(/locked/);
    expect(write("coder-1", "/ws/formal/flows/1/src/Pipeline.antt")).toMatch(/locked/);
    expect(write("coder-1", "/ws/src/pool.mjs")).toBeNull();
    expect(formalWriteViolation({}, "coder-1", ["/ws/formal/x"], "/ws")).toBeNull();

    expect(formalModelOf(run, "prover-2")).toMatchObject({ flowId: "2", proves: true });
    expect(formalModelOf(run, "coder-1")).toMatchObject({ flowId: "1", proves: false });
    expect(formalModelOf(run, "somebody")).toBeNull();
  });

  // Regression from the live run: Claude Code shows the model only `structuredContent` when a tool
  // returns both, so the prover saw `{"outcome":"refused"}` instead of the checker's goals and errors.
  it("ade_antt_check returns the checker output as text only, attached to the prover", async () => {
    const tmp = await makeTmpDir();
    const bins = await installFakeAntt(tmp);
    process.env.PASEO_HOME = path.join(tmp, "paseo-home"); // keep the per-run antt cache out of ~/.paseo
    const root = path.join(tmp, "formal");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "antt-project.json"), JSON.stringify({ name: "model", axioms: [] }), "utf8");
    await writeFile(path.join(root, "src", "Lib.antt"), "pub lag-bound : ?\n", "utf8");
    const run = {
      id: "run-tool",
      ...provedRun(() => root),
    };
    const store = { findRunByAgentId: (id: string) => (id === "prover-1" || id === "coder-1" ? run : null), get: () => run };
    const hooks: Record<string, (event: unknown) => Promise<unknown>> = {};
    const server = {
      addHook(name: string, fn: (event: unknown) => Promise<unknown>) {
        hooks[name] = fn;
        return () => {};
      },
    };
    registerAdeHooks(server as never, {
      store: store as never,
      settings: makeSettingsPlugin({ anttBinaryPath: bins.antt }) as never,
    });
    const opened = (await hooks["agent.open.before"]!({
      request: {
        purpose: "run",
        labels: { "ade/tools": "true", "ade/role": "prover", "ade/run": "run-tool", "ade/task": "1" },
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        tools: [],
        appendSystemPrompt: [],
      },
    })) as { tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<Record<string, unknown>> }> };
    const tool = opened.tools.find((t) => t.name === "ade_antt_check");
    expect(tool).toBeDefined();
    const result = await tool!.execute({ command: "check" }, { agent: { id: "prover-1" } });
    expect(result.structuredContent).toBeUndefined();
    expect(String(result.text)).toContain("$ antt check --allow-holes");
    // --allow-holes admits the `?` signature hole, like real antt: exit 0.
    expect(String(result.text)).toContain("(exit 0)");
    expect(String(result.text)).toContain("accepted");
    // Formatting changes the proved model, so the coder may not.
    const fmt = await tool!.execute({ command: "fmt" }, { agent: { id: "coder-1" } });
    expect(String(fmt.text)).toContain("Refused");
  });
});

/** A stand-in for antt/antt-core that reads the sources like the real tools' outputs look. */
const FAKE_ANTT = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const pos = args.filter((a) => !a.startsWith("--"));
const cmd = pos[0];
if (args[0] === "--version") { console.log("antt 0.0.0 (fake)"); process.exit(0); }
function files(dir) { let out = []; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) out = out.concat(files(f)); else if (f.endsWith(".antt")) out.push(f); } return out; }
function scan(src) {
  const root = path.dirname(src), project = JSON.parse(fs.readFileSync(path.join(root, "antt-project.json"), "utf8"));
  const declared = {}, modules = [], axioms = []; let holes = 0;
  for (const f of files(src)) {
    const rel = path.relative(src, f).replace(/\.antt$/, "").split(path.sep).join(".");
    const mod = rel === "Lib" ? project.name : project.name + "." + rel;
    const text = fs.readFileSync(f, "utf8");
    declared[mod] = [...text.matchAll(/^(?:pub |abbrev pub |axiom (?:pub )?)?([^\s:]+)(?: \{[^}]*\})* :/gm)].map((m) => m[1]);
    for (const m of text.matchAll(/^axiom (?:pub )?(\S+)/gm)) axioms.push(mod + "." + m[1]);
    if (/(^|\s)\?[A-Za-z]*/.test(text.replace(/--.*$/gm, ""))) holes++;
    modules.push({ name: mod, file: f });
  }
  const notAccepted = axioms.filter((a) => !(project.axioms || []).includes(a));
  const allowHoles = flags.has("--allow-holes");
  const verdict = notAccepted.length ? "rejected:user"
    : holes > 0 ? (allowHoles ? "accepted:with-holes" : "rejected:user")
    : axioms.length ? "accepted:with-axioms" : "accepted";
  return { verdict, exit_status: verdict.startsWith("accepted") ? 0 : 1, declared, modules, axioms, notAccepted, holes };
}
if (process.env.FAKE_ANTT_CORE) {
  const name = args[args.indexOf("--show") + 1];
  console.log(name + " : …\n-- it rests on 3 other items; axioms: none\npassed"); process.exit(0);
}
if (cmd === "report" || cmd === "check") {
  const r = scan(path.resolve(pos[1]));
  if (cmd === "report") console.log(JSON.stringify({ verdict: r.verdict, exit_status: r.exit_status, declared: r.declared, modules: r.modules,
    libraries: [{ name: "model", sums: { modules_with_holes: r.holes } }], ...(r.axioms.length ? { axioms: r.axioms } : {}), ...(r.notAccepted.length ? { axioms_not_accepted: r.notAccepted } : {}) }));
  else console.log(r.exit_status ? "src: 1 rejected" : "src: accepted");
  process.exit(r.exit_status);
}
if (cmd === "type" || cmd === "print") {
  const text = fs.readFileSync(pos[1], "utf8"), short = pos[2].split(".").pop();
  const m = text.match(new RegExp("^(?:pub )?" + short.replace(/[-]/g, "\\-") + " : (.*)$", "m"));
  if (!m) { console.error("unknown name"); process.exit(1); }
  console.log(cmd === "type" ? m[1] : "sealed \"" + pos[2] + "\" : " + m[1]); process.exit(0);
}
if (cmd === "nf") { console.log("record {started = 3; reviewed = 1}"); process.exit(0); }
process.exit(2);
`;

async function installFakeAntt(dir: string): Promise<{ antt: string; core: string }> {
  const antt = path.join(dir, "antt");
  const core = path.join(dir, "antt-core");
  await writeFile(antt, FAKE_ANTT, "utf8");
  await writeFile(core, `#!/bin/sh\nFAKE_ANTT_CORE=1 exec "${antt}" "$@"\n`, "utf8");
  await chmod(antt, 0o755);
  await chmod(core, 0o755);
  return { antt, core };
}

function makeSettingsPlugin(overrides: Partial<AdeSettings>) {
  const values = adeSettingsSchema.parse({ ...overrides });
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

// ---------------------------------------------------------------------------
// A job: contract -> proof -> code -> contract tests -> final tests -> all proofs again
// ---------------------------------------------------------------------------

const REAL_ANTT = process.env.ANTT_BIN;
const REAL_LIB = process.env.ANTT_LIB ?? "";
const COVERED = { formalProperties: FP_INPUT, tests: [{ selector: "pool.test.ts", covers: ["R1", "FP-1", "FP-2"] }] };

describe("formal: a job", () => {
  const jobs: JobEngine[] = [];
  afterEach(async () => {
    delete process.env.PASEO_HOME;
    await Promise.all(jobs.splice(0).map((job) => job.close()));
  });

  async function provenJob(options: { real?: boolean; settings?: Partial<AdeSettings>; onProof: (attempt: number, root: string) => Promise<void> } & Pick<JobEngineOptions, "onStep">) {
    const bins = options.real
      ? { antt: REAL_ANTT!, core: process.env.ANTT_CORE_BIN ?? path.join(path.dirname(REAL_ANTT!), "antt-core") }
      : await installFakeAntt(await makeTmpDir());
    let attempts = 0;
    const job = await jobEngine({
      flows: [{ id: "L1", title: "Pool" }],
      settings: {
        verificationMode: "antt",
        anttBinaryPath: bins.antt,
        anttCoreBinaryPath: bins.core,
        anttLibPath: options.real ? REAL_LIB : "",
        maxProofAttempts: 2,
        finalKernelRecheck: true,
        ...options.settings,
      },
      onStep: async (turn, appDir) => {
        const special = await options.onStep?.(turn, appDir);
        if (special !== undefined) return special;
        if (turn.step === "contract") return contractReply(["impl.mjs"], COVERED);
        if (turn.step !== "prove") return undefined;
        attempts += 1;
        const root = path.join(appDir, "formal", "flows", "L1");
        await cp(path.join(FIXTURE, "src"), path.join(root, "src"), { recursive: true });
        await options.onProof(attempts, root);
        return block("ade_formal", { summary: "model written" });
      },
    });
    jobs.push(job);
    process.env.PASEO_HOME = path.join(job.dir, "paseo-home");
    return job;
  }

  const leaveHole = async (root: string) => {
    const file = path.join(root, "src", "Pipeline.antt");
    await writeFile(file, (await readFile(file, "utf8")).replace("step-inv s review h = grind", "step-inv s review h = ?todo"), "utf8");
  };
  const stepsOf = (turns: readonly Turn[]) => turns.map(({ step }) => step);

  it.each([{ tools: "fake antt", real: false }, ...(REAL_ANTT && REAL_LIB ? [{ tools: "the real antt", real: true }] : [])])(
    "proves the contract before anybody codes, and checks all proofs again at the end ($tools)",
    async ({ real }) => {
      const job = await provenJob({ real, onProof: async (attempt, root) => (attempt === 1 ? leaveHole(root) : undefined) });
      const run = await job.settled(await job.start(), 600_000);
      expect(run.error).toBeUndefined();
      expect(run.status).toBe("completed");
      expect(stepsOf(job.turns)).toEqual(["split", "split-review", "contract", "review", "prove", "prove", "code", "test-review"]);
      // The model is read-only for the coder, so it is not among the files to change.
      expect(run.flows!.flows[0]!.contract!.files).toContain("formal/flows/L1/");
      const coding = job.turns.filter(({ step }) => step === "code");
      expect(coding).toHaveLength(1);
      expect(coding.at(-1)!.prompt).not.toContain("formal/flows/L1/");

      const formal = run.flows!.flows[0]!.formal!;
      expect(formal.root).toBe(path.join(job.appDir, "formal", "flows", "L1"));
      expect(formal.approvedHash).toMatch(/^[0-9a-f]{64}$/);
      expect(formal.modelHash).toMatch(/^[0-9a-f]{64}$/);
      expect(formal.proofAttempts).toBe(2);
      expect(formal.checks.map(({ kind, ok, freshCache }) => [kind, ok, freshCache])).toEqual([["proof", false, false], ["proof", true, false], ["final", true, true]]);
      expect(formal.properties.map(({ id, qualifiedName }) => [id, qualifiedName])).toEqual([
        ["FP-1", "model.Pipeline.lag-bound"],
        ["FP-2", "model.Pipeline.review-after-work"],
      ]);
      for (const property of formal.properties) expect(property).toMatchObject({ status: "proved", kernelRecheck: "passed", conformance: "property_tested" });
      if (real) expect(formal.properties[0]).toMatchObject({ lockedType: FP_INPUT[0]!.signature, kernelOutput: expect.stringMatching(/axioms: none/) });
      expect(run.formal!.properties.map(({ id }) => id)).toEqual(["L1/FP-1", "L1/FP-2"]);

      const [first, second] = job.turns.filter(({ step }) => step === "prove");
      expect(first!.prompt).toContain("Approved signature (use verbatim)");
      expect(second!.prompt).toContain("ADE's proof gate refused the model (attempt 2/2)");
    },
    600_000,
  );

  it("sends a contract AnTT cannot prove back to its debate", async () => {
    const job = await provenJob({ onProof: async (attempt, root) => (attempt <= 2 ? leaveHole(root) : undefined) });
    const run = await job.settled(await job.start());
    expect(run.status).toBe("completed");
    expect(stepsOf(job.turns)).toEqual(["split", "split-review", "contract", "review", "prove", "prove", "contract", "review", "prove", "code", "test-review"]);
    expect(job.turns[6]!.prompt).toContain("AnTT could not prove the properties");
    expect(run.flows!.flows[0]).toMatchObject({ phase: "passed", version: 1 });
  });

  it("asks the person when AnTT cannot run; nothing is coded without the proof", async () => {
    const job = await provenJob({ settings: { anttBinaryPath: "/no/such/antt" }, onProof: async () => {} });
    const id = await job.start();
    const run = await job.waitFor(id, (r) => r.flows?.flows[0]?.phase === "asking", "the question");
    expect(run.flows!.flows[0]!.question!.text).toContain("Không chạy được AnTT");
    expect(stepsOf(job.turns)).not.toContain("code");
    job.engine.cancelRun(id);
  });

  it("does not accept a model that changed after the proof on its own: it asks the person", async () => {
    const job = await provenJob({
      onProof: async () => {},
      onStep: async ({ step }, appDir) => {
        if (step !== "code") return undefined;
        const file = path.join(appDir, "formal", "flows", "L1", "src", "Pipeline.antt");
        await writeFile(file, `${await readFile(file, "utf8")}\n-- weaker\n`, "utf8");
        return "Coded.";
      },
    });
    const id = await job.start();
    const run = await job.waitFor(id, ({ pendingGate }) => pendingGate !== null, "the question");
    expect(run.formal!.checks.at(-1)).toMatchObject({ kind: "final", ok: false });
    expect(run.pendingGate).toMatchObject({ kind: "final", summary: expect.stringContaining("AnTT") });
    job.engine.cancelRun(id);
  });

  it("neither asks for properties nor proves anything when verification is off", async () => {
    const job = await provenJob({ settings: { verificationMode: "off" }, onProof: async () => {} });
    const run = await job.settled(await job.start());
    expect(run.status).toBe("completed");
    expect(run.formal ?? null).toBeNull();
    expect(stepsOf(job.turns)).not.toContain("prove");
    expect(job.turns.find(({ step }) => step === "contract")!.prompt).toContain("Leave `formalProperties` empty");
  });
});

describe("formal: client helpers", () => {

  it("summarizes formal state for the UI", async () => {
    const { formalOverview, conformanceTone } = await import("../client/lib/formal-helpers");
    const base = initialPropertyStates(normalizeFormalProperties(FP_INPUT), FORMAL_LIBRARY_NAME);
    const formal = {
      properties: [
        { ...base[0]!, status: "proved" as const, kernelRecheck: "passed" as const, conformance: "property_tested" as const },
        { ...base[1]!, status: "proved" as const, conformance: "none" as const },
      ],
    };
    expect(formalOverview(formal)).toMatchObject({ proved: 2, total: 2, kernelPassed: 1, tested: 1, tone: "warning" });
    expect(conformanceTone("property_tested")).toBe("success");
    expect(conformanceTone("none")).not.toBe("success");
    expect(formalOverview({ ...formal, properties: [{ ...base[0]!, status: "tampered" as const }] }).tone).toBe("danger");
  });
});
