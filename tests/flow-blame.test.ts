import { describe, expect, it } from "vitest";
import { type Assignment, parseAssignment, type Parsed } from "../server/flows/replies";
import { block } from "./support/fake-job";
import { bad, OK, world } from "./support/flow-world";

const IDS = ["L1", "L2", "L3", "L4"];
const LOG = [
  "### unit",
  "$ unit",
  "FAIL tests/L1.test.ts > rejects another unit",
  "    \u001b[31mFAIL\u001b[39m  tests/L2.test.ts > keeps the old permission",
  "AssertionError: expected 200 to be 409",
];

const read = (flows: unknown[], last = false, open: string[] = []): Parsed<Assignment> =>
  parseAssignment(block("ade_assign", { flows, open }), IDS, [], { lines: LOG, last });

const valueOf = (parsed: Parsed<Assignment>): Assignment => {
  if (!parsed.ok) throw new Error(parsed.problem);
  return parsed.value;
};

const L1_LINE = "FAIL tests/L1.test.ts > rejects another unit";
const L2_LINE = "FAIL tests/L2.test.ts > keeps the old permission";

describe("red cases named by id", () => {
  const CASES = [
    "ADE-CASE failed 11 HTTP 403 995",
    "ADE-CASE failed 116 HTTP 400 COINSURANCE | issue: HTTP 400 COINSURANCE",
    "ADE-CASE failed 653 HTTP 403 995",
    "2026-12-29 row 116",
    "ADE-CASE failed 116 HTTP 400 COINSURANCE | issue: HTTP 400 COINSURANCE | amendment: HTTP 400",
  ];
  const place = (flows: unknown[], open: string[] = [], last = false) => parseAssignment(block("ade_assign", { flows, open }), IDS, [], { lines: CASES, last });

  it("takes ids for whole lines, one line per case, and keeps the fault", () => {
    const parsed = place([{ id: "L1", reason: "data", cases: ["11", 116], fault: "test" }, { id: "L2", reason: "rule", cases: ["653"] }]);
    expect(valueOf(parsed).flows).toEqual([
      { id: "L1", reason: "data", evidence: `${CASES[0]}\n${CASES[1]}`, fault: "test" },
      { id: "L2", reason: "rule", evidence: CASES[2] },
    ]);
  });

  it("knows the case of a line that was shortened when it was copied", () => {
    const parsed = place([{ id: "L1", reason: "data", evidence: "ADE-CASE failed 116 HTTP 400 - an old error", cases: ["11", "653"] }]);
    expect(valueOf(parsed).flows[0]!.evidence!.split("\n")).toHaveLength(3);
  });

  it("asks for the cases nobody took, and lists them for the person on the last reply", () => {
    const flows = [{ id: "L1", reason: "data", cases: ["116"] }];
    const open = ["Case 653: the database was down"];
    expect(place(flows, open)).toMatchObject({ ok: false, problem: expect.stringContaining("no place yet: 11.") });
    expect(valueOf(place(flows, open, true)).open).toEqual([...open, "Case đỏ chưa rõ do luồng nào: 11."]);
  });

  it("takes a new flow only from the final tests, with its question", () => {
    const flows = [{ id: "NEW", question: "Who may issue?", reason: "Scope.java:490", cases: ["11", "116", "653"] }];
    const read = (entries: unknown[], mayAdd: boolean) =>
      parseAssignment(block("ade_assign", { flows: entries, open: [] }), IDS, [], { lines: CASES, last: false, mayAdd });
    expect(valueOf(read(flows, true))).toMatchObject({ flows: [], added: [{ question: "Who may issue?", reason: "Scope.java:490" }] });
    expect(read(flows, false)).toMatchObject({ ok: false, problem: expect.stringContaining("NEW") });
    expect(read([{ ...flows[0], question: "" }], true)).toMatchObject({ ok: false, problem: expect.stringContaining("`question`") });
  });

  it("does not take a case that is not red", () => {
    expect(place([{ id: "L1", reason: "data", cases: ["11", "116", "653", "7"] }])).toMatchObject({ ok: false, problem: expect.stringContaining("L1") });
  });

  it("sends a case two flows name only to its root", () => {
    const parsed = place([{ id: "L1", reason: "a", cases: ["11", "116"], root: true }, { id: "L2", reason: "b", cases: ["11"] }, { id: "L3", reason: "c", cases: ["653"] }]);
    expect(valueOf(parsed)).toMatchObject({ flows: [{ id: "L1" }, { id: "L3" }], spared: [{ id: "L2", root: "L1" }] });
  });
});

