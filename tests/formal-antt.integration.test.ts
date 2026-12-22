/**
 * Runs the real AnTT checker. Skipped unless ANTT_BIN (and ANTT_LIB) are set:
 *   ANTT_BIN=~/vendor/rattle/antt/target/release/antt \
 *   ANTT_CORE_BIN=~/vendor/rattle/antt/target/release/antt-core \
 *   ANTT_LIB=~/vendor/antt-lib npx vitest run tests/formal-antt.integration.test.ts
 */
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FormalPropertyState } from "../shared/formal";
import {
  type AnttConfig,
  ensureFormalProject,
  finalKernelRecheck,
  FORMAL_LIBRARY_NAME,
  initialPropertyStates,
  normalizeFormalProperties,
  runAnttForAgent,
  runConformance,
  theoremSignature,
  verifyFormalProject,
} from "../server/formal";

const ANTT_BIN = process.env.ANTT_BIN;
const ANTT_CORE_BIN = process.env.ANTT_CORE_BIN ?? (ANTT_BIN ? path.join(path.dirname(ANTT_BIN), "antt-core") : "");
const ANTT_LIB = process.env.ANTT_LIB ?? "";
const enabled = Boolean(ANTT_BIN && ANTT_LIB);
const FIXTURE = path.join(__dirname, "..", "server", "fixtures", "formal-pipeline");

