import { z } from "zod";

/**
 * Formal verification (direction B): AnTT proves properties of a *model* of the
 * algorithm/spec, and the real code is tied to that model by review, property
 * tests, or differential tests. A proof never says the real code is correct.
 */

export const FORMAL_THREAD_ID = "thread-formal";
export const FORMAL_TASK_ID = "formal-model";
export const MAX_FORMAL_PROPERTIES = 16;

export const VerificationModeSchema = z.enum(["off", "antt"]);
export type VerificationMode = z.infer<typeof VerificationModeSchema>;

/** Strength of the bridge between a proved model property and the real code, weakest first. */
export const ConformanceLevelSchema = z.enum([
  "none",
  "reviewed",
  "property_tested",
  "differential_tested",
]);
export type ConformanceLevel = z.infer<typeof ConformanceLevelSchema>;

/** Highest conformance level ADE should try to reach for a run. */
export const ConformanceModeSchema = z.enum(["review", "property_tests", "differential"]);
export type ConformanceMode = z.infer<typeof ConformanceModeSchema>;

export const CONFORMANCE_RANK: Record<ConformanceLevel, number> = {
  none: 0,
  reviewed: 1,
  property_tested: 2,
  differential_tested: 3,
};

export function maxConformance(a: ConformanceLevel, b: ConformanceLevel): ConformanceLevel {
  return CONFORMANCE_RANK[a] >= CONFORMANCE_RANK[b] ? a : b;
}

/** A property agreed in the debate: what must be proved about the model. */
export const FormalPropertySchema = z.object({
  /** Stable id, e.g. `FP-1`. */
  id: z.string(),
  /** The property in natural language (what the human approves). */
  statement: z.string(),
  /** Short theorem name inside the model library, e.g. `lag-bound`. */
  theorem: z.string(),
  /** Draft AnTT signature (type after the colon) agreed in the debate; optional. */
  signature: z.string().optional(),
  /**
   * Module the theorem must live in (e.g. `model.Spec` for spec-gate properties). When set,
   * `locateTheorem` only accepts a declaration inside this module.
   */
  requiredModule: z.string().optional(),
  /** Spec requirement ids this property formalizes. */
  requirementIds: z.array(z.string()).default([]),
  /** Functions/modules in the real code that the model describes. */
  codeRefs: z.array(z.string()).default([]),
});
export type FormalProperty = z.infer<typeof FormalPropertySchema>;

export const ProofStatusSchema = z.enum([
  "pending",
  "proved",
  "failed",
  "missing",
  "tampered",
]);
export type ProofStatus = z.infer<typeof ProofStatusSchema>;

export const KernelRecheckSchema = z.enum(["not_run", "passed", "failed", "unavailable"]);
export type KernelRecheck = z.infer<typeof KernelRecheckSchema>;

export const FormalPropertyStateSchema = FormalPropertySchema.extend({
  /** Fully qualified name the checker knows, e.g. `model.lag-bound`. */
  qualifiedName: z.string(),
  status: ProofStatusSchema,
  /** `antt type` output captured when the proof first passed (the locked statement). */
  lockedType: z.string().optional(),
  /** sha256 of the normalized locked type. */
  lockedHash: z.string().optional(),
  lockedAt: z.string().optional(),
  /** `antt print --standalone` of the theorem (its end), captured at the final gate. */
  standalonePrint: z.string().optional(),
  /** `antt-core --show` output (statement, what it rests on, axioms), captured at the final gate. */
  kernelOutput: z.string().optional(),
  kernelRecheck: KernelRecheckSchema.default("not_run"),
  conformance: ConformanceLevelSchema.default("none"),
  conformanceEvidence: z.array(z.string()).default([]),
  lastError: z.string().optional(),
});
export type FormalPropertyState = z.infer<typeof FormalPropertyStateSchema>;

export const AnttOutcomeSchema = z.enum([
  "accepted",
  "refused",
  "usage",
  "limit",
  "timeout",
  "unavailable",
]);
export type AnttOutcome = z.infer<typeof AnttOutcomeSchema>;

export const FormalCheckRecordSchema = z.object({
  at: z.string(),
  kind: z.enum(["proof", "recheck", "final"]),
  ok: z.boolean(),
  outcome: AnttOutcomeSchema,
  verdict: z.string().optional(),
  durationMs: z.number().int().nonnegative(),
  holes: z.number().int().nonnegative().default(0),
  axioms: z.array(z.string()).default([]),
  issues: z.array(z.string()).default([]),
  freshCache: z.boolean().default(false),
});
export type FormalCheckRecord = z.infer<typeof FormalCheckRecordSchema>;

