import { describe, expect, it } from "vitest";
import {
  type FastReviewDeps,
  type FastReviewInput,
  type FastReviewIssue,
  type FastReviewTask,
  runFastReview,
} from "../server/engine/fast-review";

type Reply = string | Error | (() => string | Promise<string>);

const CWD = "/work/app";

const reply = (verdict: string, issues: unknown = [], summary = "Summary"): string =>
  `Done.\n<ade_review>${JSON.stringify({ verdict, summary, issues })}</ade_review>`;
const OK = reply("APPROVED");
const changes = (...issues: unknown[]): string => reply("CHANGES_REQUESTED", issues);

const task = (n: number, more: Partial<FastReviewTask> = {}, files = [`src/part${n}/`]): FastReviewTask => ({
  plan: {
    id: `task-${n}`,
    title: `Title ${n}`,
    description: `Description ${n}`,
    targetCwd: CWD,
    useWorktree: true,
    acceptanceCriteria: [`Criterion ${n}`],
    dependsOn: [],
    files,
  },
  completed: true,
  output: `Report ${n}`,
  ...more,
});

interface Script {
  reviews?: Reply[];
  /** By task id; each turn takes the next one. */
  fixes?: Record<string, Reply[]>;
  gates?: (string[] | Error)[];
  diff?: Error | { diffStat: string; diffFiles: string[] };
  deps?: Partial<FastReviewDeps>;
}

async function settle(value: Reply): Promise<string> {
  if (value instanceof Error) throw value;
  return typeof value === "string" ? value : value();
}

function setup(script: Script = {}, more: Partial<FastReviewInput> = {}) {
  const abort = new AbortController();
  const events: string[] = [];
  const logs: string[] = [];
  const states: { status: string; issues: string[] }[] = [];
  const reviews: { kind: string; prompt: string }[] = [];
  const fixes: { taskId: string; prompt: string }[] = [];
  const reviewReplies = [...(script.reviews ?? [])];
  const gateReplies = [...(script.gates ?? [])];
  const deps: FastReviewDeps = {
    log: (level, message) => logs.push(`${level}: ${message}`),
    onState: (status, issues) => {
      events.push(`state ${status}`);
      states.push({ status, issues });
    },
    review: async (kind, prompt) => {
      reviews.push({ kind, prompt });
      events.push(`${kind} start`);
      try {
        return await settle(reviewReplies.shift() ?? OK);
      } finally {
        events.push(`${kind} end`);
      }
    },
    fix: async (taskId, prompt) => {
      fixes.push({ taskId, prompt });
      events.push(`fix ${taskId} start`);
      try {
        return await settle(script.fixes?.[taskId]?.shift() ?? `Fixed by ${taskId}`);
      } finally {
        events.push(`fix ${taskId} end`);
      }
    },
    runGates: async () => {
      events.push("gates");
      const next = gateReplies.shift() ?? [];
      if (next instanceof Error) throw next;
      return next;
    },
    diff: async () => {
      if (script.diff instanceof Error) throw script.diff;
      return script.diff ?? { diffStat: " src/part1/a.ts | 2 +-", diffFiles: ["M src/part1/a.ts"] };
    },
    ...script.deps,
  };
  const input: FastReviewInput = {
    goal: "Ship the feature",
    planSummary: "Plan in short",
    spec: { title: "Spec", markdown: "- REQ-1: It works" },
    cwd: CWD,
    tasks: [task(1), task(2)],
    minorConcerns: [{ text: "Name it well" }],
    gateRunsTests: false,
    reviewEnabled: true,
    signal: abort.signal,
    ...more,
  };
  return { abort, events, logs, states, reviews, fixes, run: () => runFastReview(deps, input) };
}

const textsOf = (issues: readonly FastReviewIssue[]): string[] => issues.map((issue) => issue.text);
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A turn that stays open until the test ends it. */
function gated(text: string): { reply: () => Promise<string>; end: () => void } {
  let end = (): void => undefined;
  const open = new Promise<void>((resolve) => {
    end = resolve;
  });
  return { reply: () => open.then(() => text), end: () => end() };
}

