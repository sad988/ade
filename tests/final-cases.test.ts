import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { finalGateSummary } from "../server/flows/job";
import { isRunGreen } from "../server/debate-engine";
import { runCommand } from "../server/flows/workspace/command";
import { carryOver, caseLog, caseProblem, nextRun, reopenFinal, startCases } from "../server/flows/whole-job/cases";
import { parseCaseLine } from "../server/flows/workspace/final-commands";
import { ownsOnlyRunner, runnerAtRest } from "../server/flows/whole-job/triage";
import { createContext } from "../server/flows/runner";
import { caseProgress, type FlowCase, type FlowFinalStep } from "../shared/flows";
import { block } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

const step = (name: string, argv: string[], more = {}) => ({ name, argv, cwd: "", timeoutMinutes: 15, kind: "e2e" as const, ...more });
const suite = step("full", ["e2e"], { caseArgs: ["--only", "{cases}"] });
const entry = (id: string, status: FlowCase["status"]): FlowCase => ({ id, status });

describe("the lines a command prints", () => {
  it("reads a case with its reason, also behind a prefix and in colour", () => {
    expect(parseCaseLine("ADE-CASE failed 90 HTTP 403 OUT_OF_AUTHORITY")).toEqual({ id: "90", status: "failed", why: "HTTP 403 OUT_OF_AUTHORITY" });
    expect(parseCaseLine("[INFO] \u001b[32mADE-CASE passed login:ok\u001b[0m")).toEqual({ id: "login:ok", status: "passed" });
    expect(["ADE-CASE", "ADE-CASE broken 1", "xADE-CASE passed 1", "passed 1"].map(parseCaseLine)).toEqual([null, null, null, null]);
  });

  it("estimates the rest from the pace of this run only", () => {
    const log = caseLog([entry("1", "passed"), ...["2", "3", "4", "5", "6"].map((id) => entry(id, "planned"))]);
    for (const id of ["2", "3"]) log.add(entry(id, "passed"));
    expect(log.leftMs(60_000)).toBeUndefined();
    log.add(entry("4", "failed"));
    log.add(entry("4", "planned"));
    expect(log.count("failed")).toBe(1);
    expect(log.leftMs(60_000)).toBe(40_000);
    expect(caseProgress({ cases: log.all(), leftMs: 3_700_000 })).toBe("4/6 case, 1 đỏ, còn khoảng 1 giờ 2 phút");
  });

  it("calls a listed case without a result a problem, an undecided one not", () => {
    expect(caseProblem([entry("1", "passed"), entry("2", "undecided")])).toBe("");
    expect(caseProblem([entry("1", "passed"), entry("2", "planned")])).toContain("no result: 2");
  });
});

