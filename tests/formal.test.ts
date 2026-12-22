import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { parseProposalOutput, parseReviewOutput } from "../server/debate-parser";
import {
  applyConformance,
  applyVerification,
  approvedPropertiesHash,
  extractSignatureText,
  FORMAL_LIBRARY_NAME,
  initialPropertyStates,
  linkPropertiesToTask,
  locateTheorem,
  moduleFileForQualifiedName,
  normalizeFormalProperties,
  outputsAgree,
  parseReport,
  resolveFormalRoot,
} from "../server/formal";
import { formalWriteViolation, registerAdeHooks } from "../server/hooks";
import { AdeRunStore } from "../server/store";
import type { AdeRun } from "../shared/contracts";
import {
  FORMAL_TASK_ID,
  FORMAL_THREAD_ID,
  type FormalState,
  formatTraceabilityTable,
  normalizeTheoremName,
} from "../shared/formal";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../shared/settings";

const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-formal-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const FIXTURE = path.join(__dirname, "fixtures", "formal-pipeline");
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
    const v4 = { defaultMaxDebateRounds: 4, specMode: "embedded", defaultScalingMode: "fixed" };
    const migrated = adeSettingsSchema.parse(adeSettings.migrate!(v4 as never, 4));
    expect(migrated.defaultMaxDebateRounds).toBe(4);
    expect(migrated.verificationMode).toBe("off");
    expect(migrated.conformanceMode).toBe("property_tests");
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

  it("parses formalProperties only when formal is on and drops proposer formal tasks", () => {
    const targets = [{ workspaceId: "w", cwd: "/app", name: "main", projectName: "p", isGit: false, targetRole: "full" as const }];
    const raw = `<ade_proposal>${JSON.stringify({
      summary: "S",
      spec: { title: "T", markdown: "## Requirement IDs\n- REQ-1: lag" },
      formalProperties: FP_INPUT,
      tasks: [
        { id: "t1", title: "Impl REQ-1", description: "pool", targetCwd: "/app", acceptanceCriteria: ["REQ-1 ok"] },
        { id: "fm", kind: "formal", title: "Model", targetCwd: "/app" },
      ],
    })}</ade_proposal>`;
    const on = parseProposalOutput(raw, targets, false, "slug", { formal: true });
    expect(on.formalProperties.map((p) => p.id)).toEqual(["FP-1", "FP-2"]);
    expect(on.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(on.tasks[0]?.requirementIds).toEqual(["REQ-1"]);
    const off = parseProposalOutput(raw, targets, false, "slug", {});
    expect(off.formalProperties).toEqual([]);
    const missing = parseProposalOutput(raw.replace(/"formalProperties":\[.*?\],"tasks"/s, '"tasks"'), targets, false, "slug", { formal: true });
    expect(missing.warnings.some((w) => w.includes("no `formalProperties`"))).toBe(true);
  });

  it("parses reviewer conformance verdicts", () => {
    const r = parseReviewOutput(
      `<ade_review>{"verdict":"APPROVED","summary":"ok","issues":[],"conformance":{"fp-1":"OK","FP-2":"mismatch"}}</ade_review>`,
    );
    expect(r.conformance).toEqual({ "FP-1": "ok", "FP-2": "mismatch" });
  });

  it("links properties to tasks by requirement id (all when unlinked)", () => {
    const props = normalizeFormalProperties([
      { id: "FP-1", statement: "a", theorem: "a", requirementIds: ["REQ-1"] },
      { id: "FP-2", statement: "b", theorem: "b", requirementIds: ["REQ-2"] },
    ]);
    expect(linkPropertiesToTask({ requirementIds: ["REQ-2"] }, props).map((p) => p.id)).toEqual(["FP-2"]);
    expect(linkPropertiesToTask({}, props).map((p) => p.id)).toEqual(["FP-1", "FP-2"]);
    expect(linkPropertiesToTask({ requirementIds: ["REQ-9"] }, props)).toEqual([]);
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
    expect(resolveFormalRoot("/ws", "formal")).toBe("/ws/formal");
    expect(resolveFormalRoot("/ws", "/abs/model")).toBe("/abs/model");
    expect(outputsAgree("record {started = 3;\n reviewed = 1}", "record {started = 3; reviewed = 1}\n")).toBe(true);
  });

  it("locks a statement once, and conformance never goes down", () => {
    const state: FormalState = {
      root: "/f",
      libraryName: "model",
      conformanceMode: "property_tests",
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
    const up = applyConformance(second, { "FP-1": { level: "property_tested", evidence: ["t"] } });
    const down = applyConformance(up, { "FP-1": { level: "reviewed", evidence: [] } });
    expect(down.properties[0]?.conformance).toBe("property_tested");
    const table = formatTraceabilityTable(down);
    expect(table).toContain("| REQ-1 | FP-1 | `model.Pipeline.lag-bound` | proved | not_run | đạt kiểm thử thuộc tính |");
  });

  it("guards the locked model against writes by non-prover agents", () => {
    const run = {
      formal: { root: "/ws/formal" } as FormalState,
      executions: [{ taskId: FORMAL_TASK_ID, executorAgentId: "prover" }] as AdeRun["executions"],
    };
    expect(formalWriteViolation(run, "prover", ["/ws/formal/src/Pipeline.antt"], "/ws")).toBeNull();
    expect(formalWriteViolation(run, "prover", ["formal/antt-project.json"], "/ws")).toMatch(/managed by ADE/);
    expect(formalWriteViolation(run, "exec", ["/ws/formal/src/Pipeline.antt"], "/ws")).toMatch(/locked/);
    expect(formalWriteViolation(run, "exec", ["/ws/formal/conformance/t1.json"], "/ws")).toBeNull();
    expect(formalWriteViolation(run, "exec", ["/ws/src/pool.mjs"], "/ws")).toBeNull();
    expect(formalWriteViolation({ formal: null, executions: [] }, "exec", ["/ws/formal/x"], "/ws")).toBeNull();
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
      formal: { root } as FormalState,
      executions: [{ taskId: FORMAL_TASK_ID, executorAgentId: "prover" }] as AdeRun["executions"],
    };
    const store = { findRunByAgentId: (id: string) => (id === "prover" ? run : null), get: () => run };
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
        labels: { "ade/tools": "true", "ade/role": "prover", "ade/run": "run-tool" },
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
        tools: [],
        appendSystemPrompt: [],
      },
    })) as { tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<Record<string, unknown>> }> };
    const tool = opened.tools.find((t) => t.name === "ade_antt_check");
    expect(tool).toBeDefined();
    const result = await tool!.execute({ command: "check" }, { agent: { id: "prover" } });
    expect(result.structuredContent).toBeUndefined();
    expect(String(result.text)).toContain("$ antt check --allow-holes");
    expect(String(result.text)).toContain("(exit 1)");
    expect(String(result.text)).toContain("rejected");
  });
});