describe("runFastReview: review", () => {
  it("approves a clean job after one review turn", async () => {
    const t = setup();
    expect(await t.run()).toEqual({ approved: true, openIssues: [], reviewText: OK });
    expect(t.states).toEqual([
      { status: "reviewing", issues: [] },
      { status: "approved", issues: [] },
    ]);
    expect(t.reviews.map((turn) => turn.kind)).toEqual(["review"]);
    expect(t.fixes).toEqual([]);
  });

  it("gives the reviewer everything it needs", async () => {
    const long = `START${"x".repeat(5000)}END`;
    const t = setup(
      { diff: { diffStat: "the stat", diffFiles: ["M src/part1/a.ts", "?? README.md"] } },
      { tasks: [task(1, { output: long }), task(2, { completed: false })] },
    );
    await t.run();
    const { prompt } = t.reviews[0]!;
    for (const part of [
      "Ship the feature",
      "REQ-1: It works",
      "Plan in short",
      "task-1: Title 1 (completed)",
      "task-2: Title 2 (NOT completed)",
      "Description 2",
      "Criterion 2",
      "src/part2/",
      "Report 2",
      "the stat",
      "- README.md",
      "Name it well",
      "the whole test suite",
      "<ade_review>",
    ]) {
      expect(prompt).toContain(part);
    }
    expect(prompt).not.toContain("- src/part1/a.ts");
    expect(prompt).toContain("END");
    expect(prompt).not.toContain("START");
  });

  it("leaves the full tests to the gate when the gate runs them", async () => {
    const t = setup({ reviews: [changes("a")] }, { gateRunsTests: true });
    await t.run();
    expect(t.reviews).toHaveLength(2);
    for (const { prompt } of t.reviews) expect(prompt).toContain("do not run the whole test suite");
  });

  it("runs the review and the gates at the same time, both times", async () => {
    const first = gated(changes("a"));
    const second = gated(OK);
    const t = setup({ reviews: [first.reply, second.reply] });
    const done = t.run();
    await tick();
    expect(t.events).toEqual(["state reviewing", "review start", "gates"]);
    first.end();
    await tick();
    expect(t.events.slice(-3)).toEqual(["state confirming", "confirm start", "gates"]);
    second.end();
    expect((await done).approved).toBe(true);
  });

  it("goes on without a diff and tells the reviewer to look itself", async () => {
    const t = setup({ diff: new Error("not a repo") });
    expect((await t.run()).approved).toBe(true);
    expect(t.reviews[0]!.prompt).toContain("could not read the diff");
    expect(t.logs.join("\n")).toContain("not a repo");
  });

  it("only runs the gates when reviews are off", async () => {
    const t = setup({ gates: [["lint failed"]] }, { reviewEnabled: false });
    expect(await t.run()).toEqual({ approved: false, openIssues: [{ text: "lint failed" }], reviewText: "" });
    expect(t.reviews).toEqual([]);
    expect(t.fixes).toEqual([]);
    expect(t.logs.join("\n")).toContain("Đánh giá đang tắt");
    expect(t.states.at(-1)).toEqual({ status: "changes_requested", issues: ["lint failed"] });
  });

  it("never approves with reviews off, even with green gates", async () => {
    expect(await setup({}, { reviewEnabled: false }).run()).toMatchObject({ approved: false, openIssues: [] });
  });
});

