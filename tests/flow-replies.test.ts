import { describe, expect, it } from "vitest";
import {
  type FlowPlan,
  hasContractAnchor,
  isComplete,
  parseAssignment,
  parseCodeReport,
  parseContract,
  parseContractReview,
  parseFlowPlan,
  type Parsed,
  replyGist,
  vacuousAgreement,
} from "../server/flows/replies";
import type { WorkspaceTargetInput } from "../shared/contracts";
import { block, contractReply, type FakeFlow, flowsReply, QUESTION } from "./support/fake-job";

const target = (cwd: string, extra: Partial<WorkspaceTargetInput> = {}): WorkspaceTargetInput => ({
  workspaceId: `wks_${cwd.slice(1)}`,
  cwd,
  name: cwd.slice(1),
  projectName: cwd.slice(1),
  isGit: true,
  targetRole: "full",
  ...extra,
});
const APP = target("/app");
const problemOf = (parsed: Parsed<unknown>) => (parsed.ok ? null : parsed.problem);

describe("parseFlowPlan", () => {
  const read = (cwd: string, flows?: FakeFlow[], extra?: Record<string, unknown>) =>
    parseFlowPlan(flowsReply(cwd, flows, extra), [APP, target("/docs", { targetRole: "docs_only" })]);
  const planOf = (parsed: Parsed<FlowPlan>) => {
    if (!parsed.ok) throw new Error(parsed.problem);
    return parsed.value;
  };

  it("reads flows, cleans their files and drops what does not belong", () => {
    const plan = planOf(
      read("app", [{ id: "L 1", title: "A", files: ["./src/a.ts", "/app/tests/"], dependsOn: ["L-1", "L2"] }, { id: "L2", title: "B" }], {
        questions: [{ flow: "L-1", ...QUESTION }, ""],
        alreadyDone: ["REQ-4"],
        checks: { groups: [{ id: "g", flows: ["L-1", "L2"], test: { name: "t", argv: ["vitest", "{tests}"] } }], final: [{ name: "unit", argv: ["npm", "test"] }] },
      }),
    );
    expect(plan.tasks[0]).toMatchObject({
      id: "L-1",
      targetCwd: "/app",
      targetWorkspaceId: "wks_app",
      files: ["src/a.ts", "tests/"],
      dependsOn: ["L2"],
      acceptanceCriteria: ["Done"],
    });
    expect(plan).toMatchObject({ questions: [{ flow: "L-1", question: QUESTION }], alreadyDone: ["REQ-4"], spec: null });
  });

  it("takes the specification", () => {
    const raw = flowsReply("/app", undefined, { spec: { title: "T", markdown: "# Rules" } });
    expect(planOf(parseFlowPlan(raw, [APP])).spec).toEqual({ title: "T", markdown: "# Rules" });
  });

  it("takes the difficulty of each flow and how many agents work at once", () => {
    const flows = [{ id: "L1", title: "A", difficulty: "Very hard" }, { id: "L2", title: "B" }, { id: "L3", title: "C", difficulty: "extreme" }];
    const plan = (parallel: unknown) => planOf(parseFlowPlan(flowsReply("/app", flows, { flows: flows.map((flow) => ({ ...flow, files: ["src/"] })), parallel }), [APP]));
    expect([...plan(3).difficulty.values()]).toEqual(["very_hard", "normal", "normal"]);
    expect([3, 99, 0, "many"].map((wanted) => plan(wanted).parallel)).toEqual([3, 16, 6, 6]);
  });

  const twice: FakeFlow[] = [{ id: "L1", title: "A" }, { id: "L1", title: "B" }];
  const circle: FakeFlow[] = [{ id: "L1", title: "A", dependsOn: ["L2"] }, { id: "L2", title: "B", dependsOn: ["L1"] }];
  const checks = (test: string[], final: unknown[] = [{ name: "unit", argv: ["npm", "test"] }], flowIds = ["L1"]) => ({
    checks: { groups: [{ id: "g", flows: flowIds, test: { name: "t", argv: test } }], final },
  });
  it.each<[string, Parsed<FlowPlan>, string]>([
    ["documents are not a place for code", read("/docs"), "must be one of: /app."],
    ["an unknown directory", read("/other"), "must be one of: /app."],
    ["unclear files", read("/app", [{ id: "L1", title: "A", files: ["**"] }]), "`files` of L1"],
    ["the same id twice", read("/app", twice), "Two flows have the id L1."],
    ["a missing dependency", read("/app", [{ id: "L1", title: "A", dependsOn: ["L9"] }]), "does not exist: L9."],
    ["a circle", read("/app", circle), "in a circle: L1, L2."],
    ["no flows", read("/app", []), "at least one flow"],
    ["a test command that cannot select tests", read("/app", undefined, checks(["vitest"])), '"{tests}"'],
    ["a shell command", read("/app", undefined, checks(["sudo", "{tests}"])), "is not allowed"],
    ["no final tests", read("/app", undefined, checks(["vitest", "{tests}"], [])), "`final`"],
    ["final tests outside the worktree", read("/app", undefined, checks(["vitest", "{tests}"], [{ name: "e2e", argv: ["npm"], cwd: "../x" }])), "inside the worktree"],
    ["case arguments that select nothing", read("/app", undefined, checks(["vitest", "{tests}"], [{ name: "e2e", argv: ["e2e"], caseArgs: ["--only"] }])), '"{cases}"'],
    ["a flow nobody tests", read("/app", undefined, checks(["vitest", "{tests}"], undefined, ["L2"])), "check L1"],
    ["a question for no flow", read("/app", undefined, { questions: ["Who?"] }), "`questions`"],
    ["no block", parseFlowPlan('{"flows":[]}', [APP]), "<ade_flows>"],
  ])("sends back %s", (_case, parsed, problem) => {
    expect(problemOf(parsed)).toContain(problem);
  });
});