describe("what a step runs next", () => {
  const before = (more: Partial<FlowFinalStep>): FlowFinalStep => ({ name: "full", status: "pending", ...more });
  /** Every run of a round in which all cases end green. */
  function kinds(state: FlowFinalStep, check = suite, select: typeof suite | undefined = check): string[] {
    const done = new Set<"red" | "rest" | "all">();
    const runs: string[] = [];
    for (let next = nextRun(check, select, state, done); next; next = nextRun(check, select, state, done)) {
      const { ids, kind, argv } = next;
      runs.push(argv.join(" "));
      done.add(kind);
      state = { ...state, cases: (state.cases ?? []).map((one) => (ids?.includes(one.id) ? entry(one.id, "passed") : one)) };
    }
    return runs;
  }
  const cases = { sameCode: true, selectable: true };
  const newCode = { sameCode: false, selectable: true };

  it("goes on with the open cases on the same code", () => {
    const cut = carryOver(before({ cases: [entry("1", "passed"), entry("2", "failed"), entry("3", "undecided"), entry("4", "planned")] }), cases);
    expect(cut.cases![1]).toEqual(entry("2", "failed"));
    expect(kinds(cut)).toEqual(["e2e --only 4"]);
    expect(carryOver(before({ listed: true, cases: [entry("1", "passed"), entry("2", "failed")] }), cases).status).toBe("failed");
  });

  it("runs the whole command when it never listed its cases", () => {
    expect(kinds(carryOver(before({ cases: [entry("1", "passed")] }), cases))).toEqual(["e2e"]);
  });

  it("never repeats a passed case on new code: first what was red, then what has no result", () => {
    const red = carryOver(before({ status: "failed", cases: [entry("1", "passed"), entry("2", "failed"), entry("3", "planned"), entry("4", "undecided")] }), newCode);
    expect(red.cases).toEqual([entry("1", "passed"), { ...entry("2", "planned"), red: true }, entry("3", "planned"), entry("4", "undecided")]);
    expect(kinds(carryOver(red, newCode))).toEqual(["e2e --only 2", "e2e --only 3"]);
    expect(carryOver(before({ status: "passed", cases: [entry("1", "passed")] }), newCode)).toMatchObject({ status: "passed" });
  });

  it("runs a command without selectable cases whole on new code", () => {
    const whole = carryOver(before({ status: "passed", cases: [entry("1", "passed")] }), { sameCode: false, selectable: false });
    expect(whole).toEqual(before({}));
    const red = carryOver(before({ status: "failed" }), { sameCode: false, selectable: false });
    expect(kinds(red, step("full", ["e2e"], { retryArgs: ["--red"] }), undefined)).toEqual(["e2e --red", "e2e"]);
  });

  it("joins the ids as the command wants them", () => {
    const red = carryOver(before({ status: "failed", listed: true, cases: [entry("a", "failed"), entry("b", "failed")] }), newCode);
    expect(kinds(red, step("full", ["e2e"], { caseArgs: ["-g", "({cases})$"], caseJoin: "|" }))).toEqual(["e2e -g (a|b)$"]);
  });

  it("takes over the results of the other command with the same cases", () => {
    const others = [entry("1", "passed"), entry("2", "failed"), entry("9", "passed")];
    expect(startCases(before({ cases: [entry("1", "planned"), entry("2", "planned")] }), others, false)).toEqual([entry("1", "passed"), entry("2", "failed")]);
    expect(startCases(before({}), others, false)).toEqual(others);
    expect(startCases(before({}), others, true)).toEqual([]);
  });

  it("runs undecided cases again once the person said something", () => {
    const board = { final: { status: "passed" as const, round: 2, open: [], steps: [before({ status: "passed", cases: [entry("1", "passed"), { ...entry("2", "undecided"), why: "?" }] })] } };
    reopenFinal(board, { decided: true });
    expect(board.final).toMatchObject({ status: "fixing", round: 2, steps: [{ status: "pending", cases: [entry("1", "passed"), entry("2", "planned")] }] });
    const none = { final: { ...board.final, steps: [before({ status: "failed" })] } };
    reopenFinal(none, { decided: true });
    expect(none.final).toBeUndefined();
  });
});