export const FormalStateSchema = z.object({
  /** Absolute path of the AnTT project folder (holds `antt-project.json`). */
  root: z.string(),
  /** Library name in `antt-project.json`; theorems are `<libraryName>.<theorem>`. */
  libraryName: z.string(),
  conformanceMode: ConformanceModeSchema,
  allowedAxioms: z.array(z.string()).default([]),
  nativeExtensions: z.array(z.string()).default([]),
  properties: z.array(FormalPropertyStateSchema).default([]),
  /** sha256 of the approved property list (statement + theorem + signature); set at the plan gate. */
  approvedHash: z.string().optional(),
  approvedAt: z.string().optional(),
  proofAttempts: z.number().int().nonnegative().default(0),
  /**
   * sha256 of every file under `<root>/src` when the proof gate last accepted the model. Later
   * checks compare against it, so a change to any definition a statement mentions (not only to
   * the statement text) is caught.
   */
  modelHash: z.string().optional(),
  modelLockedAt: z.string().optional(),
  checks: z.array(FormalCheckRecordSchema).default([]),
});
export type FormalState = z.infer<typeof FormalStateSchema>;

/** Conformance manifest a code task writes at `<cwd>/<formalDir>/conformance/<taskId>.json`. */
export const ConformanceManifestSchema = z.object({
  /** argv (no shell) that runs the property tests; exit 0 = pass. */
  testCommand: z.array(z.string()).min(1).optional(),
  properties: z
    .record(
      z.string(),
      z.object({
        codeRefs: z.array(z.string()).default([]),
        propertyTests: z.array(z.string()).default([]),
        /** caseId -> argv printing the implementation's result for that case. */
        differential: z.record(z.string(), z.array(z.string()).min(1)).default({}),
      }),
    )
    .default({}),
});
export type ConformanceManifest = z.infer<typeof ConformanceManifestSchema>;

/** Differential cases the prover declares at `<formalRoot>/conformance-cases.json`. */
export const ConformanceCaseSchema = z.object({
  id: z.string().min(1),
  propertyId: z.string().min(1),
  /** Fully qualified model definition whose normal form is the expected result. */
  modelDef: z.string().min(1),
  /** The input in words/JSON, shown to the implementer. */
  input: z.string().default(""),
});
export type ConformanceCase = z.infer<typeof ConformanceCaseSchema>;

export const ConformanceCasesFileSchema = z.object({
  cases: z.array(ConformanceCaseSchema).default([]),
});

/** Normalize a theorem name to the identifier shape AnTT accepts in ADE-managed models. */
export function normalizeTheoremName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/^.*\./, "")
    .replace(/[^A-Za-z0-9_'-]+/g, "-")
    .replace(/^[-0-9']+|-+$/g, "");
  return cleaned || fallback;
}

/** Collapse whitespace so cosmetic edits do not change a statement's identity. */
export function normalizeStatementText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** One-line traceability rows for gate summaries and the UI. */
export interface TraceabilityRow {
  requirementIds: string[];
  propertyId: string;
  theorem: string;
  proof: ProofStatus;
  kernel: KernelRecheck;
  conformance: ConformanceLevel;
}

export function traceabilityRows(state: Pick<FormalState, "properties">): TraceabilityRow[] {
  return state.properties.map((p) => ({
    requirementIds: p.requirementIds,
    propertyId: p.id,
    theorem: p.qualifiedName,
    proof: p.status,
    kernel: p.kernelRecheck,
    conformance: p.conformance,
  }));
}

const CONFORMANCE_LABEL: Record<ConformanceLevel, string> = {
  none: "chưa có (chỉ mô hình)",
  reviewed: "LLM đã đánh giá",
  property_tested: "đạt kiểm thử thuộc tính",
  differential_tested: "đạt kiểm thử vi sai",
};

export function conformanceLabel(level: ConformanceLevel): string {
  return CONFORMANCE_LABEL[level];
}

/** Markdown traceability table: Requirement → Property → Theorem → Proof → Kernel → Conformance. */
export function formatTraceabilityTable(state: Pick<FormalState, "properties">): string {
  const rows = traceabilityRows(state);
  if (rows.length === 0) return "";
  const lines = [
    "| Yêu cầu | Thuộc tính | Định lý | Chứng minh | Kernel kiểm lại | Độ khớp mã |",
    "|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.requirementIds.join(", ") || "—"} | ${r.propertyId} | \`${r.theorem}\` | ${r.proof} | ${r.kernel} | ${conformanceLabel(r.conformance)} |`,
    ),
  ];
  return lines.join("\n");
}
