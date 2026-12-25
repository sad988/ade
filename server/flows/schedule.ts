/** Decides what each flow may do next. Pure: it reads the board and changes nothing. */
import type { WorkspaceTaskPlan } from "../../shared/contracts";
import { type FlowBoard, type FlowPhase, type FlowState, MAX_BATCH_FLOWS, MIN_BATCH_FLOWS } from "../../shared/flows";
import { type FileOwner, tasksConflict } from "./workspace/files";

export type Plans = ReadonlyMap<string, WorkspaceTaskPlan>;

const LOCKED: readonly FlowPhase[] = ["ready", "coding", "queued", "testing", "passed"];
const CODED: readonly FlowPhase[] = ["queued", "testing", "passed"];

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

/** The Critic compares a draft with the contracts it builds on, so those come first. */
export function mayReview(flow: FlowState, board: FlowBoard, plans: Plans): boolean {
  return flow.phase === "reviewing" && dependencies(flow, board, plans).every(isLocked);
}

/** Flows that may start coding now, the ones most others wait for first. No two of them share a file. */
export function flowsToCode(board: FlowBoard, plans: Plans): FlowState[] {
  if (!board.setupDone) return [];
  const busy = board.flows.filter((flow) => flow.holdsFiles || flow.phase === "coding");
  const waiting = (flow: FlowState) => allDependents([flow.id], board, plans).size;
  const chosen: FlowState[] = [];
  const ready = board.flows.filter((flow) => flow.phase === "ready").sort((a, b) => waiting(b) - waiting(a));
  for (const flow of ready) {
    const others = [...busy, ...chosen].filter((other) => other.id !== flow.id);
    if (others.some((other) => tasksConflict(ownerOf(flow, plans), ownerOf(other, plans)))) continue;
    chosen.push(flow);
  }
  return chosen;
}

/** Flows for the next test run: 2 or 3 that are coded, or a single one when nobody is coding. */
export function nextBatch(board: FlowBoard, plans: Plans): FlowState[] {
  if (board.flows.some((flow) => flow.phase === "testing")) return [];
  const byId = new Map(board.flows.map((flow) => [flow.id, flow]));
  const testable = board.flows
    .filter(
      (flow) =>
        flow.phase === "queued" &&
        dependencies(flow, board, plans).every(isCoded) &&
        flow.blockedBy.every((id) => !byId.has(id) || isCoded(byId.get(id)!)),
    )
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