describe("evidence of a flow sent back by the final tests", () => {
  it.each([
    ["the whole line", L1_LINE, L1_LINE],
    ["the coloured line with its indent and spaces", "  \u001b[31mFAIL\u001b[39m  tests/L2.test.ts   > keeps the old permission  ", L2_LINE],
    ["the line with its indent, as the log shows it", "    FAIL tests/L1.test.ts > rejects another unit", L1_LINE],
  ])("accepts %s as evidence and keeps it as one plain line", (_name, evidence, plain) => {
    expect(valueOf(read([{ id: "L1", reason: "rule", evidence, root: true }])).flows).toEqual([{ id: "L1", reason: "rule", evidence: plain }]);
  });

  it.each([
    ["a heading ADE adds", "### unit"],
    ["a command ADE adds", "$ unit"],
    ["a part of a line", "rejects another unit"],
    ["a line that is too short", "FAIL"],
    ["a line without letters", "1234567 890"],
    ["a line the log does not have", "FAIL tests/L3.test.ts > nothing"],
    ["nothing at all", ""],
  ])("does not take %s", (_name, evidence) => {
    const parsed = read([{ id: "L1", reason: "rule", evidence, root: true }]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problem).toContain("L1");
  });

  it("asks again for the evidence once, and on the last reply sends the wrong entry to open", () => {
    const wrong = { id: "L3", reason: "a guess", evidence: "made up line" };
    const right = { id: "L1", reason: "rule", evidence: L1_LINE, root: true };
    expect(read([right, wrong])).toMatchObject({ ok: false });
    expect(valueOf(read([right, wrong], true))).toEqual({
      flows: [{ id: "L1", reason: "rule", evidence: L1_LINE }],
      open: [expect.stringContaining("L3: a guess")],
      newFlow: "",
      run: [],
      spared: [],
    });
  });

  it("keeps the open items the agent wrote next to the ones it could not prove", () => {
    expect(valueOf(read([{ id: "L1", reason: "rule", evidence: L1_LINE, root: true }], false, ["The machine ran out of memory."]))).toMatchObject({
      open: ["The machine ran out of memory."],
    });
  });
});

describe("several flows that cite one line", () => {
  it("sends back only the root and spares the others", () => {
    expect(
      valueOf(
        read([
          { id: "L1", reason: "rule", evidence: L1_LINE, root: true },
          { id: "L2", reason: "same line", evidence: L1_LINE },
        ]),
      ),
    ).toMatchObject({ flows: [{ id: "L1", reason: "rule", evidence: L1_LINE }], spared: [{ id: "L2", root: "L1" }] });
  });

  it("does not take a line with no root, or with two roots, until the last reply", () => {
    const cited = [
      { id: "L1", reason: "a", evidence: L1_LINE },
      { id: "L2", reason: "b", evidence: L1_LINE },
    ];
    expect(read(cited)).toMatchObject({ ok: false });
    expect(read([...cited.map((entry) => ({ ...entry, root: true }))])).toMatchObject({ ok: false });
    expect(valueOf(read(cited, true))).toEqual({
      flows: [],
      open: [expect.stringContaining("L1: a"), expect.stringContaining("L2: b")],
      newFlow: "",
      run: [],
      spared: [],
    });
  });

  it("blames a flow once when it cites the same line twice, and each line of one flow with its own evidence", () => {
    const L2_ROOT = { id: "L2", reason: "second", evidence: L2_LINE, root: true };
    const value = valueOf(read([{ id: "L1", reason: "first", evidence: L1_LINE, root: true }, { id: "L1", reason: "again", evidence: L1_LINE }, L2_ROOT]));
    expect(value.flows.map(({ id }) => id)).toEqual(["L1", "L1", "L2"]);
    expect(value.spared).toEqual([]);
  });

  it("does not spare a flow that another line blames", () => {
    const value = valueOf(
      read([
        { id: "L1", reason: "shared", evidence: L1_LINE, root: true },
        { id: "L2", reason: "also shared", evidence: L1_LINE },
        { id: "L2", reason: "own", evidence: L2_LINE, root: true },
      ]),
    );
    expect(value.flows.map(({ id, evidence }) => [id, evidence])).toEqual([
      ["L1", L1_LINE],
      ["L2", L2_LINE],
    ]);
    expect(value.spared).toEqual([]);
  });

  it("names the flows that cite a line the same way in the problem it sends back", () => {
    const parsed = read([
      { id: "L1", reason: "a", evidence: L1_LINE },
      { id: "L2", reason: "b", evidence: L1_LINE },
    ]);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.problem).toContain("L1, L2");
  });
});

