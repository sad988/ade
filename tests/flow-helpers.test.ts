import { describe, expect, it, vi } from "vitest";
import { ModelStats } from "../client/components/ModelStats";
import { askingFlows, flowCounts, flowFindings, flowWaitsFor, formatMinutes, modelStatText, pairStatLines } from "../client/lib/flow-helpers";
import { sortFlows, stepMarks } from "../client/lib/work-helpers";
import { newFlow } from "../server/flows/runner";
import type { ModelStatRow, PairStatRow, WorkspaceTaskPlan } from "../shared/contracts";
import { FLOW_PHASE_LABELS, FlowContractSchema, type FlowPhase, type FlowState, MIN_MODEL_FLOWS } from "../shared/flows";
import { storedFlows } from "./support/fake-job";

const stats = vi.hoisted(() => ({ query: { data: undefined as unknown, isError: false } }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => () => undefined }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => stats.query }));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));

const task = (id: string, extra: Partial<WorkspaceTaskPlan> = {}): WorkspaceTaskPlan => ({
  id,
  title: id,
  description: "",
  targetCwd: "/app",
  acceptanceCriteria: [],
  dependsOn: [],
  ...extra,
});

describe("flow helpers", () => {
  it("counts flows by what they are doing", () => {
    const flows = (["passed", "asking", "drafting", "proving", "coding", "queued"] as const).map((phase) => ({ phase }));
    expect(flowCounts(flows)).toBe("1/6 đạt · 1 hỏi bạn · 2 tranh luận · 1 code · 1 chờ test");
    expect(flowCounts([])).toBe("0/0 đạt");
  });

  describe("what a flow waits for", () => {
    const run = storedFlows([task("L1", { files: ["src/a.ts"] }), task("L2", { files: ["src/a.ts"], dependsOn: ["L1"] })], "ready");
    const waits = (phase: FlowPhase, first: Partial<FlowState>, board = {}) => {
      const [one, two] = run.flows!.flows as [FlowState, FlowState];
      const flow = { ...two, phase, blockedBy: phase === "queued" ? ["L1"] : [] };
      return flowWaitsFor(flow, { tasksPlan: run.tasksPlan, flows: { ...run.flows!, ...board, flows: [{ ...one, ...first }, flow] } });
    };
    it.each([
      ["the contract it builds on", waits("reviewing", { phase: "asking" }), "Chờ contract của L1"],
      ["nothing once that is locked", waits("reviewing", { phase: "coding" }), null],
      ["a file somebody edits", waits("ready", { phase: "coding", holdsFiles: true }), "Chờ L1 vì cùng sửa file"],
      ["nothing once the file is free", waits("ready", { phase: "passed" }), null],
      ["the setup", waits("ready", {}, { setupDone: false }), "Chờ chuẩn bị môi trường"],
      ["code that does not compile", waits("queued", { phase: "coding" }), "Chờ L1 sửa xong lỗi biên dịch"],
      ["nothing while it works", waits("coding", {}), null],
    ])("%s", (_case, text, expected) => {
      expect(text).toBe(expected);
    });
  });

  it("offers questions only while the job runs", () => {
    const { flows } = storedFlows([task("L1")], "asking");
    expect(askingFlows({ status: "executing", flows }).map(({ id }) => id)).toEqual(["L1"]);
    expect(askingFlows({ status: "canceled", flows })).toEqual([]);
  });

  it("names the check of the tests and puts it right after the questions", () => {
    expect(FLOW_PHASE_LABELS.checking).toBe("Critic soi test");
    expect(flowCounts([{ phase: "asking" }, { phase: "checking" }])).toBe("0/2 đạt · 1 hỏi bạn · 1 soi test");
    expect(sortFlows([{ phase: "passed" }, { phase: "testing" }, { phase: "checking" }, { phase: "asking" }]).map(({ phase }) => phase)).toEqual([
      "asking",
      "checking",
      "testing",
      "passed",
    ]);
  });

  it("shows the check of the tests as the test step", () => {
    expect(stepMarks({ phase: "checking" })).toEqual(["passed", "passed", "passed", "working"]);
    expect(stepMarks({ phase: "checking" }, true)).toEqual(["passed", "passed", "passed", "waiting"]);
  });

  it("tells one row of the model statistics in a line", () => {
    const row: ModelStatRow = {
      role: "critic",
      model: "a/x",
      difficulty: "hard",
      flows: 12,
      score: null,
      returns: 1.25,
      weakTests: 0,
      falseClaims: 3,
      flags: 2,
      codeLines: null,
      testLines: null,
    };
    expect(modelStatText(row)).toBe(
      "Phản biện · a/x · Khó: 12 luồng · chưa có điểm · trung bình 1.3 lần trả về · 0 test yếu · 3 lần nói sai là không có · 2 cờ · dòng code chưa đo được dòng · dòng test chưa đo được dòng",
    );
  });

  it("says a row has too few flows only below ten flows, and gives the numbers it has", () => {
    expect(MIN_MODEL_FLOWS).toBe(10);
    const row: ModelStatRow = {
      role: "proposer",
      model: "b/y",
      difficulty: "normal",
      flows: 9,
      score: 71.46,
      returns: 0,
      weakTests: 0,
      falseClaims: 0,
      flags: 0,
      codeLines: 12.4,
      testLines: 3.6,
    };
    expect(modelStatText(row)).toBe(
      "Đề xuất · b/y · Thường: 9 luồng · chưa đủ dữ liệu · điểm 71.5 · trung bình 0 lần trả về · 0 test yếu · 0 cờ · dòng code 12 · dòng test 4",
    );
    expect(modelStatText({ ...row, flows: 10 })).toBe(
      "Đề xuất · b/y · Thường: 10 luồng · điểm 71.5 · trung bình 0 lần trả về · 0 test yếu · 0 cờ · dòng code 12 · dòng test 4",
    );
  });

  describe("the statistics of provider pairs", () => {
    const pair = (extra: Partial<PairStatRow> = {}): PairStatRow => ({
      pair: "different-provider",
      difficulty: "hard",
      flows: 12,
      score: 71.46,
      returns: 1.25,
      weakTests: 0.5,
      ...extra,
    });

    it("tells one pair in a line, with its label and the numbers it has", () => {
      expect(pairStatLines([pair()])).toEqual([
        "Khó · Khác nhà cung cấp: 12 luồng · điểm 71.5 · trung bình 1.3 lần trả về · 0.5 test yếu",
      ]);
    });

    it("says a missing score is missing, and a thin group is thin, with its numbers", () => {
      expect(pairStatLines([pair({ pair: "same-provider", difficulty: "normal", flows: 9, score: null, returns: 0, weakTests: 0 })])).toEqual([
        "Thường · Cùng nhà cung cấp: 9 luồng · chưa đủ dữ liệu · chưa có điểm · trung bình 0 lần trả về · 0 test yếu",
      ]);
    });

    it("keeps one line per pair, in the order it was given", () => {
      const lines = pairStatLines([pair({ difficulty: "very_hard" }), pair({ pair: "same-provider", difficulty: "normal" }), pair({ difficulty: "hard" })]);
      expect(lines.map((line) => line.split(":")[0])).toEqual(["Rất khó · Khác nhà cung cấp", "Thường · Cùng nhà cung cấp", "Khó · Khác nhà cung cấp"]);
    });

    it("says there are no flows with both models when nothing is given", () => {
      expect(pairStatLines([])).toEqual(["Chưa có luồng nào đủ thông tin model của cả hai vai."]);
    });

    it("says a group is thin exactly below MIN_MODEL_FLOWS, for every count of flows", () => {
      for (let flows = 0; flows <= 3 * MIN_MODEL_FLOWS; flows++) {
        const [line] = pairStatLines([pair({ flows })]);
        expect(line.includes("chưa đủ dữ liệu"), `flows ${flows}`).toBe(flows < MIN_MODEL_FLOWS);
        expect(line.startsWith(`Khó · Khác nhà cung cấp: ${flows} luồng`), `flows ${flows}`).toBe(true);
      }
    });

    describe("on the model statistics screen", () => {
      const TITLE = "Đề xuất và Phản biện: cùng hay khác nhà cung cấp";
      const theme = { colors: { foreground: "#111", foregroundMuted: "#777" }, fontSize: { sm: 12 } };
      const row: ModelStatRow = {
        role: "proposer",
        model: "a/x",
        difficulty: "normal",
        flows: 12,
        score: 70,
        returns: 0,
        weakTests: 0,
        falseClaims: 0,
        flags: 0,
        codeLines: null,
        testLines: null,
      };
      /** The text of every element the screen renders, in order, read from the element tree. */
      const renderedText = (node: unknown): string[] => {
        if (typeof node === "string") return [node];
        if (Array.isArray(node)) return node.flatMap(renderedText);
        if (node && typeof node === "object" && "props" in node) return renderedText((node as { props: { children?: unknown } }).props.children);
        return [];
      };
      const screen = (pairs: PairStatRow[], rows: ModelStatRow[] = [row]) => {
        stats.query = { data: { rows, pairs }, isError: false };
        const props = { host: { id: "host" }, theme } as unknown as Parameters<typeof ModelStats>[0];
        return renderedText(ModelStats(props));
      };

      it("shows one line per pair in the order the statistics came, without sorting or merging them", () => {
        const pairs: PairStatRow[] = [
          { pair: "different-provider", difficulty: "very_hard", flows: 12, score: 60, returns: 1, weakTests: 0 },
          { pair: "same-provider", difficulty: "normal", flows: 11, score: 70, returns: 0, weakTests: 1 },
          { pair: "same-provider", difficulty: "very_hard", flows: 10, score: null, returns: 2, weakTests: 0 },
          { pair: "different-provider", difficulty: "normal", flows: 9, score: 65, returns: 0.5, weakTests: 0 },
        ];
        const texts = screen(pairs);
        expect(texts.indexOf(TITLE)).toBeGreaterThan(-1);
        expect(texts.slice(texts.indexOf(TITLE) + 1)).toEqual([
          "Rất khó · Khác nhà cung cấp: 12 luồng · điểm 60 · trung bình 1 lần trả về · 0 test yếu",
          "Thường · Cùng nhà cung cấp: 11 luồng · điểm 70 · trung bình 0 lần trả về · 1 test yếu",
          "Rất khó · Cùng nhà cung cấp: 10 luồng · chưa có điểm · trung bình 2 lần trả về · 0 test yếu",
          "Thường · Khác nhà cung cấp: 9 luồng · chưa đủ dữ liệu · điểm 65 · trung bình 0.5 lần trả về · 0 test yếu",
        ]);
      });

      it("says no flow has both models when the pairs are empty, and still shows the title", () => {
        const texts = screen([]);
        expect(texts.slice(texts.indexOf(TITLE) + 1)).toEqual(["Chưa có luồng nào đủ thông tin model của cả hai vai."]);
      });

      it("shows no pair section while no flow has been measured yet", () => {
        expect(screen([{ pair: "same-provider", difficulty: "hard", flows: 9, score: null, returns: 0, weakTests: 0 }], [])).toEqual([
          "Chưa có luồng nào được đo.",
        ]);
      });
    });
  });

  it("writes durations", () => {
    expect([4_400, 125_000].map(formatMinutes)).toEqual(["4 giây", "2 phút 5 giây"]);
  });

  describe("what the Critic named in a flow", () => {
    const AT = "2026-01-01T00:00:00Z";
    const caseOne = { id: "CASE-1", at: AT, input: "empty title", wrong: "saves", right: "refuses" };
    const contract = (tests: { selector: string; covers: string[] }[], declinedCases?: { id: string; reason: string }[]) =>
      FlowContractSchema.parse({ answer: "a", files: ["src/a.ts"], tests, declinedCases });

    it.each<[string, FlowState["contract"], string]>([
      ["a test covers it, whatever the case of its code", contract([{ selector: "tests/a.test.ts", covers: ["case-1"] }, { selector: "tests/b.test.ts", covers: ["CASE-1"] }]), "test: tests/a.test.ts, tests/b.test.ts"],
      ["no test but a declined reason", contract([{ selector: "tests/c.test.ts", covers: ["R1"] }], [{ id: "case-1", reason: "not a bug" }]), "không nhận: not a bug"],
      ["a test and a declined reason, the test first", contract([{ selector: "tests/a.test.ts", covers: ["CASE-1"] }], [{ id: "CASE-1", reason: "not a bug" }]), "test: tests/a.test.ts"],
      ["neither", contract([{ selector: "tests/c.test.ts", covers: ["R1"] }]), "chưa có test"],
      ["no contract locked yet", undefined, "chưa có test"],
    ])("names what guards a wrong case when %s", (_name, locked, guard) => {
      const flow = { ...newFlow("L1", AT), cases: [caseOne], contract: locked };
      expect(flowFindings(flow)).toEqual([{ title: "Ca lỗi Critic nêu", items: [`CASE-1: empty title → sai: saves; đúng: refuses (${guard})`] }]);
    });

    it("lists the objections lowered to remarks with their number, after the wrong cases", () => {
      const flow = { ...newFlow("L1", AT), cases: [caseOne], softened: ["the title is checked twice", "the port is free"] };
      expect(flowFindings(flow).map(({ title }) => title)).toEqual(["Ca lỗi Critic nêu", "Phản biện thiếu ca, đã hạ thành góp ý (2)"]);
      expect(flowFindings({ ...flow, cases: [] })[0]).toEqual({
        title: "Phản biện thiếu ca, đã hạ thành góp ý (2)",
        items: ["the title is checked twice", "the port is free"],
      });
    });

    it("shows nothing for a flow without wrong cases or objections", () => {
      expect(flowFindings(newFlow("L1", AT))).toEqual([]);
    });
  });
});