// ---------------------------------------------------------------------------
// Full lifecycle: debate → plan gate → prover ⇄ proof gate → code + conformance → final recheck
// ---------------------------------------------------------------------------

/** A stand-in for antt/antt-core that reads the sources like the real tools' outputs look. */
const FAKE_ANTT = String.raw`#!/usr/bin/env node
const fs = require("fs"), path = require("path");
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
  const verdict = holes > 0 || notAccepted.length ? "rejected:user" : axioms.length ? "accepted:with-axioms" : "accepted";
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
  const values = adeSettingsSchema.parse({ memoryEnabled: false, ...overrides });
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

interface Turn {
  title: string;
  prompt: string;
}

function makeFakePaseo(wsDir: string, turns: Turn[], onRun: (title: string, prompt: string, n: number) => Promise<string>) {
  const makeAgent = (title: string) => {
    let n = 0;
    return {
      id: `agt_${title.replace(/\W+/g, "_")}_${Math.random().toString(36).slice(2, 6)}`,
      async run(prompt: string) {
        n += 1;
        turns.push({ title, prompt });
        return { status: "idle" as const, final: null, error: null, lastMessage: await onRun(title, prompt, n) };
      },
      async waitForFinish() {
        return { status: "idle" as const, final: null, error: null, lastMessage: "" };
      },
      subscribe() {
        return () => {};
      },
      async refresh() {
        return null;
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
    };
  };
  return {
    providers: {
      async waitForReady() {
        return {
          entries: [
            {
              provider: "fake",
              enabled: true,
              status: "ready",
              label: "Fake",
              models: [{ provider: "fake", id: "m", label: "M", isDefault: true }],
              modes: [
                { id: "plan", label: "Plan" },
                { id: "auto", label: "Auto", isUnattended: true },
              ],
            },
          ],
        };
      },
      async snapshot() {
        return { entries: [] };
      },
      async listModels() {
        return { models: [] };
      },
    },
    agents: { ref: (id: string) => makeAgent(id) },
    workspaces: {
      ref(id: string) {
        return {
          id,
          directory: wsDir,
          agents: {
            async create(opts: { title?: string }) {
              return makeAgent(opts.title ?? "agent");
            },
          },
        };
      },
      async open() {
        return this.ref("wks_app");
      },
    },
  };
}

async function waitForTerminal(store: AdeRunStore, runId: string, timeoutMs = 120_000): Promise<AdeRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = store.get(runId);
    if (run && (run.status === "completed" || run.status === "failed" || run.status === "canceled")) return run;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${runId} did not finish: ${JSON.stringify(store.get(runId)?.logs.slice(-5))}`);
}