describe("final tests by case", () => {
  /** The proposer places red cases; its other turns stay the usual ones. */
  function onBlame(w: ReturnType<typeof world>, answer: (prompt: string) => string | Promise<string>) {
    const usual = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => (turn.label === "Tìm luồng gây lỗi" ? answer(prompt) : usual(turn, prompt));
  }
  /** A suite of `ids`; `verdict` says how a case ends each time it runs. */
  function suiteWorld(ids: string[], verdict: (id: string, times: number) => string, final = [suite]) {
    const w = world([{ id: "L1" }]);
    w.board.checks.final = final;
    const times = new Map<string, number>();
    w.command.run = (argv) => {
      if (argv[0] !== "e2e") return OK;
      const at = argv.indexOf("--only");
      const chosen = at < 0 ? ids : argv[at + 1]!.split(",");
      const lines = chosen.map((id) => {
        times.set(id, (times.get(id) ?? 0) + 1);
        return `ADE-CASE ${verdict(id, times.get(id)!)}`;
      });
      return { ...OK, output: [...chosen.map((id) => `ADE-CASE planned ${id}`), ...lines].join("\n") };
    };
    const runs = () => w.events.filter((event) => event.startsWith("e2e"));
    return { w, runs };
  }
  const blameCase = (more = {}) => (prompt: string) =>
    block("ade_assign", { flows: [{ id: "L1", reason: "wrong", cases: [...new Set([...prompt.matchAll(/^ADE-CASE failed (\w+)/gm)].map(([, id]) => id))], ...more }], open: [] });

  it("is red when a case is red although the command ends well, then runs that case before the whole suite", async () => {
    const { w, runs } = suiteWorld(["1", "2", "3"], (id, times) => (id === "2" && times === 1 ? `failed 2 HTTP 403` : `passed ${id}`));
    onBlame(w, blameCase());
    await w.start();
    expect(runs()).toEqual(["e2e", "e2e --only 2"]);
    expect(w.flow("L1")).toMatchObject({ returns: 1, bugs: [{ id: "BUG-1" }] });
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
    expect(w.board.final!.steps[0]!.cases!.map(({ status }) => status)).toEqual(["passed", "passed", "passed"]);
  });

  it("only corrects the test when the test is wrong: no debate, no bug, no return", async () => {
    const { w, runs } = suiteWorld(["1", "2"], (id, times) => (id === "2" && times === 1 ? `failed 2 premium does not fit` : `passed ${id}`));
    onBlame(w, blameCase({ fault: "test" }));
    const prompts: string[] = [];
    w.reply.executor = (_turn, prompt) => {
      prompts.push(prompt);
      return "done";
    };
    await w.start();
    expect(w.count("proposer:L1")).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("## Wrong tests\n- TEST-1: wrong\nLog: ADE-CASE failed 2 premium does not fit");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0, bugs: [], sendBacks: [], testFaults: 1, weakTests: [] });
    expect(w.flow("L1").testFault).toBeUndefined();
    expect(w.count("test-review:L1")).toBe(2);
    expect(runs()).toEqual(["e2e", "e2e --only 2"]);
  });

  it("opens a flow for a bug of the product that no flow covers, then runs its cases first", async () => {
    const { w, runs } = suiteWorld(["1", "2"], (id) => (id === "2" && w.board.flows.length === 1 ? "failed 2 the button shows" : `passed ${id}`));
    w.run.goal = "Fix what the cases find.";
    const drafts: string[] = [];
    onBlame(w, (prompt) => {
      expect(prompt).toContain("## Goal of the job\nFix what the cases find.");
      return block("ade_assign", { flows: [{ id: "NEW", question: "When may the button show?", reason: "page.vue:9 ignores the owner", cases: ["2"] }], open: [] });
    });
    const usual = w.reply.proposer!;
    w.reply.proposer = (turn, prompt) => {
      if (turn.flowId === "L2") drafts.push(prompt);
      return usual(turn, prompt);
    };
    await w.start();
    expect(w.run.tasksPlan[1]).toMatchObject({ id: "L2", title: "When may the button show?" });
    expect(drafts[0]).toContain("page.vue:9 ignores the owner\n\nLog: ADE-CASE failed 2 the button shows");
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 0 });
    expect(w.flow("L2").phase).toBe("passed");
    expect(runs()).toEqual(["e2e", "e2e --only 2"]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("tells only the flow that owns the runner how it has to work", async () => {
    const w = world([{ id: "L1", files: ["tools/e2e-orders/"] }, { id: "L2" }]);
    w.board.checks.final = [suite];
    const prompts = new Map<string, string>();
    w.reply.executor = ({ flowId }, prompt) => {
      prompts.set(flowId!, prompt);
      return "done";
    };
    await w.start();
    expect(prompts.get("L1")).toContain("ADE-CASE planned <id>");
    expect(prompts.get("L2")).not.toContain("ADE-CASE");
  });

  it("has new browser tests run on Lightpanda and lets Chrome judge what is red, also without single cases", async () => {
    const w = world([{ id: "L1", files: ["tools/e2e-orders/"] }, { id: "L2" }]);
    w.board.checks.final = [step("full", ["e2e"])];
    const prompts = new Map<string, string>();
    w.reply.executor = ({ flowId }, prompt) => {
      prompts.set(flowId!, prompt);
      return "done";
    };
    await w.start();
    expect(prompts.get("L1")).toContain("agent-browser --engine lightpanda");
    expect(prompts.get("L1")).toContain("The result of Chrome counts");
    expect(prompts.get("L1")).toContain("A suite that is there already keeps its tool");
    expect(prompts.get("L1")).not.toContain("ADE-CASE");
    expect(prompts.get("L2")).not.toContain("lightpanda");
  });

  it("debates after all when correcting the test did not help three times", async () => {
    const { w } = suiteWorld(["1"], (id, times) => (times <= 4 ? `failed ${id} still` : `passed ${id}`));
    onBlame(w, blameCase({ fault: "test" }));
    await w.start();
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.flow("L1")).toMatchObject({ phase: "passed", returns: 1, testFaults: 0 });
  });

  it("stops at ten red cases in a row, repeats only those, then runs the rest", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => `c${index}`);
    const { w, runs } = suiteWorld(ids, (id, times) => (times === 1 ? `failed ${id}` : `passed ${id}`));
    let seen: FlowCase[] = [];
    onBlame(w, (prompt) => {
      seen = structuredClone(w.board.final!.steps[0]!.cases!);
      return blameCase()(prompt);
    });
    await w.start();
    expect(seen.filter(({ status }) => status === "failed")).toHaveLength(10);
    expect(seen.filter(({ status }) => status === "planned")).toHaveLength(20);
    expect(runs()).toEqual(["e2e", `e2e --only ${ids.slice(0, 10).join(",")}`, `e2e --only ${ids.slice(10).join(",")}`]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("runs every sample before the first full suite", async () => {
    const more = { caseArgs: ["--only", "{cases}"] };
    const final = [step("A", ["e2e", "A"], more), step("sample A", ["e2e", "A", "--only", "1"]), step("B", ["e2e", "B"], more), step("sample B", ["e2e", "B", "--only", "2"])];
    const { w, runs } = suiteWorld(["1", "2"], (id) => `passed ${id}`, final);
    await w.start();
    expect(runs()).toEqual(["e2e A --only 1", "e2e B --only 2", "e2e A", "e2e B"]);
    expect(w.board.final!.steps.map(({ name }) => name)).toEqual(["A", "sample A", "B", "sample B"]);
  });

  it("runs no case twice that passed in the sample or in an earlier round", async () => {
    const more = { caseArgs: ["--only", "{cases}"] };
    const final = [step("sample", ["e2e", "--only", "1,2"]), step("full", ["e2e"], more)];
    const { w, runs } = suiteWorld(["1", "2", "3", "4"], (id, times) => (id === "2" && times === 1 ? "failed 2 no" : `passed ${id}`), final);
    const fake = w.command.run!;
    const skipped: (string | undefined)[] = [];
    // This runner leaves out what ADE says is done.
    w.command.run = (argv, onLine, env) => {
      const done = env?.ADE_DONE_CASES;
      if (argv.join(" ") === "e2e") skipped.push(done);
      return done ? fake([...argv, "--only", "3,4"], onLine) : fake(argv, onLine);
    };
    onBlame(w, blameCase());
    await w.start();
    // A red sample does not hold the full command, which leaves out both results of the sample.
    expect(runs()).toEqual(["e2e --only 1,2", "e2e", "e2e --only 2"]);
    expect(skipped).toEqual(["1,2"]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
    expect(w.board.final!.steps[1]!.cases!.map(({ id, status }) => `${id} ${status}`)).toEqual(["1 passed", "2 passed", "3 passed", "4 passed"]);
  });

  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const until = async (ready: () => boolean) => {
    while (!ready()) await tick();
  };
  const executed = (w: ReturnType<typeof world>) => w.count("executor:L1");

  it("goes on after red cases and has the runner corrected meanwhile", async () => {
    const w = world([{ id: "L1", files: ["tools/e2e-orders/"] }]);
    w.board.checks.final = [suite];
    onBlame(w, blameCase({ fault: "test" }));
    w.command.run = async (argv, onLine) => {
      if (argv[0] !== "e2e" || argv.length > 1) return { ...OK, output: argv[0] === "e2e" ? argv[2]!.split(",").map((id) => `ADE-CASE passed ${id}`).join("\n") : "" };
      for (const id of ["1", "2", "3", "4", "5"]) onLine!(`ADE-CASE planned ${id}`);
      for (const id of ["1", "2", "3"]) onLine!(`ADE-CASE failed ${id} wrong date`);
      await until(() => w.flow("L1").testFaults === 1 && w.flow("L1").phase === "passed");
      onLine!("ADE-CASE passed 4");
      return { ...OK, output: "ADE-CASE passed 5" };
    };
    await w.start();
    expect(w.events.filter((event) => event.startsWith("e2e"))).toEqual(["e2e", "e2e --only 1,2,3"]);
    expect(w.board.finalRounds).toMatchObject([{ round: 1, returned: ["L1"] }]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("starts no command while the runner is half changed", async () => {
    const w = world([{ id: "L1", files: ["tools/e2e-orders/"] }, { id: "L2" }]);
    const ctx = createContext(w.deps, { signal: new AbortController().signal, formal: false, formalDir: "formal", maxAgents: 4 });
    const contract = { answer: "a", rules: [], tests: [], reuse: [], decisions: [] };
    Object.assign(w.flow("L1"), { phase: "coding", contract: { ...contract, files: ["tools/e2e-orders/", "formal/flows/L1/"] } });
    // Product code that waits to be written does not touch the runner.
    Object.assign(w.flow("L2"), { phase: "asking", contract: { ...contract, files: ["src/L2.ts"] } });
    let rested = false;
    const wait = runnerAtRest(ctx).then(() => (rested = true));
    for (let turn = 0; turn < 5; turn += 1) await tick();
    expect(rested).toBe(false);
    w.flow("L1").phase = "passed";
    await wait;
    expect([w.flow("L1"), w.flow("L2")].map((flow) => ownsOnlyRunner(ctx, flow))).toEqual([true, false]);
  });

  it("debates a bug of the product meanwhile, but writes no code before the run has ended", async () => {
    const w = world([{ id: "L1" }]);
    w.board.checks.final = [suite];
    onBlame(w, blameCase());
    let before = 0;
    w.command.run = async (argv, onLine) => {
      if (argv[0] !== "e2e" || argv.length > 1) return { ...OK, output: argv[0] === "e2e" ? "ADE-CASE passed 1\nADE-CASE passed 2\nADE-CASE passed 3" : "" };
      before = executed(w);
      for (const id of ["1", "2", "3"]) onLine!(`ADE-CASE failed ${id} refused`);
      await until(() => w.flow("L1").phase === "ready");
      for (let turn = 0; turn < 50; turn += 1) await tick();
      expect(w.flow("L1").phase).toBe("ready");
      expect(executed(w)).toBe(before);
      return { ...OK, output: "ADE-CASE passed 4" };
    };
    await w.start();
    expect(executed(w)).toBe(before + 1);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("applies fixes between two suites, but one case that stays red does not keep the next suite waiting", async () => {
    const more = { caseArgs: ["--only", "{cases}"] };
    const final = [step("A", ["e2e", "A"], more), step("B", ["e2e", "B"], more)];
    const { w, runs } = suiteWorld(["1", "2"], (id, times) => (id === "2" && times <= 2 ? `failed 2 no` : `passed ${id}`), final);
    onBlame(w, blameCase());
    await w.start();
    expect(runs()).toEqual(["e2e A", "e2e A --only 2", "e2e B", "e2e A --only 2"]);
    expect(w.board.finalRounds.map(({ returned }) => returned)).toEqual([["L1"], ["L1"]]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 3 });
  });

  it("looks once at red cases with the same message, and stops only when ten come in a row", async () => {
    const ids = Array.from({ length: 24 }, (_, index) => `c${index}`);
    const { w, runs } = suiteWorld(ids, (id, times) => (times === 1 && Number(id.slice(1)) % 2 === 0 ? `failed ${id} HTTP 400 for order ${id.slice(1)}` : `passed ${id}`));
    onBlame(w, blameCase());
    await w.start();
    expect(runs()).toEqual(["e2e", `e2e --only ${ids.filter((_id, index) => index % 2 === 0).join(",")}`]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
    expect(w.board.final!.steps[0]!.cases).toHaveLength(24);
  });

  it("goes on with the next suite when nobody can fix a red case, then asks the person", async () => {
    const more = { caseArgs: ["--only", "{cases}"] };
    const { w, runs } = suiteWorld(["1", "2"], (id) => (id === "2" ? "failed 2 no" : `passed ${id}`), [step("A", ["e2e", "A"], more), step("B", ["e2e", "B"], more)]);
    onBlame(w, () => block("ade_assign", { flows: [], open: ["case 2 needs shared code"] }));
    await w.start();
    expect(runs()).toEqual(["e2e A", "e2e B"]);
    expect(w.board.final).toMatchObject({ status: "failed", round: 1, open: ["case 2 needs shared code"] });
  });

  it("runs red cases again when a flow was corrected before the restart", async () => {
    const { w, runs } = suiteWorld(["1", "2"], (id) => `passed ${id}`);
    Object.assign(w.flow("L1"), { phase: "passed" });
    w.board.final = { status: "running", changed: true, round: 1, open: [], steps: [{ name: "full", status: "running", listed: true, cases: [entry("1", "passed"), entry("2", "failed")] }] };
    await w.start();
    expect(runs()).toEqual(["e2e --only 2"]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 2 });
  });

  it("goes on with the open cases after a restart, also when a flow changed", async () => {
    const cut = () => {
      const made = suiteWorld(["1", "2", "3"], (id) => `passed ${id}`);
      Object.assign(made.w.flow("L1"), { phase: "passed" });
      made.w.board.final = { status: "running", round: 2, open: [], steps: [{ name: "full", status: "running", cases: [entry("1", "passed"), entry("2", "planned"), entry("3", "planned")] }] };
      return made;
    };
    const same = cut();
    await same.w.start();
    expect(same.runs()).toEqual(["e2e --only 2,3"]);
    expect(same.w.board.final).toMatchObject({ status: "passed", round: 2, steps: [{ cases: [{ id: "1" }, { id: "2" }, { id: "3" }] }] });
    const changed = cut();
    Object.assign(changed.w.flow("L1"), { phase: "drafting" });
    await changed.w.start();
    expect(changed.runs()).toEqual(["e2e --only 2,3"]);
    expect(changed.w.board.final).toMatchObject({ status: "passed", round: 3 });
  });

  it("places what was red when it is cut off after the run, without running it again on the same code", async () => {
    const { w, runs } = suiteWorld(["1", "2"], (id) => `passed ${id}`);
    Object.assign(w.flow("L1"), { phase: "passed" });
    const red = { ...entry("2", "failed"), why: "HTTP 403" };
    w.board.final = { status: "running", round: 2, open: [], steps: [{ name: "full", status: "failed", listed: true, cases: [entry("1", "passed"), red] }] };
    onBlame(w, (prompt) => {
      expect(prompt).toContain("### full\n$ e2e\nADE-CASE failed 2 HTTP 403");
      expect(runs()).toEqual([]);
      return blameCase()(prompt);
    });
    await w.start();
    expect(runs()).toEqual(["e2e --only 2"]);
    expect(w.board.final).toMatchObject({ status: "passed", round: 3 });
  });

  it("passes with an undecided case, but leaves the result to the person", async () => {
    const { w } = suiteWorld(["1", "19"], (id) => (id === "19" ? "undecided 19 the role has no right to create" : `passed ${id}`));
    await w.start();
    expect(w.board.final!.status).toBe("passed");
    expect(isRunGreen(w.run)).toBe(false);
    expect(finalGateSummary(w.run)).toContain("full: 2/2 case, 1 chờ chốt");
    expect(finalGateSummary(w.run)).toContain("## Case chờ bạn chốt\n- 19: the role has no right to create");
    w.board.final!.steps[0]!.cases = [entry("1", "passed")];
    expect(isRunGreen(w.run)).toBe(true);
  });

  it("reads no cases from unit tests, which may print such lines themselves", async () => {
    const { w, runs } = suiteWorld(["8"], () => "failed 8 example", [{ ...step("unit", ["e2e"]), kind: "unit" as never }]);
    await w.start();
    expect(runs()).toEqual(["e2e"]);
    expect(w.board.final).toMatchObject({ status: "passed", steps: [{ status: "passed" }] });
    expect(w.board.final!.steps[0]!.cases).toBeUndefined();
  });

  it("leaves a command without case lines as it was", async () => {
    const w = world([{ id: "L1" }]);
    w.board.checks.final = [suite];
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "e2e" || !broken) return OK;
      broken = false;
      return bad("FAIL page");
    };
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "broken", evidence: "FAIL page", root: true }], open: [] });
    await w.start();
    expect(w.count("e2e")).toBe(2);
    expect(w.board.final!.steps[0]!.cases).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("follows a real runner: stops it, lets it put its data back, then runs single cases", async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ade-cases-")));
    try {
      // Red as long as there is no file `fixed`; notes every start and every clean end.
      await writeFile(
        path.join(dir, "run.mjs"),
        `import { appendFileSync, existsSync } from "node:fs";
const at = process.argv.indexOf("--only");
const ids = at < 0 ? Array.from({ length: 14 }, (_, i) => "c" + i) : process.argv[at + 1].split(",");
const note = (text) => appendFileSync("log.txt", text + "\\n");
note("start " + ids.length);
process.on("SIGTERM", () => { console.log("ADE-CASE failed cut by the stop"); note("restored"); process.exit(1); });
for (const id of ids) console.log("ADE-CASE planned " + id);
const ok = existsSync("fixed");
for (const id of ids) {
  await new Promise((resolve) => setTimeout(resolve, 15));
  console.log("ADE-CASE " + (ok ? "passed " : "failed ") + id);
}
await new Promise((resolve) => setTimeout(resolve, ok ? 0 : 5000));
process.exit(ok ? 0 : 1);
`,
      );
      const w = world([{ id: "L1" }]);
      w.board.checks.final = [step("full", [process.execPath, "run.mjs"], { caseArgs: ["--only", "{cases}"] })];
      const fake = w.deps.command;
      w.deps.command = (argv, options) => (argv[1] === "run.mjs" ? runCommand(argv, { ...options, cwd: dir }) : fake(argv, options));
      onBlame(w, async (prompt) => {
        await writeFile(path.join(dir, "fixed"), "");
        expect(prompt).toContain("ADE-CASE failed c9");
        expect(prompt).not.toContain("ADE-CASE failed cut");
        return blameCase()(prompt);
      });
      await w.start();
      const [first, restored, again, all] = (await readFile(path.join(dir, "log.txt"), "utf8")).split("\n");
      expect([first, restored]).toEqual(["start 14", "restored"]);
      const [red, rest] = [again, all].map((line) => Number(line!.split(" ")[1]));
      expect(red).toBeGreaterThanOrEqual(10);
      expect(red! + rest!).toBe(14);
      expect(w.board.final!.steps[0]!.cases!.filter(({ status }) => status === "passed")).toHaveLength(14);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