describe("runFastReview: reading the reply", () => {
  const fixTargets = async (first: string, tasks?: FastReviewTask[]) => {
    const t = setup({ reviews: [first] }, tasks ? { tasks } : {});
    const result = await t.run();
    return { t, result, targets: t.fixes.map((fix) => fix.taskId) };
  };

  it("sends an issue to its task and a plain, unknown or unfinished one to the last completed task", async () => {
    const { t, targets } = await fixTargets(
      changes({ taskId: "TASK-1", text: "own" }, "plain", { taskId: "task-9", text: "unknown" }, { taskId: "task-3", text: "unfinished" }),
      [task(1), task(2), task(3, { completed: false })],
    );
    expect(targets).toEqual(["task-1", "task-2"]);
    expect(t.fixes[0]!.prompt).toContain("own");
    expect(t.fixes[0]!.prompt).not.toContain("plain");
    for (const part of ["plain", "unknown", "task-9", "unfinished", "task-3"]) expect(t.fixes[1]!.prompt).toContain(part);
  });

  it("keeps issues in an unexpected shape", async () => {
    const { t } = await fixTargets(changes({ taskId: "task-1", description: "no text field" }, { file: "a.ts", line: 7, text: "wrong" }));
    expect(t.fixes[0]!.prompt).toContain("no text field");
    expect(t.fixes[1]!.prompt).toContain('wrong {"file":"a.ts","line":7}');
  });

  it("takes the summary as the issue when changes are requested without a list", async () => {
    const { t } = await fixTargets(reply("CHANGES_REQUESTED", [], "The API is never called"));
    expect(t.fixes[0]!.prompt).toContain("The API is never called");
  });

  it("does not approve an APPROVED reply that lists issues", async () => {
    const { t } = await fixTargets(reply("APPROVED", ["but this is broken"]));
    expect(t.fixes[0]!.prompt).toContain("but this is broken");
    expect(t.reviews.map((turn) => turn.kind)).toEqual(["review", "confirm"]);
  });

  it("reads the last block, not a draft before it", async () => {
    const { t } = await fixTargets(`${OK}\nWait.\n${changes("found late")}`);
    expect(t.fixes[0]!.prompt).toContain("found late");
  });

  it("reads a rejection without tags, also when it mentions APPROVED", async () => {
    const { result, t } = await fixTargets('Not APPROVED yet.\n{"verdict": "CHANGES_REQUESTED", "summary": "s", "issues": ["untagged bug"]}');
    expect(t.fixes[0]!.prompt).toContain("untagged bug");
    expect(result.approved).toBe(true);
  });

  it("reads an issue that quotes the reply format", async () => {
    const { t } = await fixTargets(changes("The parser breaks on <ade_review>x</ade_review> in a text"));
    expect(t.fixes[0]!.prompt).toContain("breaks on <ade_review>x</ade_review> in a text");
  });

  it("finds the owner in the form the prompts use, and any case", async () => {
    const { targets } = await fixTargets(changes("[Task-1] src/part1/a.ts:3 is wrong"));
    expect(targets).toEqual(["task-1"]);
  });

  it.each([["none"], ["None."], ["N/A"], ["No issues found"], [""], [null]])("does not take %j for an issue", async (issue) => {
    expect((await fixTargets(reply("APPROVED", [issue]))).result.approved).toBe(true);
  });

  it.each([
    ["prose", "All APPROVED from my side"],
    ["broken JSON", '<ade_review>{"verdict": "APPROVED", </ade_review>'],
    ["a draft approval before a broken block", `${OK}\n<ade_review>{"verdict": </ade_review>`],
    ["no verdict", '<ade_review>{"summary": "fine"}</ade_review>'],
  ])("asks once more for just the JSON after %s", async (_name, first) => {
    const t = setup({ reviews: [first, '{"verdict": "APPROVED", "summary": "ok", "issues": []}'] });
    expect((await t.run()).approved).toBe(true);
    expect(t.reviews.map((turn) => turn.kind)).toEqual(["review", "review"]);
    expect(t.reviews[1]!.prompt).toContain("could not be read");
    expect(t.reviews[1]!.prompt).not.toContain("Ship the feature");
  });

  it.each<[string, Reply]>([
    ["a failed turn", new Error("socket closed")],
    ["an empty reply", "  "],
  ])("repeats the whole request after %s", async (_name, first) => {
    const t = setup({ reviews: [first, OK] });
    expect((await t.run()).approved).toBe(true);
    expect(t.reviews[1]!.prompt).toContain("Ship the feature");
  });

  it.each<[string, Reply, string]>([
    ["unreadable", "src/a.ts:3 loses data", "loses data"],
    ["empty", "", "trống"],
    ["failed", new Error("quota"), "quota"],
  ])("leaves a review that stays %s open, without a fix turn", async (_name, answer, shown) => {
    const t = setup({ reviews: [answer, answer] });
    const result = await t.run();
    expect(result.approved).toBe(false);
    expect(result.openIssues).toHaveLength(1);
    expect(result.openIssues[0]!.text).toContain("Không đọc được kết quả đánh giá");
    expect(result.openIssues[0]!.text).toContain(shown);
    expect(t.reviews).toHaveLength(2);
    expect(t.fixes).toEqual([]);
    expect(t.states.at(-1)).toEqual({ status: "changes_requested", issues: textsOf(result.openIssues) });
  });

  it("still fixes gate issues after an unreadable review, but does not approve", async () => {
    const t = setup({ reviews: ["?", "?", OK], gates: [["lint failed"], []] });
    const result = await t.run();
    expect(t.fixes).toHaveLength(1);
    expect(t.fixes[0]!.prompt).not.toContain("Không đọc được");
    expect(t.reviews[2]!.prompt).toContain("Your first review could not be read");
    expect(result.approved).toBe(false);
    expect(textsOf(result.openIssues)).toEqual([expect.stringContaining("Không đọc được")]);
  });
});