const REAL_ANTT = process.env.ANTT_BIN;
const REAL_LIB = process.env.ANTT_LIB ?? "";

async function runLifecycle(opts: { real: boolean; firstAttemptBroken: boolean }) {
  const tmp = await makeTmpDir();
  const appDir = path.join(tmp, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "README.md"), "# Pool\nREQ-1: pipelined review must not lag.", "utf8");
  const bins = opts.real
    ? { antt: REAL_ANTT!, core: process.env.ANTT_CORE_BIN ?? path.join(path.dirname(REAL_ANTT!), "antt-core") }
    : await installFakeAntt(tmp);
  const formalRoot = path.join(appDir, "formal");
  process.env.PASEO_HOME = path.join(tmp, "paseo-home");

  const store = new AdeRunStore(path.join(tmp, "runs.json"));
  await store.init();
  const turns: Turn[] = [];
  const engine = new AdeDebateEngine({
    paseo: makeFakePaseo(appDir, turns, async (title, prompt, n) => {
      if (title.includes("Proposer")) {
        return `<ade_proposal>${JSON.stringify({
          summary: "Pipelined pool",
          spec: { title: "Pool", markdown: "## Requirement IDs\n- REQ-1: executor at most one part ahead" },
          formalProperties: FP_INPUT,
          tasks: [
            {
              id: "t1",
              title: "Implement pool (REQ-1)",
              description: "Scheduler",
              targetCwd: appDir,
              requirementIds: ["REQ-1"],
              acceptanceCriteria: ["REQ-1 holds"],
            },
          ],
        })}</ade_proposal>`;
      }
      if (title.includes("Critic")) return `<ade_critic>{"verdict":"CONSENSUS","summary":"ok"}</ade_critic>`;
      if (title.includes("Prover")) {
        await cp(path.join(FIXTURE, "src"), path.join(formalRoot, "src"), { recursive: true });
        if (opts.firstAttemptBroken && n === 1) {
          const f = path.join(formalRoot, "src", "Pipeline.antt");
          await writeFile(f, (await readFile(f, "utf8")).replace("step-inv s review h = grind", "step-inv s review h = ?todo"), "utf8");
        }
        return `<ade_formal>{"summary":"model written","theorems":{"FP-1":"model.Pipeline.lag-bound"}}</ade_formal>`;
      }
      if (title.includes("Exec")) {
        const manifestDir = path.join(appDir, "formal", "conformance");
        await mkdir(manifestDir, { recursive: true });
        await writeFile(path.join(appDir, "ok.mjs"), "process.exit(0)\n", "utf8");
        await writeFile(path.join(appDir, "impl.mjs"), "console.log('record {started = 3; reviewed = 1}')\n", "utf8");
        await writeFile(
          path.join(manifestDir, "t1.json"),
          JSON.stringify({
            testCommand: [process.execPath, "ok.mjs"],
            properties: {
              "FP-1": { propertyTests: ["FP-1 lag bound"], differential: { c1: [process.execPath, "impl.mjs"] } },
              "FP-2": { propertyTests: ["FP-2 order"] },
            },
          }),
          "utf8",
        );
        return "Implemented the pool and property tests.";
      }
      if (title.includes("Review")) {
        return `<ade_review>{"verdict":"APPROVED","summary":"matches model","issues":[],"conformance":{"FP-1":"ok","FP-2":"ok"}}</ade_review>`;
      }
      return "done";
    }) as never,
    store,
    settings: makeSettingsPlugin({
      verificationMode: "antt",
      anttBinaryPath: bins.antt,
      anttCoreBinaryPath: bins.core,
      anttLibPath: opts.real ? REAL_LIB : "",
      conformanceMode: "property_tests",
      maxProofAttempts: 2,
      finalKernelRecheck: true,
    }) as never,
    notifications: { async send() { return { status: "sent" as const }; } } as never,
  });

  try {
    const started = await engine.startRun({
      title: "Formal pool",
      goal: "Pipelined executor/reviewer pool",
      targets: [{ workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" }],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: {
        maxDebateRounds: 1,
        maxReviewCycles: 1,
        requirePlanApproval: true,
        requireFinalApproval: false,
        approvalTimeoutMinutes: 1,
        onPlanTimeout: "auto_approve",
      },
    });
    // Approve the plan gate as the human would.
    for (let i = 0; i < 400; i++) {
      const r = store.get(started.id);
      if (r?.pendingGate?.kind === "plan") break;
      await new Promise((res) => setTimeout(res, 25));
    }
    const gated = store.get(started.id)!;
    engine.resolveApproval({ runId: started.id, decision: "approve" });
    const finished = await waitForTerminal(store, started.id);
    return { finished, gated, turns, formalRoot };
  } finally {
    engine.dispose();
    await store.flush();
    delete process.env.PASEO_HOME;
  }
}

