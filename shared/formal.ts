import { z } from "zod";

/**
 * Formal verification (direction B): AnTT proves properties of a *model* of the
 * algorithm/spec, and the real code is tied to that model by review, property
 * tests, or differential tests. A proof never says the real code is correct.
 */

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
  allowedAxioms: z.array(z.string()).default([]),
  nativeExtensions: z.array(z.string()).default([]),
  properties: z.array(FormalPropertyStateSchema).default([]),
  /** sha256 of the property list (statement + theorem + signature) when the contract was locked. */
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
