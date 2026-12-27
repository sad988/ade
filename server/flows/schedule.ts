/** Decides what each flow may do next. Pure: it reads the board and changes nothing. */
import type { WorkspaceTaskPlan } from "../../shared/contracts";
import { type FlowBoard, type FlowPhase, type FlowState, MAX_BATCH_FLOWS, MIN_BATCH_FLOWS } from "../../shared/flows";
import { type FileOwner, tasksConflict } from "./workspace/files";

export type Plans = ReadonlyMap<string, WorkspaceTaskPlan>;

const LOCKED: readonly FlowPhase[] = ["ready", "coding", "queued", "testing", "checking", "passed"];
const CODED: readonly FlowPhase[] = ["queued", "testing", "checking", "passed"];
/** Its files are being changed, tested or checked. */
const IN_CODE: readonly FlowPhase[] = ["coding", "queued", "testing", "checking"];

/** Others may build on its contract. */
export const isLocked = (flow: FlowState): boolean => LOCKED.includes(flow.phase) && !flow.recall;
/** Its code is complete, so what uses it can compile. */
export const isCoded = (flow: FlowState): boolean => CODED.includes(flow.phase);

/** The files a flow edits: those of its contract, before that those of the plan. */
export function ownerOf(flow: FlowState, plans: Plans): FileOwner {
  const plan = plans.get(flow.id)!;
  return { targetCwd: plan.targetCwd, files: flow.contract?.files ?? plan.files };
}

/** Flows of `flow.dependsOn` that are on the board; one left out at the plan gate holds nobody back. */
export function dependencies(flow: FlowState, board: FlowBoard, plans: Plans): FlowState[] {
  const ids = plans.get(flow.id)?.dependsOn ?? [];
  return board.flows.filter((other) => ids.includes(other.id));
}

export function dependents(id: string, board: FlowBoard, plans: Plans): FlowState[] {
  return board.flows.filter((other) => plans.get(other.id)?.dependsOn.includes(id));
}

/** Everything that builds on one of `ids`, directly or not. */
export function allDependents(ids: readonly string[], board: FlowBoard, plans: Plans): Set<string> {
  const found = new Set<string>();
  const queue = [...ids];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const flow of dependents(id, board, plans)) {
      if (found.has(flow.id)) continue;
      found.add(flow.id);
      queue.push(flow.id);
    }
  }
  return found;
}

/** Everything a flow builds on, directly or not, that has no complete code yet. */
function uncodedBase(flow: FlowState, board: FlowBoard, plans: Plans): FlowState[] {
  return board.flows.filter((other) => !isCoded(other) && allDependents([other.id], board, plans).has(flow.id));
}

/** The Critic compares a draft with the contracts it builds on, so those come first. */
export function mayReview(flow: FlowState, board: FlowBoard, plans: Plans): boolean {
  return flow.phase === "reviewing" && dependencies(flow, board, plans).every(isLocked);
}

/**
 * A flow is coded against the contracts it builds on, also before their code exists. Not so when both change a file, when its
 * code was put aside already, or when nothing can be put aside: it would hold up the very flow it waits for.
 */
function mayStartCode(flow: FlowState, board: FlowBoard, plans: Plans): boolean {
  const base = uncodedBase(flow, board, plans);
  if (base.length === 0) return true;
  if (!board.checkpoints || flow.patches.length > 0) return false;
  return !base.some((other) => tasksConflict(ownerOf(flow, plans), ownerOf(other, plans)));
}