describe("formal: full lifecycle", () => {
  it("plans, proves (after a refused attempt), checks conformance and rechecks at the end (fake antt)", async () => {
    const { finished, gated, turns, formalRoot } = await runLifecycle({ real: false, firstAttemptBroken: true });
    expectLifecycle(finished, gated, turns, formalRoot);
  }, 120_000);

  it.skipIf(!REAL_ANTT || !REAL_LIB)("does the same with the real antt and antt-core", async () => {
    const { finished, gated, turns, formalRoot } = await runLifecycle({ real: true, firstAttemptBroken: true });
    expectLifecycle(finished, gated, turns, formalRoot);
    const fp1 = finished.formal!.properties.find((p) => p.id === "FP-1")!;
    expect(fp1.lockedType).toBe("(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2");
    expect(fp1.kernelOutput).toMatch(/axioms: none/);
  }, 600_000);
});

function expectLifecycle(finished: AdeRun, gated: AdeRun, turns: Turn[], formalRoot: string) {
  expect(finished.error).toBeUndefined();
  expect(finished.status).toBe("completed");

  // Plan: ADE inserted the formal task first; the code task waits for it.
  expect(finished.tasksPlan[0]?.id).toBe(FORMAL_TASK_ID);
  expect(finished.tasksPlan[0]?.kind).toBe("formal");
  expect(finished.tasksPlan.find((t) => t.id === "t1")?.dependsOn).toContain(FORMAL_TASK_ID);
  expect(gated.pendingGate?.summary).toContain("## Formal Properties To Prove (AnTT model)");
  expect(gated.pendingGate?.summary).toContain("model.lag-bound");

  const formal = finished.formal!;
  expect(formal.root).toBe(formalRoot);
  expect(formal.approvedHash).toMatch(/^[0-9a-f]{64}$/);
  expect(formal.modelHash).toMatch(/^[0-9a-f]{64}$/);
  expect(formal.modelLockedAt).toBeTruthy();
  expect(formal.proofAttempts).toBe(2);
  expect(formal.checks.filter((c) => c.kind === "proof").map((c) => c.ok)).toEqual([false, true]);
  expect(formal.checks.at(-1)).toMatchObject({ kind: "final", ok: true, freshCache: true });
  for (const p of formal.properties) {
    expect(p.status).toBe("proved");
    expect(p.lockedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.kernelRecheck).toBe("passed");
    expect(p.conformance).toBe("property_tested");
  }
  expect(formal.properties.find((p) => p.id === "FP-1")?.qualifiedName).toBe("model.Pipeline.lag-bound");

  // Prompts: prover got the approved statements; its fix turn got the gate's issues;
  // the executor got the locked model and manifest path; the reviewer was asked for conformance.
  const prover = turns.filter((t) => t.title.includes("Prover"));
  expect(prover[0]?.prompt).toContain("Approved signature (use verbatim)");
  expect(prover[1]?.prompt).toContain("ADE Proof Gate Refused The Model (attempt 2/2)");
  const exec = turns.find((t) => t.title.includes("Exec"))!;
  expect(exec.prompt).toContain("## Formal Model This Task Must Conform To");
  expect(exec.prompt).toContain(path.join("formal", "conformance", "t1.json"));
  const review = turns.find((t) => t.title.includes("Review"))!;
  expect(review.prompt).toContain('"conformance"');

  // Forum: a formal thread with a refusal and then PROVED, plus a final recheck post.
  const formalPosts = finished.forum.posts.filter((p) => p.threadId === FORMAL_THREAD_ID);
  const verdicts = formalPosts.filter((p) => p.authorRole === "verifier").map((p) => p.verdict);
  expect(verdicts).toEqual(["PROOF_FAILED", "PROVED", "PROVED"]);
  expect(finished.forum.threads.find((t) => t.id === FORMAL_THREAD_ID)?.status).toBe("resolved");
  expect(finished.executions.map((e) => [e.taskId, e.status])).toEqual([
    [FORMAL_TASK_ID, "completed"],
    ["t1", "completed"],
  ]);
}