describe("runFastReview: fixing", () => {
  it("runs owners in parallel, then everything else in one turn that knows their reports", async () => {
    const one = gated("task-1 needs src/shared.ts changed");
    const two = gated("done two");
    const t = setup({
      reviews: [changes({ taskId: "task-1", text: "bug one" }, { taskId: "task-2", text: "bug two" }, "cross bug", "other bug")],
      gates: [["lint failed"], []],
      fixes: { "task-1": [one.reply], "task-2": [two.reply] },
    });
    const done = t.run();
    await tick();
    expect(t.events.slice(-2)).toEqual(["fix task-1 start", "fix task-2 start"]);
    expect(t.fixes[0]!.prompt).toContain("Edit only your files: src/part1/");
    expect(t.states.at(-1)).toEqual({ status: "fixing", issues: ["bug one", "bug two", "cross bug", "other bug", "lint failed"] });
    one.end();
    await tick();
    expect(t.fixes).toHaveLength(2);
    two.end();

    expect((await done).approved).toBe(true);
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-1", "task-2", "task-2"]);
    for (const part of ["cross bug", "other bug", "lint failed", "needs src/shared.ts changed", "You may edit any file"]) {
      expect(t.fixes[2]!.prompt).toContain(part);
    }
    expect(t.states.map((state) => state.status)).toEqual(["reviewing", "fixing", "confirming", "approved"]);
  });

  it.each([
    ["OUTSIDE MY FILES: src/shared.ts: export the type", ["task-1", "task-2"]],
    ["OUTSIDE MY FILES: none", ["task-1"]],
  ])("has the change an owner asked for made afterwards: %s", async (report, targets) => {
    const t = setup({ reviews: [changes({ taskId: "task-1", text: "bug" })], fixes: { "task-1": [`Fixed.\n- ${report}`] } });
    await t.run();
    expect(t.fixes[0]!.prompt).toContain("OUTSIDE MY FILES:");
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(targets);
    if (targets.length > 1) expect(t.fixes[1]!.prompt).toContain("export the type");
  });

  it("does not let tasks that share a file fix at the same time", async () => {
    const one = gated("done");
    const t = setup(
      { reviews: [changes({ taskId: "task-1", text: "a" }, { taskId: "task-2", text: "b" })], fixes: { "task-1": [one.reply] } },
      { tasks: [task(1, {}, ["src/shared.ts"]), task(2, {}, ["src/shared.ts"])] },
    );
    const done = t.run();
    await tick();
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-1"]);
    one.end();
    await done;
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-1", "task-2"]);
  });

  it("logs a failed fix, goes on with the others and tells the reviewer", async () => {
    const t = setup({
      reviews: [changes({ taskId: "task-1", text: "a" }, { taskId: "task-2", text: "b" }, "c"), changes("a is still there")],
      fixes: { "task-1": [new Error("fixer crashed")] },
    });
    const result = await t.run();
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-1", "task-2", "task-2"]);
    expect(t.logs.join("\n")).toContain("fixer crashed");
    expect(t.reviews[1]!.prompt).toContain("THE TURN FAILED");
    expect(result).toMatchObject({ approved: false, openIssues: [{ text: "a is still there" }] });
  });

  it("sends gate issues of an approved review to the last completed task", async () => {
    const t = setup({ gates: [["lint failed"], []] }, { tasks: [task(1), task(2), task(3, { completed: false })] });
    const result = await t.run();
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-2"]);
    expect(textsOf(result.openIssues)).toEqual(["Task task-3 (Title 3) chưa hoàn thành."]);
  });

  it("keeps the issues open when no task is left to fix them", async () => {
    const t = setup({ reviews: [changes("broken")], gates: [["lint failed"]] }, { tasks: [task(1, { completed: false })] });
    const result = await t.run();
    expect(t.fixes).toEqual([]);
    expect(t.reviews).toHaveLength(1);
    expect(textsOf(result.openIssues)).toEqual(["broken", "lint failed", "Task task-1 (Title 1) chưa hoàn thành."]);
  });
});

