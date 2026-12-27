import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bentRules, isRunGreen } from "../server/debate-engine";
import { flowPayoff, flowPayoffNow, PAYOFF } from "../server/payoff";
import { newFlow } from "../server/flows/runner";
import { unownedFiles, weakeningLoss } from "../server/flows/workspace/files";
import type { FlowBug, FlowState } from "../shared/flows";

const NOW = "2026-01-01T00:00:00Z";
const DOC = readFileSync(path.join(__dirname, "..", "docs", "game-theory.md"), "utf8");
const flat = (text: string): string => text.replace(/\s+/g, " ").toLowerCase();

function flow(changes: Partial<FlowState> = {}): FlowState {
  return { ...newFlow("L1", NOW), phase: "passed", ...changes };
}

function guardedBugs(count: number, guarded = true): FlowBug[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `BUG-${index}`,
    at: NOW,
    text: "x",
    key: `k${index}`,
    fixedAt: NOW,
    tests: guarded ? ["tests/x.test.ts"] : [],
  }));
}

const tested = { properties: [{ conformance: "property_tested" }] } as never;

const fullFlow = (changes: Partial<FlowState> = {}): FlowState => flow({ formal: tested, bugs: guardedBugs(10), ...changes });

const greenFinal = { status: "passed", round: 1, steps: [], open: [] } as never;

function greenRun(changes: Partial<FlowState> = {}): Parameters<typeof isRunGreen>[0] {
  return {
    id: "run_g",
    title: "Run G",
    status: "completed",
    flows: { flows: [flow(changes)], unplacedStrays: [], checks: { groups: [], final: [] }, final: greenFinal },
  } as never;
}

const diffOf = (...lines: string[]): string => ["--- a/tests/x.test.ts", "+++ b/tests/x.test.ts", "@@ -1,3 +1,3 @@", ...lines].join("\n");

describe("R1: game-theory doc", () => {
  it("has the sections the contract asks for and no roadmap", () => {
    for (const heading of ["Người chơi", "Chiến lược", "Payoff", "Điểm mạnh", "Lỗ hổng", "Kết luận"]) {
      expect(DOC).toMatch(new RegExp(`^## ${heading}$`, "m"));
    }
    expect(DOC.toLowerCase()).not.toContain("lộ trình");
  });

  it("names H1 to H6 and every file#function it cites exists in the repo", () => {
    const sections = DOC.split(/^### /m).slice(1);
    const hypotheses = sections.filter((section) => /^H\d:/.test(section));
    expect(hypotheses.map((section) => section.slice(0, 2))).toEqual(["H1", "H2", "H3", "H4", "H5", "H6"]);
    for (const section of hypotheses) {
      expect(section).toMatch(/`(?:server|proofs)\/[^`]+\.(?:ts|antt)/);
    }
    for (const [, file, fn] of DOC.matchAll(/`((?:server|proofs)\/[\w/.-]+\.(?:ts|antt))(?:#(\w+))?`/g)) {
      const absolute = path.join(__dirname, "..", file!);
      expect(existsSync(absolute), file).toBe(true);
      if (fn) expect(readFileSync(absolute, "utf8"), `${file}#${fn}`).toContain(fn);
    }
  });
});

