import { describe, expect, it } from "vitest";
import { readProposalDoc } from "../server/debate-patch";
import { runStagedDebate, type StagedDebateInput, type StagedTurn } from "../server/engine/staged-debate";
import type { AdeRun, PlanPiece, PlanPieceId, PlanStages } from "../shared/contracts";

type Key = `${PlanPieceId}/${StagedTurn["role"]}`;
type Reply = string | (() => string | Promise<string>);

const CWD = "/work/app";

const block = (value: unknown): string => `<ade_proposal>${JSON.stringify(value)}</ade_proposal>`;
const patch = (value: unknown): string => `<ade_patch>${JSON.stringify(value)}</ade_patch>`;
const critic = (value: unknown): string => `<ade_critic>${JSON.stringify(value)}</ade_critic>`;
const reopen = (requirementIds: string[], reason: string): string =>
  `<ade_reopen>${JSON.stringify({ requirementIds, reason })}</ade_reopen>`;

const OK = critic({ verdict: "CONSENSUS", summary: "Agreed", concerns: [] });
const concern = (text: string, extra: object = {}): string =>
  critic({ verdict: "CONCERNS", summary: text, concerns: [{ text, severity: "blocking", ...extra }] });

const requirementLines = (second: string, more = ""): string => `- REQ-1: Status over HTTP.\n- REQ-2: ${second}${more}`;
const specBlock = (second = "Status in the CLI."): string =>
  block({
    summary: "Status",
    spec: { title: "Status", markdown: `## Goal\nShow status.\n\n## Requirement IDs\n${requirementLines(second)}\n` },
  });
const specPatch = (second: string, more = ""): string =>
  patch({ spec: { sections: [{ op: "replace", heading: "Requirement IDs", markdown: requirementLines(second, more) }] } });

const task = (n: number, description = `Do part ${n}`) => ({
  id: `task-${n}`,
  title: `Task ${n}`,
  description,
  targetCwd: CWD,
  requirementIds: [`REQ-${n}`],
  acceptanceCriteria: [`REQ-${n}: works`],
  dependsOn: [],
});
const property = (n: number, statement = `Property ${n} holds`) => ({
  id: `FP-${n}`,
  statement,
  theorem: `property-${n}`,
  requirementIds: [`REQ-${n}`],
});
const TASKS = block({ tasks: [task(1), task(2)] });
const FORMAL = block({ formalProperties: [property(1), property(2)] });
const taskPatch = (n: number, description: string): string =>
  patch({ tasks: [{ op: "replace", id: `task-${n}`, task: task(n, description) }] });

const DEFAULTS: Record<Key, string> = {
  "requirements/proposer": specBlock(),
  "requirements/critic": OK,
  "requirements/synthesizer": specBlock(),
  "formal/proposer": FORMAL,
  "formal/critic": OK,
  "formal/synthesizer": FORMAL,
  "tasks/proposer": TASKS,
  "tasks/critic": OK,
  "tasks/synthesizer": TASKS,
  "cross_check/proposer": "",
  "cross_check/critic": OK,
  "cross_check/synthesizer": "",
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};

function makeRun(maxDebateRounds = 2): AdeRun {
  return {
    id: "run-1",
    goal: "Show status",
    docsContextSummary: "DOCS BRIEF",
    targets: [{ workspaceId: "ws", projectName: "app", name: "main", cwd: CWD, isGit: true, role: "full" }],
    config: { maxDebateRounds, autoCreateWorktree: false },
    currentRound: 0,
    debateMessages: [],
  } as unknown as AdeRun;
}