/** Flows that may start coding now, the ones most others wait for first. No two of them share a file. */
export function flowsToCode(board: FlowBoard, plans: Plans): FlowState[] {
  if (!board.setupDone) return [];
  const busy = board.flows.filter((flow) => flow.holdsFiles || flow.phase === "coding");
  const waiting = (flow: FlowState) => allDependents([flow.id], board, plans).size;
  const chosen: FlowState[] = [];
  const ready = board.flows.filter((flow) => flow.phase === "ready").sort((a, b) => waiting(b) - waiting(a));
  for (const flow of ready) {
    if (!mayStartCode(flow, board, plans)) continue;
    // Two flows can hold the same file when code cannot be put aside. One that is back in its debate, or waits to be coded, does not
    // keep the other from going on.
    const idle = (other: FlowState) => flow.holdsFiles && !IN_CODE.includes(other.phase);
    const others = [...busy.filter((other) => !idle(other)), ...chosen].filter((other) => other.id !== flow.id);
    if (others.some((other) => tasksConflict(ownerOf(flow, plans), ownerOf(other, plans)))) continue;
    chosen.push(flow);
  }
  return chosen;
}

/**
 * Coded flows whose code must be put aside: it cannot work before the code it builds on, and until then it breaks the tests of
 * others or holds a file another flow needs now. Waiting instead can be waiting in a circle.
 */
export function flowsToRelease(board: FlowBoard, plans: Plans): FlowState[] {
  if (!board.checkpoints) return [];
  return board.flows.filter((flow) => {
    if (flow.phase !== "queued" || !flow.holdsFiles) return false;
    if (uncodedBase(flow, board, plans).length === 0) return false;
    return board.flows.some(
      (other) =>
        (other.phase === "queued" && other.blockedBy.includes(flow.id)) ||
        (other.phase === "ready" && mayStartCode(other, board, plans) && tasksConflict(ownerOf(flow, plans), ownerOf(other, plans))),
    );
  });
}

/** A flow is checked once no flow it builds on is still being checked: that one may yet go back, and this flow would be judged on its code. */
export function mayCheck(flow: FlowState, board: FlowBoard, plans: Plans): boolean {
  return !board.flows.some((base) => base.id !== flow.id && base.phase === "checking" && allDependents([base.id], board, plans).has(flow.id));
}

/** A base that is being checked or has passed, and is recalled or has weak tests, may still go back: what builds on it waits. */
function shakyBase(flow: FlowState, board: FlowBoard, plans: Plans): boolean {
  return board.flows.some(
    (base) =>
      (base.phase === "checking" || base.phase === "passed") &&
      (Boolean(base.recall) || base.weakTests.length > 0) &&
      allDependents([base.id], board, plans).has(flow.id),
  );
}

/** Flows for the next test run: 2 or 3 that are coded, or a single one when nobody is coding. */
export function nextBatch(board: FlowBoard, plans: Plans): FlowState[] {
  if (board.flows.some((flow) => flow.phase === "testing")) return [];
  const mayTest = (flow: FlowState, asked: readonly FlowState[] = []): boolean => {
    if (flow.phase !== "queued" || uncodedBase(flow, board, plans).length > 0 || shakyBase(flow, board, plans)) return false;
    const seen = [...asked, flow];
    // Code that broke an earlier run is out of the way once it was put aside, passed, or can be judged itself.
    return board.flows.every((other) => !flow.blockedBy.includes(other.id) || !other.holdsFiles || seen.includes(other) || mayTest(other, seen));
  };
  const testable = board.flows
    .filter((flow) => mayTest(flow))
    .sort((a, b) => a.since.localeCompare(b.since));
  if (testable.length >= MIN_BATCH_FLOWS) return testable.slice(0, MAX_BATCH_FLOWS);
  const coding = board.flows.some((flow) => flow.phase === "coding") || flowsToCode(board, plans).length > 0;
  return coding ? [] : testable;
}

/** Ids of flows that wait for each other in a circle. */
export function dependencyCycle(tasks: readonly Pick<WorkspaceTaskPlan, "id" | "dependsOn">[]): string[] {
  const ids = new Set(tasks.map((task) => task.id));
  let left = [...tasks];
  for (;;) {
    const open = new Set(left.map((task) => task.id));
    const next = left.filter((task) => task.dependsOn.some((dep) => ids.has(dep) && open.has(dep)));
    if (next.length === left.length) return left.map((task) => task.id);
    left = next;
  }
}