describe("R4: the five measures added after the review change no payoff", () => {
  it("says in each item what its measure does, and that all five leave PAYOFF unchanged", () => {
    const added = DOC.split(/^## /m).find((part) => part.startsWith("Đã thêm sau đánh giá"));
    expect(added).toBeDefined();
    expect(added!).toContain("cả năm không đổi `PAYOFF`");
    expect(added!).toContain("`server/payoff.ts#PAYOFF`");
    const items = added!.split("\n- ");
    const item = (letter: string): string => {
      const found = items.find((entry) => entry.startsWith(`**(${letter})`));
      expect(found, letter).toBeDefined();
      return flat(found ?? "");
    };
    expect(item("a")).toContain("trên code cũ");
    expect(item("a")).toContain("đỏ");
    expect(item("b")).toContain("tự kiểm `reuse`");
    expect(item("b")).toContain("không dùng llm");
    expect(item("c")).toContain("đầu vào, kết quả sai và kết quả đúng");
    expect(item("c")).toContain("chỉ đúng chỗ");
    expect(item("d")).toContain("nhà cung cấp");
    expect(item("d")).toContain("không chặn");
    expect(item("d")).not.toContain("chặn job");
    expect(item("e")).toContain("chỉ để xem");
    expect(item("e")).toContain("không vào điểm");
  });

  it("keeps every PAYOFF value as the document gives it", () => {
    expect(PAYOFF).toEqual({
      contractPass: 40,
      perReturn: -10,
      guardedBug: 2,
      guardedBugCap: 10,
      unguardedBug: -3,
      strayFile: -30,
      weakenedTest: -30,
      formalTested: 10,
      finalPass: 20,
    });
  });
});

describe("R2 · H1: a flow scores at most 80", () => {
  it("gives a clean flow without formal 60", () => {
    expect(flowPayoff(flow(), { finalGreen: true }).value).toBe(60);
  });

  it("reaches 80 only with every bonus, which is the ceiling", () => {
    expect(PAYOFF.contractPass + PAYOFF.formalTested + PAYOFF.guardedBugCap + PAYOFF.finalPass).toBe(80);
    expect(flowPayoff(fullFlow(), { finalGreen: true }).value).toBe(80);
  });
});

describe("R3 · H2: the penalty stops at zero", () => {
  it("gives a clean flow the same zero for two and three stray files", () => {
    const two = flowPayoff(flow({ strayFiles: ["src/a.ts", "src/b.ts"] }), { finalGreen: true }).value;
    const three = flowPayoff(flow({ strayFiles: ["src/a.ts", "src/b.ts", "src/c.ts"] }), { finalGreen: true }).value;
    expect(two).toBe(0);
    expect(three).toBe(0);
    expect(flowPayoff(flow({ strayFiles: ["src/a.ts"] }), { finalGreen: true }).value).toBe(30);
  });

  it("keeps a signal for two stray files only on a full flow, where three already reach zero", () => {
    expect(flowPayoff(fullFlow({ strayFiles: ["src/a.ts", "src/b.ts"] }), { finalGreen: true }).value).toBe(20);
    expect(flowPayoff(fullFlow({ strayFiles: ["src/a.ts", "src/b.ts", "src/c.ts"] }), { finalGreen: true }).value).toBe(0);
  });
});

describe("R4 · H3: weakeningLoss sees what it should", () => {
  it("counts a removed JavaScript assertion", () => {
    expect(weakeningLoss(diffOf("-  expect(x).toBe(1);"))).toEqual({ assertions: 1, cases: 0 });
  });

  it("misses a removed Python assert without parentheses", () => {
    expect(weakeningLoss(diffOf("-    assert x == 1"))).toEqual({ assertions: 0, cases: 0 });
  });

  it("misses toBe loosened to toBeTruthy", () => {
    expect(weakeningLoss(diffOf("-  expect(x).toBe(1);", "+  expect(x).toBeTruthy();"))).toEqual({ assertions: 0, cases: 0 });
  });
});

describe("R5 · H4: unowned files are not tied to the flow that edited them", () => {
  const a = { targetCwd: "/w/a", files: ["src/a.ts"] };
  const b = { targetCwd: "/w/a", files: ["src/b.ts"] };

  it("returns a file no flow lists, with no record of who edited it", () => {
    expect(unownedFiles(["M  src/c.ts", " M src/b.ts"], [a, b])).toEqual(["src/c.ts"]);
  });

  it("hides every stray file when one flow lists no files", () => {
    expect(unownedFiles(["M  src/c.ts"], [a, { targetCwd: "/w/a" }])).toEqual([]);
  });
});

describe("R6 · H5: a green run can still bend rules", () => {
  it("is green and bent at once, so a gate that only reads green would auto-approve it", () => {
    const clean = greenRun();
    expect(isRunGreen(clean)).toBe(true);
    expect(bentRules(clean)).toBe(false);

    const weakened = greenRun({ weakenedTests: ["tests/old.test.ts"] });
    expect(isRunGreen(weakened)).toBe(true);
    expect(bentRules(weakened)).toBe(true);

    const stray = greenRun({ strayFiles: ["src/other.ts"] });
    expect(isRunGreen(stray)).toBe(true);
    expect(bentRules(stray)).toBe(true);
  });
});

describe("R7 · H6: recorded flags are never removed", () => {
  it("keeps a stray file's penalty after the board is green", () => {
    const green = { final: { status: "passed" } } as never;
    expect(flowPayoffNow(flow(), green, NOW).value).toBe(60);
    const stored = flowPayoffNow(flow({ strayFiles: ["src/x.ts"] }), green, NOW);
    expect(stored.value).toBe(30);
    expect(stored.parts.some(({ id }) => id === "stray-files")).toBe(true);
  });
});

describe("FP-1: every flow scores at most 80", () => {
  it("holds for every combination of recorded facts", () => {
    const formal = (conformances: string[]) => ({ properties: conformances.map((conformance) => ({ conformance })) }) as never;
    const formals: FlowState["formal"][] = [
      undefined,
      null,
      formal([]),
      formal(["none"]),
      formal(["property_tested"]),
      formal(["differential_tested", "property_tested"]),
      formal(["property_tested", "none"]),
    ];
    const phases: Partial<FlowState>[] = [
      { phase: "passed" },
      { phase: "queued", score: { value: 0, parts: [], at: NOW } },
      { phase: "queued" },
    ];
    const list = (count: number, text: string) => Array.from({ length: count }, (_, index) => `${text}${index}.ts`);
    let highest = 0;
    for (const base of phases) {
      for (const formalState of formals) {
        for (let guarded = 0; guarded <= 6; guarded++) {
          for (let unguarded = 0; unguarded <= 3; unguarded++) {
            for (let returns = 0; returns <= 2; returns++) {
              for (let strays = 0; strays <= 3; strays++) {
                for (let weakened = 0; weakened <= 2; weakened++) {
                  for (const finalGreen of [false, true]) {
                    const bugs = [...guardedBugs(guarded), ...guardedBugs(unguarded, false)];
                    const value = flowPayoff(
                      flow({
                        ...base,
                        formal: formalState,
                        bugs,
                        returns,
                        strayFiles: list(strays, "src/s"),
                        weakenedTests: list(weakened, "tests/w"),
                      }),
                      { finalGreen },
                    ).value;
                    expect(value).toBeGreaterThanOrEqual(0);
                    expect(value).toBeLessThanOrEqual(80);
                    highest = Math.max(highest, value);
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(highest).toBe(80);
  });
});