describe("answers during the debate, the code and the final tests", () => {
  it("treats every concern as blocking unless it is marked minor", () => {
    const review = parseContractReview(
      block("ade_contract_review", {
        summary: "s",
        concerns: ["plain", { text: "big" }, { text: "small", severity: "Minor" }, { severity: "minor" }],
        reopen: [{ id: "L2", reason: "contradicts" }, { id: "L3" }],
      }),
    );
    expect(review).toMatchObject({ ok: true, value: { blocking: ["plain", "big"], minor: ["small"], reopen: [{ id: "L2", reason: "contradicts" }] } });
    expect(problemOf(parseContractReview(block("ade_contract_review", { summary: "s" })))).toContain("`concerns`");
  });

  it("reads what a coder is missing; a plain report is fine", () => {
    expect(parseCodeReport("Coded and compiled.", "/app", "L1")).toEqual({ needFiles: [], contractProblem: "", modelRemark: "" });
    expect(parseCodeReport(block("ade_code", { needFiles: ["/app/src/b.ts"], contractProblem: "R1 is impossible" }), "/app", "L1")).toEqual({
      needFiles: ["src/b.ts"],
      contractProblem: "R1 is impossible",
      modelRemark: "",
    });
  });

  it.each([
    ["formal/flows/L11/ nằm trong files nhưng là mô hình đã chứng minh, chỉ đọc; không sửa", true],
    ["Contract yêu cầu sửa approveFlag trong formal/flows/L11 cho khớp cấp 0. Phần code và test đã xong.", true],
    ["R3 cannot hold, see formal/flows/L11/Model.antt", false],
    ["formal/flows/L1/ belongs to another flow", false],
  ])("does not send a flow back because of its read-only model: %s", (contractProblem, onlyModel) => {
    const report = parseCodeReport(block("ade_code", { needFiles: ["formal/flows/L11/"], contractProblem }), "/app", "L11");
    expect(report).toEqual({ needFiles: [], contractProblem: onlyModel ? "" : contractProblem, modelRemark: onlyModel ? contractProblem : "" });
  });

  it("wants a place for every failure of the final tests", () => {
    const read = (value: unknown) => parseAssignment(block("ade_assign", value), ["L1"]);
    expect(read({ flows: [{ id: "L1", reason: "null check" }] })).toEqual({ ok: true, value: { flows: [{ id: "L1", reason: "null check" }], open: [], newFlow: "", run: [] } });
    expect(problemOf(read({ flows: [{ id: "L7", reason: "x" }] }))).toContain('"L7" does not');
    expect(problemOf(read({ flows: [] }))).toContain("needs a place");
  });

  it("keeps an `open` entry that is an object or a single text, as agents often write them", () => {
    const open = (value: unknown) => {
      const parsed = parseAssignment(block("ade_assign", { flows: [], open: value }), ["L1"]);
      return parsed.ok ? parsed.value.open : parsed.problem;
    };
    expect(open([{ test: "ModuleDagTest.policy", reason: "there before the job" }, "port 8080 is taken"])).toEqual([
      "ModuleDagTest.policy: there before the job",
      "port 8080 is taken",
    ]);
    expect(open([{ failure: "IT", tests: ["AIT", "BIT"], known: true }])).toEqual(["IT: AIT, BIT"]);
    expect(open("only the machine")).toEqual(["only the machine"]);
    expect(open([{}, { known: true }, " "])).toContain("needs a place");
  });

  it("runs only final commands the job has, and only for a direction", () => {
    const read = (value: unknown, commands?: string[]) => parseAssignment(block("ade_assign", value), ["L1"], commands);
    expect(read({ flows: [], run: ["unit"] }, ["unit", "e2e"])).toMatchObject({ ok: true, value: { run: ["unit"] } });
    expect(problemOf(read({ flows: [], run: ["rm"] }, ["unit", "e2e"]))).toContain('"rm" is none');
    expect(read({ flows: [], open: ["x"], run: ["unit"] })).toMatchObject({ ok: true, value: { run: [] } });
  });

  it("reads a note or a direction as before, whatever it says in `evidence`", () => {
    const parsed = parseAssignment(block("ade_assign", { flows: [{ id: "L1", reason: "blue", evidence: "anything" }], open: [] }), ["L1"]);
    expect(parsed).toEqual({ ok: true, value: { flows: [{ id: "L1", reason: "blue" }], open: [], newFlow: "", run: [] } });
    expect(problemOf(parseAssignment(block("ade_assign", { flows: [], open: [] }), ["L1"]))).toContain("needs a place");
  });

  it("shortens an answer to one line for the lists", () => {
    expect(replyGist(contractReply(["a.ts"]))).toEqual({ summary: "It works like this", agrees: false });
    expect(replyGist(block("ade_contract_review", { summary: "fine", concerns: [] }))).toEqual({ summary: "fine", agrees: true });
    expect(replyGist("Coded\n  it.<ade_code>{}</ade_code>")).toEqual({ summary: "Coded it.", agrees: false });
  });
});