describe("runFastReview: tasks and gates that block approval", () => {
  it("does not approve or fix for an unfinished task alone", async () => {
    const t = setup({}, { tasks: [task(1), task(2, { completed: false })] });
    const result = await t.run();
    expect(result).toMatchObject({ approved: false, openIssues: [{ text: "Task task-2 (Title 2) chưa hoàn thành." }] });
    expect(t.fixes).toEqual([]);
    expect(t.states[0]!.issues).toEqual(textsOf(result.openIssues));
  });

  it("keeps gates that could not run as an open issue without a fix turn", async () => {
    const t = setup({ gates: [new Error("spawn failed")] });
    const result = await t.run();
    expect(result.approved).toBe(false);
    expect(textsOf(result.openIssues)).toEqual([expect.stringContaining("spawn failed")]);
    expect(t.fixes).toEqual([]);
  });

  it("clears gates that could not run once they pass after the fixes", async () => {
    const t = setup({ reviews: [changes("a")], gates: [new Error("spawn failed"), []] });
    expect((await t.run()).approved).toBe(true);
  });

  it("keeps the first gate issues when the gates cannot run again", async () => {
    const t = setup({ gates: [["lint failed"], new Error("spawn failed")] });
    const result = await t.run();
    expect(result.approved).toBe(false);
    expect(textsOf(result.openIssues)).toEqual(["lint failed", expect.stringContaining("spawn failed")]);
  });
});

describe("runFastReview: confirmation", () => {
  it("hands over all issues and fix reports, and never fixes twice", async () => {
    const t = setup({
      reviews: [changes({ taskId: "task-1", text: "bug one" }, "cross bug"), changes({ taskId: "task-1", text: "new bug" })],
      gates: [["lint failed"], ["types failed"]],
    });
    const result = await t.run();
    const { prompt } = t.reviews[1]!;
    for (const part of ["[task-1] bug one", "cross bug", "lint failed", "Fixed by task-1", "Fixed by task-2", "src/part1/a.ts | 2"]) {
      expect(prompt).toContain(part);
    }
    expect(result.openIssues).toEqual([{ text: "new bug", taskId: "task-1" }, { text: "types failed" }]);
    expect(result.reviewText).toContain("new bug");
    expect(t.fixes).toHaveLength(2);
    expect(t.reviews).toHaveLength(2);
    expect(t.states.at(-1)).toEqual({ status: "changes_requested", issues: ["new bug", "types failed"] });
  });

  it("does not approve on red gates although the reviewer does", async () => {
    const result = await setup({ gates: [["lint failed"], ["lint failed"]] }).run();
    expect(result).toMatchObject({ approved: false, openIssues: [{ text: "lint failed" }] });
  });

  it("keeps every earlier issue when the confirmation cannot be read", async () => {
    const t = setup({ reviews: [changes("a", { taskId: "task-1", text: "b" }), "hm", new Error("gone")] });
    const result = await t.run();
    expect(result.approved).toBe(false);
    expect(result.openIssues.slice(0, 2)).toEqual([{ text: "a" }, { text: "b", taskId: "task-1" }]);
    expect(result.openIssues[2]!.text).toContain("Không đọc được kết quả xác nhận");
    expect(result.reviewText).toBe("hm");
  });

  it("keeps every earlier issue when the confirmation does not say which one is left", async () => {
    const t = setup({ reviews: [changes("a", "b"), reply("CHANGES_REQUESTED", [], "One is still open")] });
    expect(textsOf((await t.run()).openIssues)).toEqual(["a", "b", "One is still open"]);
  });
});