describe("what a final-test reply blames", () => {
  // A seeded generator: the same inputs in every run.
  let seed = 11;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

  it("blames a flow only with a line of the failures, and only when it is the root or the one flow citing that line", () => {
    for (let round = 0; round < 400; round += 1) {
      const lines = Array.from({ length: 1 + random(4) }, (_, index) => `FAIL tests/case${index}.test.ts > rule ${index}`);
      const evidences = [...lines, "not in the output", "### unit", "$ unit"];
      const flows = Array.from({ length: 1 + random(6) }, () => ({
        id: IDS[random(IDS.length)]!,
        reason: "reason",
        evidence: evidences[random(evidences.length)]!,
        root: random(3) === 0,
      }));
      const parsed = parseAssignment(block("ade_assign", { flows, open: [] }), IDS, [], { lines, last: true });
      expect(parsed.ok, `round ${round}`).toBe(true);
      const value = valueOf(parsed);
      const blamedIds = new Set(value.flows.map(({ id }) => id));
      for (const blamed of value.flows) {
        const citing = flows.filter(({ evidence }) => evidence === blamed.evidence);
        const cites = [...new Set(citing.map(({ id }) => id))];
        const roots = cites.filter((id) => citing.some((entry) => entry.id === id && entry.root));
        expect(lines, `round ${round}`).toContain(blamed.evidence);
        const holds = roots.length === 1 ? blamed.id === roots[0] : cites.length === 1 && blamed.id === cites[0];
        expect(holds, `round ${round}: ${JSON.stringify(flows)}`).toBe(true);
      }
      for (const { id, root } of value.spared ?? []) {
        expect(blamedIds.has(id), `round ${round}: spared ${id}`).toBe(false);
        expect(blamedIds.has(root), `round ${round}: root ${root}`).toBe(true);
      }
    }
  });
});

describe("the final tests in a job", () => {
  it("asks an agent once more about the evidence, and sends the flow back once the evidence matches", async () => {
    const w = world([{ id: "L1" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "unit" || !broken) return OK;
      broken = false;
      return bad("FAIL old.test.ts breaks");
    };
    const prompts: string[] = [];
    w.reply.reviewer = (_turn, prompt) => {
      prompts.push(prompt);
      const evidence = prompts.length === 1 ? "FAIL old.test.ts" : "FAIL old.test.ts breaks";
      return block("ade_assign", { flows: [{ id: "L1", reason: "breaks", evidence, root: true }], open: [] });
    };
    await w.start();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("ADE could not use your reply");
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.board.final?.status).toBe("passed");
  });

  it("keeps a flow whose evidence still does not match out of the send-backs, and puts the problem in open", async () => {
    const w = world([{ id: "L1" }]);
    w.command.run = (argv) => (argv[0] === "unit" ? bad("FAIL old.test.ts breaks") : OK);
    w.reply.reviewer = () => block("ade_assign", { flows: [{ id: "L1", reason: "breaks", evidence: "FAIL old.test.ts", root: true }], open: [] });
    await w.start();
    expect(w.count("proposer:L1")).toBe(1);
    expect(w.board.final).toMatchObject({ status: "failed", open: [expect.stringContaining("L1: breaks")] });
    expect(w.board.finalRounds).toEqual([{ round: 1, at: expect.any(String), returned: [] }]);
  });

  it("records every failed final round, with the flows it returned", async () => {
    const w = world([{ id: "L1" }, { id: "L2" }]);
    let broken = true;
    w.command.run = (argv) => {
      if (argv[0] !== "unit" || !broken) return OK;
      broken = false;
      return bad("FAIL shared.test.ts breaks");
    };
    w.reply.reviewer = () =>
      block("ade_assign", {
        flows: [
          { id: "L1", reason: "shared rule", evidence: "FAIL shared.test.ts breaks", root: true },
          { id: "L2", reason: "also", evidence: "FAIL shared.test.ts breaks" },
        ],
        open: [],
      });
    await w.start();
    expect(w.board.finalRounds).toEqual([{ round: 1, at: expect.any(String), returned: ["L1"] }]);
    expect(w.count("proposer:L1")).toBe(2);
    expect(w.count("proposer:L2")).toBe(1);
    expect(w.flow("L2").history.some(({ text }) => text.includes("do L1"))).toBe(true);
    expect(w.board.final?.status).toBe("passed");
  });
});
