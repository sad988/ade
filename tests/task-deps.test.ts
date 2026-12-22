import { describe, expect, it } from "vitest";
import { mayStartTask, type TaskDependencyState } from "../server/debate-engine";

// FP-7 `model.InRunModel.in-run-start-rule`: over dependency states
// (status : ℕ with completed / failed; formal : Bool), a task may start iff
// every dependency completed or failed as a formal task.
describe("mayStartTask", () => {
  it("is true for an empty dependency list and when every dependency completed", () => {
    expect(mayStartTask([])).toBe(true);
    expect(
      mayStartTask([
        { status: "completed" },
        { status: "completed", formal: false },
      ]),
    ).toBe(true);
  });

  it("is false when a code dependency failed, and true when a formal one did (item 12)", () => {
    expect(mayStartTask([{ status: "failed" }])).toBe(false);
    expect(mayStartTask([{ status: "failed", formal: false }])).toBe(false);
    expect(mayStartTask([{ status: "failed", formal: true }])).toBe(true);
    expect(
      mayStartTask([
        { status: "completed" },
        { status: "failed", formal: true },
      ]),
    ).toBe(true);
  });

  it("is false for unfinished or skipped dependencies", () => {
    for (const status of ["pending", "creating_worktree", "executing", "reviewing", "fixing", "skipped"]) {
      expect(mayStartTask([{ status }]), status).toBe(false);
      expect(mayStartTask([{ status: "completed" }, { status }]), status).toBe(false);
    }
  });

  it("FP-7: agrees with in-run-start-rule on exhaustive dependency states", () => {
    // The model's Dep: status 2 = completed, 3 = failed; okDep d =
    // d.status = 2 ∨ (d.status = 3 ∧ d.formal). Every other status never
    // satisfies the rule. Exhaustive over all lists up to length 4.
    const atom = (status: string, formal: boolean): TaskDependencyState => ({ status, formal });
    const states: TaskDependencyState[] = [
      atom("completed", false),
      atom("completed", true),
      atom("failed", false),
      atom("failed", true),
      atom("pending", false),
      atom("pending", true),
      atom("skipped", false),
      atom("skipped", true),
      atom("executing", false),
      atom("executing", true),
      atom("reviewing", false),
      atom("reviewing", true),
      atom("fixing", false),
      atom("fixing", true),
      atom("creating_worktree", false),
      atom("creating_worktree", true),
    ];
    const okDep = (d: TaskDependencyState) => d.status === "completed" || (d.status === "failed" && d.formal === true);
    // model side of the proved statement: mayStart ⇒ ∀d. formal d ∨ completed d
    const modelMayStart = (deps: TaskDependencyState[]) => deps.every(okDep);
    const modelImplied = (deps: TaskDependencyState[]) =>
      deps.every((d) => d.formal === true || d.status === "completed");

    let checked = 0;
    const walk = (deps: TaskDependencyState[], depth: number) => {
      checked += 1;
      const start = mayStartTask(deps);
      // Direction 1: mayStartTask ⇒ every non-formal dep completed.
      if (start) expect(modelImplied(deps), JSON.stringify(deps)).toBe(true);
      // Direction 2: all deps okDep ⇒ mayStartTask.
      if (deps.every(okDep)) expect(start, JSON.stringify(deps)).toBe(true);
      // The code rule and the model rule coincide on every list.
      expect(start, JSON.stringify(deps)).toBe(modelMayStart(deps));
      if (depth === 0) return;
      for (const s of states) walk([...deps, s], depth - 1);
    };
    walk([], 4);
    expect(checked).toBe((states.length ** 5 - 1) / (states.length - 1));
  });
});