describe("runFastReview: revision note", () => {
  const revisionNote = "Use blue";

  it("is applied by the last completed task before the review", async () => {
    const t = setup({}, { revisionNote, tasks: [task(1), task(2), task(3, { completed: false })] });
    await t.run();
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-2"]);
    expect(t.fixes[0]!.prompt).toContain("Use blue");
    expect(t.fixes[0]!.prompt).toContain("git status");
    expect(t.events.indexOf("fix task-2 end")).toBeLessThan(t.events.indexOf("review start"));
    expect(t.reviews[0]!.prompt).toContain("Use blue");
    expect(t.reviews[0]!.prompt).toContain("Fixed by task-2");
  });

  it("keeps the earlier requests in every prompt", async () => {
    const t = setup({ reviews: [changes({ taskId: "task-1", text: "bug" })] }, { revisionNote, earlierNotes: ["Use bold"] });
    await t.run();
    const prompts = [...t.fixes, ...t.reviews].map((turn) => turn.prompt);
    expect(prompts).toHaveLength(4);
    for (const prompt of prompts) expect(prompt).toMatch(/1\. Use bold\n2\. Use blue/);
  });

  it("becomes an issue for the fix round when its turn fails, until the confirmation clears it", async () => {
    const t = setup({ fixes: { "task-2": [new Error("crashed")] } }, { revisionNote });
    expect((await t.run()).approved).toBe(true);
    expect(t.states.find((state) => state.status === "reviewing")!.issues).toEqual([expect.stringContaining("Use blue")]);
    expect(t.fixes).toHaveLength(2);
    expect(t.reviews[1]!.prompt).toContain("Use blue");
  });

  it("stays open when it failed and the confirmation cannot be read", async () => {
    const t = setup({ fixes: { "task-2": [new Error("x"), new Error("y")] }, reviews: [OK, "?", "?"] }, { revisionNote });
    expect(textsOf((await t.run()).openIssues)).toEqual([expect.stringContaining("Use blue"), expect.stringContaining("Không đọc được")]);
  });

  it("stays open without a completed task, and with reviews off", async () => {
    const none = await setup({}, { revisionNote, tasks: [task(1, { completed: false })] }).run();
    expect(textsOf(none.openIssues)).toEqual([expect.stringContaining("Use blue"), expect.stringContaining("task-1")]);
    const off = await setup({ fixes: { "task-2": [new Error("x")] } }, { revisionNote, reviewEnabled: false }).run();
    expect(textsOf(off.openIssues)).toEqual([expect.stringContaining("Use blue")]);
  });
});

describe("runFastReview: cancel and reporting", () => {
  it("does nothing when already canceled", async () => {
    const t = setup();
    t.abort.abort();
    await expect(t.run()).rejects.toThrow("Run canceled.");
    expect(t.events).toEqual([]);
  });

  it.each(["revision", "review", "fix", "general fix", "confirm"])("rejects when canceled during the %s turn", async (step) => {
    const t = setup(
      {
        deps: {
          review: async (kind) => {
            if (kind === step) stop();
            return changes({ taskId: "task-1", text: "a" }, "b");
          },
          fix: async (_taskId, prompt) => {
            const kind = prompt.startsWith("The user") ? "revision" : prompt.startsWith("The review") ? "general fix" : "fix";
            calls.push(kind);
            if (kind === step) stop();
            return "done";
          },
        },
      },
      { revisionNote: "Use blue" },
    );
    const calls: string[] = [];
    const stop = (): never => {
      t.abort.abort();
      throw new Error("agent stopped");
    };
    await expect(t.run()).rejects.toThrow("Run canceled.");
    const order = ["revision", "fix", "general fix"];
    const expected = step === "confirm" ? 3 : step === "review" ? 1 : order.indexOf(step) + 1;
    expect(calls).toEqual(order.slice(0, expected));
    expect(t.states.at(-1)!.status).not.toMatch(/approved|changes_requested/);
  });

  it("rejects when canceled during the gates, after the reviewer has ended", async () => {
    const review = gated(OK);
    const t = setup({
      reviews: [review.reply],
      deps: {
        runGates: async () => {
          t.abort.abort();
          throw new Error("killed");
        },
      },
    });
    let settled = false;
    const done = t.run().finally(() => {
      settled = true;
    });
    done.catch(() => undefined);
    await tick();
    expect(settled).toBe(false);
    review.end();
    await expect(done).rejects.toThrow("Run canceled.");
  });

  it("rejects when canceled while reading the diff", async () => {
    const t = setup({
      deps: {
        diff: async () => {
          t.abort.abort();
          throw new Error("killed");
        },
      },
    });
    await expect(t.run()).rejects.toThrow("Run canceled.");
    expect(t.reviews).toEqual([]);
  });

  it("does not depend on the log or the state being saved", async () => {
    const fail = (): never => {
      throw new Error("disk full");
    };
    expect((await setup({ reviews: [changes("a")], deps: { log: fail, onState: fail } }).run()).approved).toBe(true);
    const t = setup({ deps: { onState: fail } });
    await t.run();
    expect(t.logs.join("\n")).toContain("disk full");
  });
});

