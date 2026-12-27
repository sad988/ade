/**
 * Payoff: a deterministic score per flow, computed only from recorded facts — never by an LLM.
 * It does not decide pass/fail (the tests do); it decides how a result is read and how the
 * system escalates. Weights reward a clean first pass and punish loops, unguarded bugs and
 * unfinished formal properties.
 */
import type { FlowBoard, FlowState } from "../shared/flows";

export interface PayoffPart {
  id: string;
  text: string;
  points: number;
}

export interface Payoff {
  value: number;
  parts: PayoffPart[];
}

export const PAYOFF = {
  /** Contract tests passed. */
  contractPass: 40,
  /** Per send-back into the flow's own debate. */
  perReturn: -10,
  /** Per bug fixed with a test that keeps it from coming back (capped). */
  guardedBug: 2,
  guardedBugCap: 10,
  /** Per bug fixed without a test of its own. */
  unguardedBug: -3,
  /** Changed files no flow owns: work outside every contract. */
  strayFile: -30,
  /** A pre-existing test lost assertions: the referee was weakened to pass. */
  weakenedTest: -30,
  /** Every agreed formal property reached property/differential test conformance. */
  formalTested: 10,
  /** The whole job's final tests and quality gates passed. */
  finalPass: 20,
} as const;

const tested = (conformance: string): boolean => conformance === "property_tested" || conformance === "differential_tested";

/**
 * The score of a flow from what the board recorded. `finalGreen` adds the final-tests bonus;
 * it is set when the job's final tests last passed, so a flow that passes again keeps it.
 */
export function flowPayoff(flow: FlowState, options: { finalGreen?: boolean } = {}): Payoff {
  const parts: PayoffPart[] = [];
  if (flow.phase === "passed" || flow.score) parts.push({ id: "contract-pass", text: "Test contract đạt", points: PAYOFF.contractPass });
  const returns = flow.pastReturns + flow.returns;
  if (returns > 0) parts.push({ id: "returns", text: `Quay lại tranh luận ${returns} lần`, points: PAYOFF.perReturn * returns });
  const guarded = flow.bugs.filter((bug) => bug.fixedAt && bug.tests.length > 0).length;
  if (guarded > 0) parts.push({ id: "guarded-bugs", text: `${guarded} lỗi có test giữ lại`, points: Math.min(PAYOFF.guardedBugCap, guarded * PAYOFF.guardedBug) });
  const unguarded = flow.bugs.filter((bug) => bug.fixedAt && bug.tests.length === 0).length;
  if (unguarded > 0) parts.push({ id: "unguarded-bugs", text: `${unguarded} lỗi không có test riêng`, points: unguarded * PAYOFF.unguardedBug });
  if (flow.strayFiles.length > 0) {
    parts.push({ id: "stray-files", text: `Sửa ${flow.strayFiles.length} file ngoài mọi contract`, points: flow.strayFiles.length * PAYOFF.strayFile });
  }
  if (flow.weakenedTests.length > 0) {
    parts.push({ id: "weakened-tests", text: `Làm yếu ${flow.weakenedTests.length} test đã có`, points: flow.weakenedTests.length * PAYOFF.weakenedTest });
  }
  const properties = flow.formal?.properties ?? [];
  if (properties.length > 0 && properties.every((property) => tested(property.conformance))) {
    parts.push({ id: "formal", text: `${properties.length} tính chất hình thức được kiểm chứng`, points: PAYOFF.formalTested });
  }
  if (options.finalGreen) parts.push({ id: "final", text: "Test cuối và quality gates đạt", points: PAYOFF.finalPass });
  const value = Math.max(0, Math.min(100, parts.reduce((sum, part) => sum + part.points, 0)));
  return { value, parts };
}

/** The score to store on a flow: the computed one, keeping the final bonus while it still holds. */
export function flowPayoffNow(flow: FlowState, board: FlowBoard | undefined, at: string): NonNullable<FlowState["score"]> {
  const payoff = flowPayoff(flow, { finalGreen: board?.final?.status === "passed" });
  return { value: payoff.value, parts: payoff.parts, at };
}

/** Mean of the stored flow scores; undefined until at least one flow has one. */
export function boardPayoff(board: FlowBoard): number | undefined {
  const scores = board.flows.map((flow) => flow.score?.value).filter((value): value is number => value !== undefined);
  if (scores.length === 0) return undefined;
  return Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length);
}