describe("hasContractAnchor and vacuousAgreement", () => {
  const contract = {
    answer: "a",
    inputs: [],
    outputs: [],
    errors: [],
    rules: [{ id: "R1", text: "rule" }],
    files: ["src/a.ts", "src/widgets/"],
    reuse: [],
    tests: [{ selector: "tests/a.test.ts", covers: ["R1"] }],
    untestedBugs: [],
  };
  const review = (value: Record<string, unknown>) => {
    const parsed = parseContractReview(block("ade_contract_review", { summary: "", concerns: [], ...value }));
    if (!parsed.ok) throw new Error(parsed.problem);
    return parsed.value;
  };

  it("accepts citations of rule ids, test selectors and files, rejects vagueness", () => {
    expect(hasContractAnchor("R1 holds because a.test.ts covers it", contract)).toBe(true);
    expect(hasContractAnchor("checked src/a.ts and the widgets dir", contract)).toBe(true);
    expect(hasContractAnchor("looks good, ship it", contract)).toBe(false);
    expect(hasContractAnchor("R10 is fine", contract)).toBe(false);
  });

  it("flags only agreements that cite nothing", () => {
    expect(vacuousAgreement(review({ summary: "fine" }), contract)).toBe(true);
    expect(vacuousAgreement(review({ summary: "R1 verified against tests/a.test.ts" }), contract)).toBe(false);
    expect(vacuousAgreement(review({ summary: "fine", concerns: [{ text: "R2 missing" }] }), contract)).toBe(false);
    expect(vacuousAgreement(review({ summary: "fine" }), undefined)).toBe(false);
  });
});

