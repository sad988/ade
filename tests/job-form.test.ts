import { describe, expect, it } from "vitest";
import {
  buildSubmitJobInput,
  buildUpdateRunInput,
  canSubmitJobForm,
  eligibleDependencies,
  type JobFormState,
  PRIORITY_PRESETS,
  priorityLevel,
} from "../client/lib/job-form";
import { summary } from "./support/run-summary";

const form = (overrides: Partial<JobFormState> = {}): JobFormState => ({
  goal: "  Làm việc X  ",
  projectId: "proj-1",
  priority: 5,
  templateId: null,
  commitType: null,
  integrationTests: null,
  dependsOn: [],
  ...overrides,
});

describe("priority levels", () => {
  it("puts every number an agent may choose under one of the three levels", () => {
    expect([0, 1, 2, 3].map((priority) => priorityLevel(priority))).toEqual(Array(4).fill("low"));
    expect([4, 5, 6].map((priority) => priorityLevel(priority))).toEqual(Array(3).fill("medium"));
    expect([7, 8, 9].map((priority) => priorityLevel(priority))).toEqual(Array(3).fill("high"));
    expect(priorityLevel(undefined)).toBe("medium");
    for (const { key, priority } of PRIORITY_PRESETS) expect(priorityLevel(priority)).toBe(key);
  });
});

describe("eligibleDependencies", () => {
  it("leaves finished jobs out and puts those at work first", () => {
    const runs = [
      summary("done", "completed"),
      summary("bad", "failed"),
      summary("cxl", "canceled"),
      summary("q1", "queued"),
      summary("w1", "executing"),
      summary("g1", "awaiting_final_approval"),
      summary("d1", "debating"),
      summary("q2", "queued"),
    ];
    expect(eligibleDependencies(runs).map(({ id }) => id)).toEqual(["w1", "d1", "q1", "q2", "g1"]);
  });
});

describe("job form payloads", () => {
  it("canSubmitJobForm requires goal and project", () => {
    expect(canSubmitJobForm(form())).toBe(true);
    expect(canSubmitJobForm(form({ goal: "   " }))).toBe(false);
    expect(canSubmitJobForm(form({ projectId: null }))).toBe(false);
  });

  it("buildSubmitJobInput omits optional fields when unset", () => {
    const payload = buildSubmitJobInput(form({ goal: "  Mục tiêu nhiều\n dòng  " }));
    expect(payload).toEqual({
      goal: "Mục tiêu nhiều\n dòng",
      title: "Mục tiêu nhiều",
      projectId: "proj-1",
      priority: 5,
      knowledgePaths: [],
      source: "ui",
    });
    expect(payload).not.toHaveProperty("template");
    expect(payload).not.toHaveProperty("commitType");
    expect(payload).not.toHaveProperty("dependsOn");
    expect(payload).not.toHaveProperty("configOverrides");
  });

  it("buildSubmitJobInput includes fields only when set", () => {
    const payload = buildSubmitJobInput(
      form({
        templateId: "tpl-1",
        commitType: "fix",
        integrationTests: false,
        dependsOn: ["r1", "r2"],
        priority: 8,
      }),
    );
    expect(payload.template).toBe("tpl-1");
    expect(payload.commitType).toBe("fix");
    // An explicit "no" also overrides a template that says yes.
    expect(payload.configOverrides).toEqual({ integrationTests: false });
    expect(payload.dependsOn).toEqual(["r1", "r2"]);
    expect(payload.priority).toBe(8);
  });

  it("keeps the exact priority of a waiting job until a level is picked", () => {
    expect(buildUpdateRunInput({ id: "run-1", title: "Cũ" }, form({ priority: 7 }))).toEqual({
      runId: "run-1",
      goal: "Làm việc X",
      title: "Làm việc X",
      priority: 7,
    });
  });
});