describe("runFastReview: conformance with the proved model", () => {
  const formal = { propertyIds: ["FP-1", "FP-2"], section: "## Model section" };
  const withVerdicts = (conformance: object, issues: unknown[] = []): string =>
    `<ade_review>${JSON.stringify({ verdict: issues.length ? "CHANGES_REQUESTED" : "APPROVED", summary: "S", issues, conformance })}</ade_review>`;
  const BOTH = withVerdicts({ "fp-1": "ok", "FP-2": "ok" });
  const MISMATCH: FastReviewIssue = { text: "FP-2 differs", taskId: "task-2" };

  /** Answers of the conformance check in order, then green; `asked` records the verdicts it got. */
  const checker = (...answers: (FastReviewIssue[] | Error)[]) => {
    const asked: unknown[] = [];
    const checkConformance: FastReviewDeps["checkConformance"] = async (verdicts) => {
      asked.push(verdicts);
      const next = answers.shift() ?? [];
      if (next instanceof Error) throw next;
      return next;
    };
    return { asked, checkConformance };
  };

  it("passes the verdicts on and approves when everything matches", async () => {
    const { asked, checkConformance } = checker();
    const t = setup({ reviews: [BOTH], deps: { checkConformance } }, { formal });
    expect(await t.run()).toMatchObject({ approved: true, openIssues: [] });
    expect(asked).toEqual([{ "FP-1": "ok", "FP-2": "ok" }]);
    expect(t.reviews[0]!.prompt).toContain("## Model section");
  });

  it("lets the owner fix a mismatch and checks again", async () => {
    const { asked, checkConformance } = checker([MISMATCH]);
    const t = setup({ reviews: [BOTH, BOTH], deps: { checkConformance } }, { formal });
    expect((await t.run()).approved).toBe(true);
    expect(t.fixes.map((fix) => fix.taskId)).toEqual(["task-2"]);
    expect(t.fixes[0]!.prompt).toContain(MISMATCH.text);
    expect(asked).toHaveLength(2);
  });

  it.each([
    { name: "a mismatch that stays", second: [MISMATCH] },
    { name: "a second check that cannot run", second: new Error("boom") },
  ])("keeps the job open after $name", async ({ second }) => {
    const { checkConformance } = checker([MISMATCH], second);
    const result = await setup({ reviews: [BOTH, BOTH], deps: { checkConformance } }, { formal }).run();
    expect(result.approved).toBe(false);
    expect(textsOf(result.openIssues)).toContain(MISMATCH.text);
  });

  it("reports a check that cannot run without asking anyone to fix it", async () => {
    const { checkConformance } = checker(new Error("boom"));
    const t = setup({ reviews: [BOTH], deps: { checkConformance } }, { formal });
    const result = await t.run();
    expect(result.approved).toBe(false);
    expect(textsOf(result.openIssues).join()).toContain("boom");
    expect(t.fixes).toEqual([]);
  });

  it("asks once for missing verdicts and keeps what the first reply found", async () => {
    const { asked, checkConformance } = checker();
    const first = withVerdicts({ "FP-1": "ok" }, [{ taskId: "task-1", text: "Bug" }]);
    const t = setup({ reviews: [first, withVerdicts({ "FP-2": "ok" }), BOTH], deps: { checkConformance } }, { formal });
    expect((await t.run()).approved).toBe(true);
    expect(t.reviews.map((turn) => turn.kind)).toEqual(["review", "review", "confirm"]);
    expect(t.reviews[1]!.prompt).toContain("no conformance verdict for FP-2");
    expect(asked[0]).toEqual({ "FP-1": "ok", "FP-2": "ok" });
    expect(t.fixes[0]!.prompt).toContain("Bug");
  });

  it("uses the first reply when the second cannot be read", async () => {
    const { asked, checkConformance } = checker();
    const t = setup({ reviews: [withVerdicts({ "FP-1": "ok" }), "???"], deps: { checkConformance } }, { formal });
    expect((await t.run()).approved).toBe(true);
    expect(asked).toEqual([{ "FP-1": "ok" }]);
  });

  it("still runs with reviews off, without verdicts", async () => {
    const { asked, checkConformance } = checker([MISMATCH]);
    const result = await setup({ deps: { checkConformance } }, { formal, reviewEnabled: false }).run();
    expect(asked).toEqual([null]);
    expect(result.openIssues).toEqual([MISMATCH]);
  });
});