/** Fake host: scripted replies per part and role, a clock that moves one second per call. */
function harness(script: Partial<Record<Key, Reply[]>> = {}, run = makeRun()) {
  const state = {
    run,
    order: [] as string[],
    prompts: [] as { key: Key; text: string }[],
    logs: [] as string[],
    active: new Set<string>(),
    overlaps: new Set<string>(),
    aborted: [] as string[],
    replies: [] as string[],
  };
  const used = new Set<string>();
  let clock = 0;

  const runTurn = async (turn: StagedTurn, signal: AbortSignal): Promise<void> => {
    const key: Key = `${turn.piece}/${turn.role}`;
    const agent = `${turn.agentKey}/${turn.role}`;
    if ([...state.active].some((other) => other.endsWith(agent))) throw new Error(`Agent ${agent} is busy`);
    for (const other of state.active) state.overlaps.add([other.split(" ")[0], key].sort().join(" + "));
    const active = `${key} ${agent}`;
    state.active.add(active);
    state.order.push(key);
    const abort = deferred<never>();
    const onAbort = (): void => {
      state.aborted.push(key);
      abort.reject(new Error(`${key} aborted`));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const answer = async (prompt: string): Promise<string> => {
      state.prompts.push({ key, text: prompt });
      const reply = script[key]?.shift() ?? DEFAULTS[key];
      return Promise.race([typeof reply === "string" ? reply : reply(), abort.promise]);
    };
    try {
      const fresh = !used.has(agent);
      used.add(agent);
      let outcome = turn.interpret(await answer(turn.prompt(fresh)), 1);
      if (outcome.retryPrompt) outcome = turn.interpret(await answer(outcome.retryPrompt), 2);
      state.run.debateMessages.push({
        piece: turn.piece,
        role: turn.role,
        round: turn.round,
        mergedProposalText: outcome.mergedProposalText,
      } as AdeRun["debateMessages"][number]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      state.active.delete(active);
    }
  };

  const start = (input: Partial<StagedDebateInput> = {}) =>
    runStagedDebate(
      {
        getRun: () => state.run,
        mutate: (fn) => {
          const draft = structuredClone(state.run);
          fn(draft);
          state.run = draft;
        },
        log: (_level, message) => state.logs.push(message),
        now: () => new Date(1_000 * clock++).toISOString(),
        takeHumanReplies: () => state.replies.splice(0).join("\n"),
        runTurn,
      },
      { formal: true, specSeed: null, signal: new AbortController().signal, ...input },
    );
  const piece = (id: PlanPieceId): PlanPiece => state.run.planStages!.pieces.find((p) => p.id === id)!;
  const count = (key: Key): number => state.order.filter((k) => k === key).length;
  const promptsOf = (key: Key): string[] => state.prompts.filter((p) => p.key === key).map((p) => p.text);
  const unit = (id: string): string => {
    const doc = readProposalDoc(state.run.planStages!.draftText)!;
    return JSON.stringify([...doc.tasks, ...doc.formalProperties].find((u) => u.id === id));
  };
  return { state, start, piece, count, promptsOf, unit };
}

/** A host that starts from the persisted run of another one, as after a restart. */
function restart(from: ReturnType<typeof harness>, script: Partial<Record<Key, Reply[]>> = {}) {
  return harness(script, structuredClone(from.state.run));
}

async function crash(host: ReturnType<typeof harness>, running: Promise<unknown>, controller: AbortController) {
  await settle();
  const saved = structuredClone(host.state.run);
  controller.abort();
  await running.catch(() => {});
  host.state.run = saved;
}

describe("staged debate: flow", () => {
  it("locks the requirements, then runs both parts at the same time and cross-checks", async () => {
    const formal = deferred<string>();
    const host = harness({ "formal/proposer": [() => formal.promise] });
    const running = host.start();
    await settle();
    expect(host.piece("requirements")).toMatchObject({ status: "locked", version: 1, lockedBy: "consensus" });
    expect(host.piece("tasks").status).toBe("locked");
    expect(host.piece("formal").status).toBe("drafting");
    expect(host.count("cross_check/critic")).toBe(0);
    formal.resolve(FORMAL);
    const result = await running;
    expect([...host.state.overlaps]).toContain("formal/proposer + tasks/proposer");
    expect(result).toMatchObject({ consensus: true, unresolved: [], minorConcerns: [] });
    expect(readProposalDoc(result.planText)).toMatchObject({ summary: "Status", tasks: [{ id: "task-1" }, { id: "task-2" }] });
    expect(host.state.run.currentRound).toBe(1);
    expect(Object.values(host.state.run.timings!.pieceMs!).every((ms) => ms > 0)).toBe(true);
    expect(Object.keys(host.state.run.timings!.pieceMs!)).toHaveLength(4);
  });

  it("keeps both writes when the parts answer at the same moment", async () => {
    const both = deferred();
    const host = harness({
      "formal/proposer": [() => both.promise.then(() => FORMAL)],
      "tasks/proposer": [() => both.promise.then(() => TASKS)],
    });
    const running = host.start();
    await settle();
    both.resolve();
    const doc = readProposalDoc((await running).planText)!;
    expect(doc.tasks).toHaveLength(2);
    expect(doc.formalProperties).toHaveLength(2);
  });

  it("leaves the formal part out when verification is off", async () => {
    const host = harness();
    const result = await host.start({ formal: false });
    expect(result.consensus).toBe(true);
    expect(host.state.order.some((key) => key.startsWith("formal"))).toBe(false);
  });

  it("gives the documentation brief only to a fresh agent, and each human reply once", async () => {
    const host = harness({ "requirements/critic": [concern("Name the port")], "requirements/proposer": [specBlock(), specPatch("CLI on port 80.")] });
    host.state.replies.push("HUMAN SAYS HI");
    await host.start();
    const drafts = host.promptsOf("requirements/proposer");
    expect(drafts.map((text) => text.includes("DOCS BRIEF"))).toEqual([true, false]);
    expect(drafts[1]).toContain("Name the port");
    const told = host.state.prompts.filter(({ text }) => text.includes("HUMAN SAYS HI")).map(({ key }) => key);
    expect(new Set(told).size).toBe(2);
    expect(told.map((key) => key.split("/")[1])).toEqual(["proposer", "critic"]);
  });

  it("collects the last minor concerns of every part without duplicates", async () => {
    const minor = (text: string) => critic({ verdict: "CONSENSUS", summary: "ok", concerns: [{ text, severity: "minor" }] });
    const host = harness({ "requirements/critic": [minor("Typo")], "tasks/critic": [minor("Rename")], "cross_check/critic": [minor("typo")] });
    const result = await host.start();
    expect(result.consensus).toBe(true);
    expect(result.minorConcerns.map((c) => c.text)).toEqual(["Typo", "Rename"]);
  });
});

describe("staged debate: rounds of one part", () => {
  it("lets the synthesizer settle only the formal part, without holding up the tasks", async () => {
    const host = harness({ "formal/critic": [concern("Too weak"), concern("Still too weak")] });
    const result = await host.start();
    expect(host.state.order.filter((key) => key.endsWith("synthesizer"))).toEqual(["formal/synthesizer"]);
    expect(host.piece("formal")).toMatchObject({ status: "locked", lockedBy: "synthesizer", round: 2 });
    expect(host.piece("tasks")).toMatchObject({ status: "locked", lockedBy: "consensus", round: 1 });
    expect(result).toMatchObject({ consensus: false, unresolved: ["Tính chất AnTT: Still too weak"] });
  });

  it("does not lock on CONSENSUS while ADE's own checks fail", async () => {
    const host = harness({ "tasks/proposer": [block({ tasks: [task(1)] }), patch({ tasks: [{ op: "add", task: task(2) }] })] });
    const result = await host.start();
    expect(host.count("tasks/proposer")).toBe(2);
    expect(host.promptsOf("tasks/proposer")[1]).toContain("REQ-2 chưa có task nào");
    expect(result.consensus).toBe(true);
  });

  it("asks once more after an unusable reply, then keeps the last valid draft", async () => {
    const host = harness({
      "tasks/critic": [concern("Split it")],
      "tasks/proposer": [TASKS, "no block", "still no block"],
    });
    const result = await host.start();
    expect(host.promptsOf("tasks/proposer")).toHaveLength(3);
    expect(readProposalDoc(result.planText)!.tasks).toHaveLength(2);
    expect(host.state.logs.some((line) => line.includes("Giữ nguyên bản trước"))).toBe(true);
  });

  it("skips the critic without a draft and fails clearly when the synthesizer has none either", async () => {
    const host = harness({ "requirements/proposer": Array(4).fill("nothing"), "requirements/synthesizer": ["nothing", "nothing"] });
    await expect(host.start()).rejects.toThrow('Không soạn được phần "Yêu cầu"');
    expect(host.count("requirements/critic")).toBe(0);
  });

  it("accepts an explicitly empty property list and a revision without changes", async () => {
    const host = harness({
      "formal/proposer": [block({ formalProperties: [] }), block({ formalProperties: [] })],
      "formal/critic": [concern("Prove something")],
      "tasks/critic": [concern("Really?")],
      "tasks/proposer": [TASKS, patch({ summary: "No change" })],
    });
    const result = await host.start();
    expect(result.consensus).toBe(true);
    expect(host.state.prompts.every(({ text }) => !text.includes("Resend"))).toBe(true);
  });
});

describe("staged debate: reopening", () => {
  it("redoes only what REQ-2 touches when the formal part asks for it", async () => {
    const held = deferred<string>();
    const host = harness({
      "requirements/proposer": [specBlock(), specPatch("Status in the CLI as JSON.")],
      "formal/proposer": [FORMAL, () => held.promise],
      "formal/critic": [`${OK}${reopen(["REQ-2"], "Format is missing")}`],
      "tasks/proposer": [TASKS, taskPatch(2, "Print JSON")],
    });
    const running = host.start();
    await settle();
    const before = host.unit("task-1");
    expect(host.piece("formal").status).not.toBe("locked");
    held.resolve(patch({ summary: "No change" }));
    const result = await running;
    expect(host.unit("task-1")).toBe(before);
    expect(host.unit("task-2")).toContain("Print JSON");
    expect(host.promptsOf("requirements/proposer")[1]).toContain("Format is missing");
    expect(host.promptsOf("requirements/proposer")[1]).not.toContain("DOCS BRIEF");
    expect(host.state.run.planStages).toMatchObject({ autoReopens: 1, crossRepairs: 0 });
    expect(host.state.run.planStages!.pendingReopen).toBeUndefined();
    expect(host.piece("requirements").version).toBe(2);
    expect(result.consensus).toBe(true);
  });

  it("rejects a change to a task that stayed locked", async () => {
    const host = harness({
      "requirements/proposer": [specBlock(), specPatch("JSON.")],
      "cross_check/critic": [concern("REQ-2 is wrong", { piece: "requirements", requirementIds: ["REQ-2"] })],
      "tasks/proposer": [TASKS, taskPatch(1, "Sneaky"), taskPatch(2, "Fine")],
    });
    await host.start();
    expect(host.unit("task-1")).not.toContain("Sneaky");
    expect(host.unit("task-2")).toContain("Fine");
  });

  it("keeps a locked part and its version when nothing in it is affected", async () => {
    const host = harness({
      "requirements/proposer": [specBlock(), specPatch("JSON.")],
      "formal/proposer": [block({ formalProperties: [property(1)] })],
      "cross_check/critic": [concern("REQ-2 is wrong", { piece: "requirements", requirementIds: ["REQ-2"] })],
      "tasks/proposer": [TASKS, taskPatch(2, "JSON")],
    });
    await host.start();
    expect(host.piece("formal").version).toBe(1);
    expect(host.count("formal/proposer")).toBe(1);
    expect(host.piece("tasks").version).toBe(2);
  });

  it("opens the tasks for additions only when the new requirements have an uncovered REQ", async () => {
    const first = harness();
    await first.start({ formal: false });
    const host = restart(first, {
      "requirements/proposer": [specPatch("Status in the CLI.", "\n- REQ-3: Log it.")],
      "tasks/proposer": [patch({ tasks: [{ op: "add", task: task(3) }] })],
    });
    const result = await host.start({
      formal: false,
      humanReopen: { by: "human", requirementIds: ["REQ-3"], reason: "Log it" },
    });
    expect(host.promptsOf("tasks/proposer")[0]).toContain("you may only add a new one");
    expect(readProposalDoc(result.planText)!.tasks).toHaveLength(3);
    expect(host.state.run.planStages!.crossRepairs).toBe(0);
  });

  it("opens everything when no requirement is named", async () => {
    const host = harness({ "tasks/critic": [`${OK}${reopen([], "Something is off")}`] });
    await host.start();
    expect(host.piece("requirements").version).toBe(2);
    expect(host.count("tasks/proposer")).toBe(2);
    expect(host.promptsOf("tasks/proposer")[1]).not.toContain("Partly Reopened");
  });

  it("lets the other part finish its turn before the requirements are opened", async () => {
    const tasks = deferred<string>();
    const host = harness({
      "requirements/proposer": [specBlock(), specPatch("JSON.")],
      "formal/proposer": [`${FORMAL}${reopen(["REQ-2"], "Wrong")}`],
      "tasks/proposer": [() => tasks.promise],
    });
    const running = host.start();
    await settle();
    expect(host.count("requirements/proposer")).toBe(1);
    expect(host.count("formal/critic")).toBe(0);
    tasks.resolve(TASKS);
    await running;
    expect(host.state.aborted).toEqual([]);
    expect(host.state.order.indexOf("tasks/critic")).toBeGreaterThan(host.state.order.lastIndexOf("requirements/critic"));
    expect(host.promptsOf("tasks/proposer")[1]).toContain("Wrong");
  });

  it("sends a second automatic request to the plan gate", async () => {
    const ask = `${OK}${reopen(["REQ-2"], "Again")}`;
    const host = harness({ "formal/critic": [ask, ask] });
    const result = await host.start();
    expect(host.piece("requirements").version).toBe(2);
    expect(result.consensus).toBe(false);
    expect(result.unresolved).toEqual(["Đề nghị mở lại yêu cầu REQ-2 chưa được giải quyết: Again"]);
  });

  it("reopens for a person beyond the automatic limit and passes the note to redone parts", async () => {
    const ask = `${OK}${reopen(["REQ-2"], "Again")}`;
    const first = harness({ "formal/critic": [ask, ask] });
    await first.start();
    const host = restart(first, { "requirements/proposer": [specPatch("As YAML.")], "tasks/proposer": [taskPatch(2, "YAML")], "formal/proposer": [patch({ summary: "No change" })] });
    const kept = host.unit("task-1");
    const result = await host.start({ humanReopen: { by: "human", requirementIds: ["REQ-2"], reason: "USE YAML" } });
    expect(result).toMatchObject({ consensus: true, unresolved: [] });
    expect(host.unit("task-1")).toBe(kept);
    for (const key of ["requirements/proposer", "tasks/proposer", "formal/proposer"] as const) {
      expect(host.promptsOf(key)[0]).toContain("USE YAML");
    }
    expect(host.count("cross_check/critic")).toBe(1);
    expect(host.state.run.planStages!.autoReopens).toBe(1);
    expect(host.promptsOf("requirements/proposer")[0]).toContain("REQ-2 chưa được giải quyết: Again");
  });

  it("keeps showing what an untouched part left open after a person reopens another requirement", async () => {
    const onlyFirst = block({ formalProperties: [property(1)] });
    const first = harness(
      { "formal/proposer": [onlyFirst], "formal/critic": [concern("Too weak")], "formal/synthesizer": [onlyFirst] },
      makeRun(1),
    );
    const left = ["Tính chất AnTT: Too weak"];
    expect((await first.start()).unresolved).toEqual(left);
    const host = restart(first, { "requirements/proposer": [specPatch("As YAML.")], "tasks/proposer": [taskPatch(2, "YAML")] });
    const result = await host.start({ humanReopen: { by: "human", requirementIds: ["REQ-2"], reason: "USE YAML" } });
    expect(host.count("formal/proposer")).toBe(0);
    expect(host.count("tasks/proposer")).toBe(1);
    expect(result).toMatchObject({ consensus: false, unresolved: left });
  });
});

describe("staged debate: cross-check", () => {
  it("repairs the named task once, then leaves what remains to the plan gate", async () => {
    const issue = concern("task-2 breaks a constraint", { piece: "tasks", taskIds: ["task-2"] });
    const host = harness({ "cross_check/critic": [issue, issue], "tasks/proposer": [TASKS, taskPatch(2, "Repaired")] });
    const result = await host.start();
    expect(host.unit("task-2")).toContain("Repaired");
    expect(host.promptsOf("tasks/proposer")[1]).toContain("`task-2`");
    expect(host.count("formal/proposer")).toBe(1);
    expect(host.count("cross_check/critic")).toBe(2);
    expect(host.state.run.planStages!.crossRepairs).toBe(1);
    expect(result).toMatchObject({ consensus: false, unresolved: ["Kiểm tra chéo: task-2 breaks a constraint"] });
  });

  it("repairs code issues without spending the critic turn", async () => {
    const first = harness();
    await first.start();
    const run = structuredClone(first.state.run);
    const stages = run.planStages as PlanStages;
    stages.draftText = stages.draftText.replace(/"targetCwd": "\/work\/app"/, '"targetCwd": "/nowhere"');
    stages.pieces.find((p) => p.id === "cross_check")!.status = "pending";
    const host = harness({ "tasks/proposer": [taskPatch(1, "Moved")] }, run);
    const result = await host.start();
    expect(host.state.order).toEqual(["tasks/proposer", "tasks/critic", "cross_check/critic"]);
    expect(result.consensus).toBe(true);
  });

  it("asks again after an unreadable reply and never redoes the plan because of one", async () => {
    const host = harness({ "cross_check/critic": ["???", "???"] });
    const result = await host.start();
    expect(host.count("tasks/proposer")).toBe(1);
    expect(result.consensus).toBe(false);
    expect(result.unresolved[0]).toContain("Không đọc được");
  });

  it("hands an issue on properties to the tasks when verification is off", async () => {
    const host = harness({ "cross_check/critic": [concern("Drifted", { piece: "formal", requirementIds: ["REQ-2"] })] });
    await host.start({ formal: false });
    expect(host.promptsOf("tasks/proposer")[1]).toContain("Drifted");
  });
});

describe("staged debate: restart, cancel and failure", () => {
  it("continues only the unfinished part after a restart", async () => {
    const controller = new AbortController();
    const first = harness({ "formal/critic": [concern("Weak"), () => deferred<string>().promise] });
    await crash(first, first.start({ signal: controller.signal }), controller);
    expect(first.piece("formal")).toMatchObject({ status: "reviewing", round: 2 });

    const host = restart(first, { "formal/proposer": [patch({ summary: "No change" })] });
    const result = await host.start();
    expect(host.state.order).toEqual(["formal/proposer", "formal/critic", "cross_check/critic"]);
    expect(host.promptsOf("formal/proposer")[0]).toContain("DOCS BRIEF");
    expect(host.promptsOf("formal/proposer")[0]).toContain("Round 2");
    expect(host.piece("tasks").version).toBe(1);
    expect(result.consensus).toBe(true);
  });

  it("finishes a reopening that a restart interrupted, still redoing only the linked parts", async () => {
    const controller = new AbortController();
    const first = harness({
      "requirements/proposer": [specBlock(), specPatch("As JSON.")],
      "requirements/critic": [OK, () => deferred<string>().promise],
      "cross_check/critic": [concern("REQ-2 is wrong", { piece: "requirements", requirementIds: ["REQ-2"] })],
    });
    await crash(first, first.start({ signal: controller.signal }), controller);
    expect(first.state.run.planStages!.pendingReopen).toMatchObject({ requirementIds: ["REQ-2"] });

    const host = restart(first, {
      "requirements/proposer": [patch({ summary: "Status" })],
      "tasks/proposer": [taskPatch(2, "JSON")],
      "formal/proposer": [patch({ summary: "No change" })],
    });
    const kept = host.unit("task-1");
    const result = await host.start();
    expect(host.promptsOf("tasks/proposer")[0]).toContain("Only these existing ids may be changed or removed: `task-2`");
    expect(host.unit("task-1")).toBe(kept);
    expect(host.state.run.planStages!.autoReopens).toBe(1);
    expect(result.consensus).toBe(true);
  });

  it("stops the other part when one fails and reports the real error", async () => {
    const host = harness({
      "formal/proposer": [() => Promise.reject(new Error("provider down"))],
      "tasks/proposer": [() => deferred<string>().promise],
    });
    await expect(host.start()).rejects.toThrow("provider down");
    expect(host.state.aborted).toEqual(["tasks/proposer"]);
    expect(host.state.active.size).toBe(0);
  });

  it("stops both parts on cancel and starts nothing else", async () => {
    const controller = new AbortController();
    const hang = () => deferred<string>().promise;
    const host = harness({ "formal/proposer": [hang], "tasks/proposer": [hang] });
    const running = host.start({ signal: controller.signal });
    await settle();
    controller.abort();
    await expect(running).rejects.toThrow("aborted");
    expect(host.state.aborted.sort()).toEqual(["formal/proposer", "tasks/proposer"]);
    expect(host.state.active.size).toBe(0);
    expect(host.state.order).toHaveLength(4);
  });
});

describe("staged debate: nothing known is dropped", () => {
  const mixed = critic({
    verdict: "CONCERNS",
    summary: "Two issues",
    concerns: [
      { text: "REQ-1 is vague", severity: "blocking", piece: "requirements", requirementIds: ["REQ-1"] },
      { text: "task-2 is wrong", severity: "blocking", piece: "tasks", taskIds: ["task-2"] },
    ],
  });

  it("keeps a requirement issue for the gate when only the tasks may still be redone", async () => {
    const host = harness({ "tasks/critic": [`${OK}${reopen(["REQ-2"], "Wrong")}`], "cross_check/critic": [mixed] });
    const result = await host.start();
    expect(result).toMatchObject({ consensus: false, unresolved: ["Yêu cầu: REQ-1 is vague"] });
    expect(host.promptsOf("cross_check/critic")[1]).toContain("task-2 is wrong");
  });

  it("hands a task issue over with the reopening when the repair is used up", async () => {
    const repair = concern("task-1 is off", { piece: "tasks", taskIds: ["task-1"] });
    const host = harness({ "cross_check/critic": [repair, mixed] });
    await host.start();
    expect(host.promptsOf("tasks/proposer").at(-1)).toContain("task-2 is wrong");
    expect(host.promptsOf("tasks/critic").at(-1)).toContain("task-2 is wrong");
  });

  it("does not lock a reopened part whose revision was unusable, and tells the critic the reason", async () => {
    const first = harness();
    await first.start();
    const human = { by: "human" as const, requirementIds: ["REQ-2"], reason: "USE YAML" };
    const host = restart(first, { "requirements/proposer": ["junk", "junk", specPatch("As YAML.")] });
    const result = await host.start({ humanReopen: human });
    expect(host.state.order.slice(0, 3)).toEqual(["requirements/proposer", "requirements/proposer", "requirements/critic"]);
    expect(host.promptsOf("requirements/critic")[0]).toContain("USE YAML");
    expect(result.planText).toContain("As YAML.");

    const never = restart(first, { "requirements/proposer": Array(4).fill("junk"), "requirements/synthesizer": ["junk"] });
    const failed = await never.start({ humanReopen: human });
    expect(failed.consensus).toBe(false);
    expect(failed.unresolved.join()).toContain("USE YAML");
  });

  it("reports a formal part nobody could draft instead of agreeing on an empty list", async () => {
    const host = harness({ "formal/proposer": Array(4).fill("junk"), "formal/synthesizer": ["junk", "junk"] });
    const result = await host.start();
    expect(host.count("formal/critic")).toBe(0);
    expect(result.consensus).toBe(false);
    expect(result.unresolved).toEqual(["Tính chất AnTT: Không soạn được phần này, kế hoạch chưa có tính chất nào."]);
  });

  it("forgets format errors once the synthesizer sent a valid draft", async () => {
    const host = harness({ "requirements/proposer": Array(4).fill("junk") });
    expect((await host.start()).unresolved).toEqual([]);
  });

  it("acts on a reopen request made before a restart", async () => {
    const held = deferred<string>();
    const controller = new AbortController();
    const first = harness({ "formal/proposer": [() => held.promise], "tasks/critic": [`${OK}${reopen(["REQ-2"], "REQ-2 IS WRONG")}`] });
    await crash(first, first.start({ signal: controller.signal }), controller);
    const host = restart(first);
    await host.start();
    expect(host.state.order[0]).toBe("requirements/proposer");
    expect(host.promptsOf("requirements/proposer")[0]).toContain("REQ-2 IS WRONG");
    expect(host.state.run.planStages).toMatchObject({ autoReopens: 1 });
    expect(host.state.run.planStages!.requestedReopens).toBeUndefined();
  });

  it("keeps a human reply for the turn that repeats after a restart", async () => {
    const held = deferred<string>();
    const controller = new AbortController();
    const first = harness({ "requirements/proposer": [() => held.promise] });
    first.state.replies.push("USE PORT 80");
    await crash(first, first.start({ signal: controller.signal }), controller);
    const host = restart(first);
    await host.start();
    expect(host.promptsOf("requirements/proposer")[0]).toContain("USE PORT 80");
  });

  it.each([{ taskIds: ["Task-2"] }, { requirementIds: ["REQ-9"] }])("opens all tasks for an issue naming only %o", async (named) => {
    const host = harness({
      "cross_check/critic": [concern("Wrong", { piece: "tasks", ...named })],
      "tasks/proposer": [TASKS, taskPatch(2, "Repaired")],
    });
    await host.start();
    expect(host.unit("task-2")).toContain("Repaired");
  });

  it("logs dropped requirements and counts only debate rounds", async () => {
    const dropped = patch({ spec: { sections: [{ op: "replace", heading: "Requirement IDs", markdown: "- REQ-1: Status over HTTP." }] } });
    const issue = concern("task-2 is wrong", { piece: "tasks", taskIds: ["task-2"] });
    const host = harness({ "requirements/critic": [concern("Drop REQ-2")], "requirements/proposer": [specBlock(), dropped], "tasks/proposer": [block({ tasks: [task(1)] })], "formal/proposer": [block({ formalProperties: [property(1)] })] });
    await host.start();
    expect(host.state.logs.join("\n")).toMatch(/đã bỏ khỏi kế hoạch: .*REQ-2/);
    const single = harness({ "cross_check/critic": [issue] }, makeRun(1));
    await single.start();
    expect(single.piece("cross_check").round).toBe(2);
    expect(single.state.run.currentRound).toBe(1);
  });
});