describe.skipIf(!enabled)("formal verification against the real antt", () => {
  let dir: string;
  let root: string;
  let cfg: AnttConfig;
  let props: FormalPropertyState[];
  let lockedModelHash = "";

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "ade-antt-it-"));
    root = path.join(dir, "formal");
    await cp(FIXTURE, root, { recursive: true });
    cfg = {
      binary: ANTT_BIN!,
      coreBinary: ANTT_CORE_BIN,
      libPath: ANTT_LIB,
      timeoutMs: 600_000,
      cacheDir: path.join(dir, "cache"),
      allowedAxioms: [],
      nativeExtensions: ["nat"],
    };
    await ensureFormalProject(root, FORMAL_LIBRARY_NAME, cfg);
    props = initialPropertyStates(
      [
        {
          id: "FP-1",
          statement: "Executor is never more than one part ahead of the reviewer.",
          theorem: "lag-bound",
          signature: "(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2",
          requirementIds: ["REQ-1"],
          codeRefs: ["server/debate-engine.ts#executeSingleTask"],
        },
        {
          id: "FP-2",
          statement: "A review never runs ahead of the work it reviews.",
          theorem: "review-after-work",
          requirementIds: ["REQ-1"],
          codeRefs: [],
        },
      ],
      FORMAL_LIBRARY_NAME,
    );
  }, 600_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("accepts the proved model, locates theorems and locks their statements", async () => {
    const res = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
    expect(res.issues).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.verdict).toBe("accepted");
    const fp1 = res.properties.find((p) => p.propertyId === "FP-1")!;
    expect(fp1.status).toBe("proved");
    expect(fp1.qualifiedName).toBe("model.Pipeline.lag-bound");
    expect(fp1.typeText).toBe("(acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2");
    expect(fp1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.modelHash).toMatch(/^[0-9a-f]{64}$/);
    lockedModelHash = res.modelHash!;
    props = props.map((p) => {
      const r = res.properties.find((x) => x.propertyId === p.id)!;
      return { ...p, qualifiedName: r.qualifiedName, status: r.status, lockedHash: r.hash!, lockedType: r.typeText! };
    });
  }, 600_000);

  it("detects a weakened statement (signature differs from the approved one)", async () => {
    const file = path.join(root, "src", "Pipeline.antt");
    const original = await readFile(file, "utf8");
    try {
      await writeFile(
        file,
        original
          .replace(
            "pub lag-bound : (acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 2",
            "pub lag-bound : (acts : List Act) → (run init acts).started ≤ (run init acts).reviewed + 3",
          )
          .replace("lag-bound acts = (run-inv init acts (omega, omega)).1", "lag-bound acts = omega ((run-inv init acts (omega, omega)).1)"),
        "utf8",
      );
      const res = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
      expect(res.ok).toBe(false);
      expect(res.properties.find((p) => p.propertyId === "FP-1")?.status).toBe("tampered");
    } finally {
      await writeFile(file, original, "utf8");
    }
  }, 600_000);

  it("detects a changed statement after locking even without an approved signature", async () => {
    const file = path.join(root, "src", "Pipeline.antt");
    const original = await readFile(file, "utf8");
    try {
      await writeFile(
        file,
        original
          .replace(
            "pub review-after-work : (acts : List Act) → (run init acts).reviewed ≤ (run init acts).started",
            "pub review-after-work : (acts : List Act) → (run init acts).reviewed ≤ (run init acts).started + 1",
          )
          .replace(
            "review-after-work acts = (run-inv init acts (omega, omega)).0",
            "review-after-work acts = omega ((run-inv init acts (omega, omega)).0)",
          ),
        "utf8",
      );
      const res = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
      expect(res.ok).toBe(false);
      expect(res.properties.find((p) => p.propertyId === "FP-2")?.status).toBe("tampered");
    } finally {
      await writeFile(file, original, "utf8");
    }
  }, 600_000);

  // Found in a live run: statements mention definitions (`init` here), so changing a definition
  // after the proof changes what a theorem means while its printed statement stays the same.
  it("detects a changed definition after the proof through the model source lock", async () => {
    const file = path.join(root, "src", "Pipeline.antt");
    const original = await readFile(file, "utf8");
    try {
      const changed = original.replace(
        "init = record { started = 0; reviewed = 0 }",
        "init = record { started = 1; reviewed = 1 }",
      );
      expect(changed).not.toBe(original);
      await writeFile(file, changed, "utf8");
      // Statement hashes alone do not see it: the model still checks and every statement prints the same.
      const unlocked = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
      expect(unlocked.ok).toBe(true);
      expect(unlocked.modelHash).not.toBe(lockedModelHash);
      // The model source lock does.
      const locked = await verifyFormalProject({
        cfg,
        root,
        libraryName: FORMAL_LIBRARY_NAME,
        properties: props,
        lockedModelHash,
      });
      expect(locked.ok).toBe(false);
      expect(locked.properties.map((p) => p.status)).toEqual(["tampered", "tampered"]);
      expect(locked.issues.join("\n")).toMatch(/model sources changed/);
    } finally {
      await writeFile(file, original, "utf8");
    }
    const restored = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props, lockedModelHash });
    expect(restored.ok).toBe(true);
  }, 600_000);

  it("refuses holes and unapproved axioms, and restores a tampered project file", async () => {
    const file = path.join(root, "src", "Pipeline.antt");
    const original = await readFile(file, "utf8");
    const projectFile = path.join(root, "antt-project.json");
    const projectOriginal = await readFile(projectFile, "utf8");
    try {
      await writeFile(
        file,
        `${original.replace("review-after-work acts = (run-inv init acts (omega, omega)).0", "review-after-work acts = cheat acts")}\n`.replace(
          "-- FP-2:",
          "axiom cheat : (acts : List Act) → (run init acts).reviewed ≤ (run init acts).started\n\n-- FP-2:",
        ),
        "utf8",
      );
      // The agent also tries to allow its axiom in the project file.
      const tampered = JSON.parse(projectOriginal) as { axioms: string[] };
      tampered.axioms = ["model.Pipeline.cheat"];
      await writeFile(projectFile, JSON.stringify(tampered), "utf8");
      const res = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
      expect(res.ok).toBe(false);
      expect(res.issues.join("\n")).toMatch(/antt-project\.json was changed/);
      expect(res.issues.join("\n")).toMatch(/model\.Pipeline\.cheat/);
      expect(JSON.parse(await readFile(projectFile, "utf8"))).toEqual(JSON.parse(projectOriginal));

      await writeFile(file, original.replace("step-inv s review h = grind", "step-inv s review h = ?later"), "utf8");
      const holes = await verifyFormalProject({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props });
      expect(holes.ok).toBe(false);
      expect(holes.outcome).toBe("refused");
    } finally {
      await writeFile(file, original, "utf8");
      await writeFile(projectFile, projectOriginal, "utf8");
    }
  }, 600_000);

  it("rechecks from an empty cache with the proved kernel and captures prints", async () => {
    const res = await finalKernelRecheck({ cfg, root, libraryName: FORMAL_LIBRARY_NAME, properties: props, useCoreKernel: true });
    expect(res.verification.ok).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.perProperty["FP-1"]?.kernel).toBe("passed");
    expect(res.perProperty["FP-1"]?.kernelOutput).toMatch(/axioms: none/);
    expect(res.perProperty["FP-1"]?.standalonePrint).toMatch(/model\.Pipeline\.lag-bound/);
  }, 900_000);

  it("runs differential conformance against antt nf", async () => {
    await writeFile(
      path.join(root, "conformance-cases.json"),
      JSON.stringify({ cases: [{ id: "c1", propertyId: "FP-1", modelDef: "model.Pipeline.case-1", input: "start start start review start" }] }),
      "utf8",
    );
    const work = path.join(dir, "code");
    await cp(path.join(FIXTURE, "..", "formal-pipeline"), work, { recursive: true }).catch(() => {});
    const manifestDir = path.join(work, "formal", "conformance");
    await import("node:fs/promises").then((fs) => fs.mkdir(manifestDir, { recursive: true }));
    const impl = path.join(work, "impl.mjs");
    await writeFile(
      impl,
      [
        "let s = { started: 0, reviewed: 0 };",
        "for (const a of ['start','start','start','review','start']) {",
        "  if (a === 'start' && s.started <= s.reviewed + 1) s = { ...s, started: s.started + 1 };",
        "  if (a === 'review' && s.reviewed < s.started) s = { ...s, reviewed: s.reviewed + 1 };",
        "}",
        "console.log(`record {started = ${s.started}; reviewed = ${s.reviewed}}`);",
      ].join("\n"),
      "utf8",
    );
    await writeFile(path.join(work, "ok.mjs"), "process.exit(0)\n", "utf8");
    const manifestFile = path.join(manifestDir, "task-1.json");
    await writeFile(
      manifestFile,
      JSON.stringify({
        testCommand: [process.execPath, "ok.mjs"],
        properties: { "FP-1": { propertyTests: ["FP-1 lag"], differential: { c1: [process.execPath, "impl.mjs"] } } },
      }),
      "utf8",
    );
    const res = await runConformance({
      mode: "differential",
      manifestFile,
      cwd: work,
      formalRoot: root,
      cfg,
      propertyIds: ["FP-1"],
      timeoutMs: 60_000,
    });
    expect(res.issues).toEqual([]);
    expect(res.perProperty["FP-1"]?.level).toBe("differential_tested");

    // A buggy implementation (lets the executor run two parts ahead) is caught.
    await writeFile(impl, "console.log('record {started = 4; reviewed = 1}')\n", "utf8");
    const bad = await runConformance({
      mode: "differential",
      manifestFile,
      cwd: work,
      formalRoot: root,
      cfg,
      propertyIds: ["FP-1"],
      timeoutMs: 60_000,
    });
    expect(bad.perProperty["FP-1"]?.level).toBe("property_tested");
    expect(bad.issues.join("\n")).toMatch(/disagrees with the model/);
  }, 600_000);

  // The AnTT spec gate: Spec.antt holds the approved statements as holes; the gate
  // accepts them with --allow-holes, requires every theorem in <lib>.Spec, and the
  // approved signature is the antt-reported type of the declaration.
  it("spec gate: holed Spec module accepted with allowHoles; requiredModule and signature enforced", async () => {
    const specRoot = path.join(dir, "spec-formal");
    const srcDir = path.join(specRoot, "src");
    await mkdir(srcDir, { recursive: true });
    const SIG = "(n : ℕ) → n ≤ n + 1";
    const specSource = (sig: string) =>
      `from Prim.Native.Nat use ℕ, ◌≤◌, ◌+◌\n\npub spec-bound : ${sig}\nspec-bound n = ?proof\n`;
    const libFile = path.join(srcDir, "Lib.antt");
    const specFile = path.join(srcDir, "Spec.antt");
    const otherFile = path.join(srcDir, "Other.antt");
    await writeFile(libFile, "pub mod Spec\n", "utf8");
    await writeFile(specFile, specSource(SIG), "utf8");
    const specCfg: AnttConfig = { ...cfg, cacheDir: path.join(dir, "spec-cache") };
    const prop = initialPropertyStates(
      normalizeFormalProperties([
        {
          id: "FP-1",
          statement: "n ≤ n + 1 for every n",
          theorem: "spec-bound",
          signature: SIG,
          requiredModule: "model.Spec",
          requirementIds: ["REQ-1"],
        },
      ]),
      FORMAL_LIBRARY_NAME,
    )[0]!;
    expect(prop.qualifiedName).toBe("model.Spec.spec-bound");

    // Without allowHoles the holes refuse the project.
    const strict = await verifyFormalProject({ cfg: specCfg, root: specRoot, libraryName: FORMAL_LIBRARY_NAME, properties: [prop] });
    expect(strict.ok).toBe(false);

    const res = await verifyFormalProject({ cfg: specCfg, root: specRoot, libraryName: FORMAL_LIBRARY_NAME, properties: [prop], allowHoles: true });
    expect(res.ok).toBe(true);
    expect(res.holes).toBe(1);
    expect(res.properties[0]).toMatchObject({ propertyId: "FP-1", qualifiedName: "model.Spec.spec-bound", status: "proved" });

    // antt type refuses the holed declaration; theoremSignature falls back to the source signature.
    expect(await theoremSignature({ cfg: specCfg, root: specRoot, libraryName: FORMAL_LIBRARY_NAME, qualifiedName: "model.Spec.spec-bound" })).toBe(SIG);

    // The prover moves the theorem out of Spec → missing.
    await writeFile(libFile, "pub mod Spec\npub mod Other\n", "utf8");
    await writeFile(otherFile, specSource(SIG), "utf8");
    await writeFile(specFile, "-- moved\n", "utf8");
    const moved = await verifyFormalProject({ cfg: specCfg, root: specRoot, libraryName: FORMAL_LIBRARY_NAME, properties: [prop], allowHoles: true });
    expect(moved.ok).toBe(false);
    expect(moved.properties[0]?.status).toBe("missing");

    // A changed signature is refused.
    await writeFile(libFile, "pub mod Spec\n", "utf8");
    await writeFile(specFile, specSource("(n : ℕ) → n ≤ n"), "utf8");
    await rm(otherFile, { force: true });
    const changed = await verifyFormalProject({ cfg: specCfg, root: specRoot, libraryName: FORMAL_LIBRARY_NAME, properties: [prop], allowHoles: true });
    expect(changed.ok).toBe(false);
    expect(changed.properties[0]?.status).toBe("tampered");
  }, 600_000);

  it("serves the agent tool inside the formal folder only", async () => {
    const ok = await runAnttForAgent({ cfg, root, command: "type", target: "model.Pipeline.lag-bound" });
    expect(ok.outcome).toBe("accepted");
    expect(ok.text).toMatch(/reviewed \+ 2/);
    const nf = await runAnttForAgent({ cfg, root, command: "nf", target: "model.Pipeline.case-1" });
    expect(nf.text).toMatch(/record \{started = 3; reviewed = 1\}/);
    const outside = await runAnttForAgent({ cfg, root, command: "check", file: "/etc/passwd" });
    expect(outside.text).toMatch(/Refused/);
  }, 600_000);
});