describe("the case or the place of a blocking concern", () => {
  const full = { input: "empty list", wrong: "returns 0", right: "returns []" };
  const concern = (value: Record<string, unknown>) => parseContractReview(block("ade_contract_review", { summary: "s", concerns: [value] }));

  it.each<[string, Record<string, unknown>, boolean]>([
    ["a case with three filled fields", { text: "t", case: full }, true],
    ["a case with an empty right result", { text: "t", case: { ...full, right: " " } }, false],
    ["a case with an empty wrong result", { text: "t", case: { ...full, wrong: "" } }, false],
    ["a case with an empty input", { text: "t", case: { ...full, input: "  " } }, false],
    ["a place that names a path", { text: "t", where: "src/a.ts" }, true],
    ["a place that names a code name", { text: "t", where: "mayApprove" }, true],
    ["a place that names a rule R1", { text: "t", where: "R1" }, true],
    ["a place that names a requirement REQ-1", { text: "t", where: "REQ-1" }, true],
    ["a place that names a flow L2", { text: "t", where: "L2" }, true],
    ["a place that names a case CASE-1", { text: "t", where: "CASE-1" }, true],
    ["a place that names a property FP-1", { text: "t", where: "FP-1" }, true],
    ["a place that names a bug BUG-1", { text: "t", where: "BUG-1" }, true],
    ["a place that is only the word contract", { text: "t", where: "contract" }, false],
    ["a text with no place", { text: "t", where: "trùng code có sẵn" }, false],
    ["neither a case nor a place", { text: "t" }, false],
  ])("counts %s as complete: %s", (_label, value, complete) => {
    const parsed = concern(value);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(isComplete(parsed.value.objections[0]!)).toBe(complete);
  });

  it("keeps the split review's blocking concerns as they are, without a case", () => {
    const parsed = parseContractReview(block("ade_contract_review", { summary: "s", concerns: [{ severity: "blocking", text: "two questions" }] }));
    expect(parsed).toMatchObject({ ok: true, value: { blocking: ["two questions"], objections: [{ text: "two questions" }] } });
  });

  const contractWith = (tests: Array<{ selector: string; covers: string[] }>, declinedCases?: Array<{ id: string; reason: string }>) =>
    block("ade_contract", {
      answer: "a",
      rules: [{ id: "R1", text: "rule" }],
      files: ["src/a.ts", "tests/a.test.ts"],
      tests,
      ...(declinedCases ? { declinedCases } : {}),
    });

  it("accepts a contract only when every case is covered by a test or declined, also on its last reply", () => {
    const CASES = ["CASE-1", "CASE-2", "CASE-3"];
    const states = ["covered", "declined", "open"] as const;
    for (const last of [false, true]) {
      for (const first of states) {
        for (const second of states) {
          for (const third of states) {
            const picked = [first, second, third];
            const covers = ["R1", ...CASES.filter((_, index) => picked[index] === "covered")];
            const declined = CASES.flatMap((id, index) => (picked[index] === "declined" ? [{ id, reason: "not wanted" }] : []));
            const parsed = parseContract(contractWith([{ selector: "tests/a.test.ts", covers }], declined.length > 0 ? declined : undefined), "/app", {
              formal: false,
              formalFiles: "",
              cases: CASES,
              last,
            });
            expect({ picked, last, ok: parsed.ok }).toEqual({ picked, last, ok: picked.every((state) => state !== "open") });
            if (!parsed.ok) expect(parsed.problem).toContain("CASE-");
          }
        }
      }
    }
  });
});
