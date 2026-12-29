/** When the unit tests of the whole job run before the final tests (C1, C3). Pure: it reads the board and writes nothing. */
import { EARLY_UNIT_FLOWS, type FlowBoard, type FlowCheckStep, type FlowState } from "../../../shared/flows";
import { slowTest } from "../workspace/test-kinds";

/** Passed, and nobody recalls it. The same meaning everywhere a flow counts as passed. */
const isPassed = (flow: FlowState): boolean => flow.phase === "passed" && !flow.recall;

/**
 * Passed flows that no early run has seen since they last passed. A run has seen a flow when it lists the flow and started at or after the flow's `since`.
 * Skipped runs count too, so that a plan which cannot run is not tried again at every step.
 */
export function newlyPassed(board: FlowBoard, runs: FlowBoard["earlyTests"] = board.earlyTests): string[] {
  return board.flows
    .filter((flow) => isPassed(flow) && !runs.some((run) => run.flowIds.includes(flow.id) && Date.parse(run.startedAt) >= Date.parse(flow.since)))
    .map(({ id }) => id);
}

/**
 * The unit steps of an early run and the passed flows it covers, or null when no run starts now.
 * A `running` run blocks the next one. A run that a restart cut short stays `running`: the caller must end it, or it blocks every later run.
 */
export function earlyPlan(board: FlowBoard): { steps: FlowCheckStep[]; flowIds: string[] } | null {
  if (!board.checkpoints) return null;
  if (board.earlyTests.some((run) => run.status === "running")) return null;
  if (newlyPassed(board).length < EARLY_UNIT_FLOWS) return null;
  if (board.flows.every(isPassed)) return null;
  const steps = board.checks.final.filter((step) => step.kind === "unit" && slowTest(step.argv) === null);
  if (steps.length === 0) return null;
  return { steps, flowIds: board.flows.filter(isPassed).map(({ id }) => id) };
}
