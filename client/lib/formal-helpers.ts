import {
  CONFORMANCE_RANK,
  type ConformanceLevel,
  type ConformanceMode,
  type FormalPropertyState,
  type FormalState,
  type ProofStatus,
} from "../../shared/formal";

export type FormalTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function proofStatusTone(status: ProofStatus): FormalTone {
  switch (status) {
    case "proved":
      return "success";
    case "pending":
      return "accent";
    case "failed":
    case "missing":
    case "tampered":
      return "danger";
    default:
      return "neutral";
  }
}

export function kernelTone(kernel: FormalPropertyState["kernelRecheck"]): FormalTone {
  if (kernel === "passed") return "success";
  if (kernel === "failed") return "danger";
  if (kernel === "unavailable") return "warning";
  return "neutral";
}

/** The conformance level a property should reach for the run's target mode. */
export function targetLevel(mode: ConformanceMode): ConformanceLevel {
  if (mode === "review") return "reviewed";
  if (mode === "property_tests") return "property_tested";
  return "differential_tested";
}

export function conformanceTone(level: ConformanceLevel, mode: ConformanceMode): FormalTone {
  if (level === "none") return "danger";
  return CONFORMANCE_RANK[level] >= CONFORMANCE_RANK[targetLevel(mode)] ? "success" : "warning";
}

export interface FormalOverview {
  proved: number;
  total: number;
  kernelPassed: number;
  atTarget: number;
  label: string;
  tone: FormalTone;
}

/** One-glance state of a run's proofs and their tie to the code. */
export function formalOverview(formal: Pick<FormalState, "properties" | "conformanceMode">): FormalOverview {
  const total = formal.properties.length;
  const proved = formal.properties.filter((p) => p.status === "proved").length;
  const kernelPassed = formal.properties.filter((p) => p.kernelRecheck === "passed").length;
  const target = targetLevel(formal.conformanceMode);
  const atTarget = formal.properties.filter((p) => CONFORMANCE_RANK[p.conformance] >= CONFORMANCE_RANK[target]).length;
  const broken = formal.properties.some((p) => p.status === "failed" || p.status === "missing" || p.status === "tampered");
  const tone: FormalTone = broken ? "danger" : proved === total && atTarget === total ? "success" : proved === total ? "warning" : "accent";
  return { proved, total, kernelPassed, atTarget, label: `${proved}/${total} đã chứng minh`, tone };
}