describe("formal: failure paths and client helpers", () => {
  it("fails the formal task clearly when antt is missing, and code tasks still run with a warning", async () => {
    const tmp = await makeTmpDir();
    const appDir = path.join(tmp, "app");
    await mkdir(appDir, { recursive: true });
    process.env.PASEO_HOME = path.join(tmp, "home");
    const store = new AdeRunStore(path.join(tmp, "runs.json"));
    await store.init();
    const turns: Turn[] = [];
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(appDir, turns, async (title) => {
        if (title.includes("Proposer")) {
          return `<ade_proposal>${JSON.stringify({
            summary: "S",
            formalProperties: FP_INPUT,
            tasks: [{ id: "t1", title: "Impl", description: "d", targetCwd: appDir, acceptanceCriteria: ["ok"] }],
          })}</ade_proposal>`;
        }
        if (title.includes("Critic")) return `<ade_critic>{"verdict":"CONSENSUS","summary":"ok"}</ade_critic>`;
        if (title.includes("Review")) return `<ade_review>{"verdict":"APPROVED","summary":"ok","issues":[]}</ade_review>`;
        return "done";
      }) as never,
      store,
      settings: makeSettingsPlugin({ verificationMode: "antt", anttBinaryPath: path.join(tmp, "no-such-antt") }) as never,
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });
    try {
      const started = await engine.startRun({
        goal: "g",
        targets: [{ workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" }],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: { maxDebateRounds: 1, maxReviewCycles: 1, requirePlanApproval: false, requireFinalApproval: false },
      });
      const finished = await waitForTerminal(store, started.id);
      // No final gate: a run with a failed task is not accepted as completed.
      expect(finished.status).toBe("failed");
      expect(finished.error).toMatch(/1 of 2 task\(s\) did not complete/);
      const formalExec = finished.executions.find((e) => e.taskId === FORMAL_TASK_ID)!;
      expect(formalExec.status).toBe("failed");
      expect(formalExec.error).toMatch(/AnTT checker not available/);
      expect(finished.executions.find((e) => e.taskId === "t1")?.status).toBe("completed");
      expect(finished.formal?.properties.every((p) => p.status === "failed")).toBe(true);
      expect(finished.formal?.approvedHash).toBeDefined();
      expect(finished.logs.some((l) => l.message.includes("runs without a proved model"))).toBe(true);
      expect(turns.some((t) => t.title.includes("Prover"))).toBe(false);
    } finally {
      engine.dispose();
      await store.flush();
      delete process.env.PASEO_HOME;
    }
  }, 60_000);

  it("keeps formal off when verification mode is off (no formal task, no prompts)", async () => {
    const tmp = await makeTmpDir();
    const appDir = path.join(tmp, "app");
    await mkdir(appDir, { recursive: true });
    const store = new AdeRunStore(path.join(tmp, "runs.json"));
    await store.init();
    const turns: Turn[] = [];
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(appDir, turns, async (title) => {
        if (title.includes("Proposer")) {
          return `<ade_proposal>${JSON.stringify({ summary: "S", formalProperties: FP_INPUT, tasks: [{ id: "t1", title: "Impl", targetCwd: appDir }] })}</ade_proposal>`;
        }
        if (title.includes("Critic")) return `<ade_critic>{"verdict":"CONSENSUS","summary":"ok"}</ade_critic>`;
        return `<ade_review>{"verdict":"APPROVED","summary":"ok","issues":[]}</ade_review>`;
      }) as never,
      store,
      settings: makeSettingsPlugin({}) as never,
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });
    try {
      const started = await engine.startRun({
        goal: "g",
        targets: [{ workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" }],
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: { maxDebateRounds: 1, maxReviewCycles: 1, requirePlanApproval: false, requireFinalApproval: false },
      });
      const finished = await waitForTerminal(store, started.id);
      expect(finished.formal ?? null).toBeNull();
      expect(finished.tasksPlan.map((t) => t.id)).toEqual(["t1"]);
      expect(turns.find((t) => t.title.includes("Proposer"))?.prompt).not.toContain("Formal Verification (AnTT) Is ON");
    } finally {
      engine.dispose();
      await store.flush();
    }
  }, 60_000);

  it("summarizes formal state for the UI", async () => {
    const { formalOverview, conformanceTone, targetLevel } = await import("../client/lib/formal-helpers");
    const base = initialPropertyStates(normalizeFormalProperties(FP_INPUT), FORMAL_LIBRARY_NAME);
    const formal = {
      conformanceMode: "property_tests" as const,
      properties: [
        { ...base[0]!, status: "proved" as const, kernelRecheck: "passed" as const, conformance: "differential_tested" as const },
        { ...base[1]!, status: "proved" as const, conformance: "reviewed" as const },
      ],
    };
    expect(formalOverview(formal)).toMatchObject({ proved: 2, total: 2, kernelPassed: 1, atTarget: 1, tone: "warning" });
    expect(targetLevel("differential")).toBe("differential_tested");
    expect(conformanceTone("reviewed", "review")).toBe("success");
    expect(conformanceTone("none", "review")).toBe("danger");
    expect(formalOverview({ ...formal, properties: [{ ...base[0]!, status: "tampered" as const }] }).tone).toBe("danger");
  });
});
