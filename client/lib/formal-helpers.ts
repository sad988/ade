import type {
  ConformanceLevel,
  FormalPropertyState,
  FormalState,
  ProofStatus,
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

export function conformanceTone(level: ConformanceLevel): FormalTone {
  return level === "none" ? "neutral" : "success";
}

export interface FormalOverview {
  proved: number;
  total: number;
  kernelPassed: number;
  /** Properties whose contract tests passed on the real code. */
  tested: number;
  label: string;
  tone: FormalTone;
}

/** One-glance state of a run's proofs and their tie to the code. */
export function formalOverview(formal: Pick<FormalState, "properties">): FormalOverview {
  const total = formal.properties.length;
  const proved = formal.properties.filter((p) => p.status === "proved").length;
  const kernelPassed = formal.properties.filter((p) => p.kernelRecheck === "passed").length;
  const tested = formal.properties.filter((p) => p.conformance !== "none").length;
  const broken = formal.properties.some((p) => p.status === "failed" || p.status === "missing" || p.status === "tampered");
  const tone: FormalTone = broken ? "danger" : proved === total && tested === total ? "success" : proved === total ? "warning" : "accent";
  return { proved, total, kernelPassed, tested, label: `${proved}/${total} đã chứng minh`, tone };
}
