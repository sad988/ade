import { describe, expect, it } from "vitest";
import { readRed } from "../server/flows/workspace/red";

const SELECTED = ["tests/red.test.ts#compares"];
const ESC = "\u001b[31m";
const RESET = "\u001b[39m";
const STOP = "\nerror: npx stopped after 15 minutes";

const red = (output: string, selectors = SELECTED) => readRed({ ok: false, output }, selectors);
const green = (output: string) => readRed({ ok: true, output }, SELECTED);

describe("readRed (L2, REQ-1)", () => {
  it("R1: a stalled run or one stopped after N minutes is unknown, even with a comparison failure", () => {
    const failing = "FAIL  tests/red.test.ts > readRed > compares\nAssertionError: expected 1 to be 2";
    expect(readRed({ ok: false, stalled: true, output: failing }, SELECTED).result).toBe("unknown");
    expect(readRed({ ok: false, output: failing + STOP }, SELECTED).result).toBe("unknown");
    expect(readRed({ ok: true, stalled: true, output: "3 passed" }, SELECTED).result).toBe("unknown");
  });

  it("R2: a passing run is green, unless no test ran and no test count shows one", () => {
    expect(green("Tests  3 passed (3)")).toEqual({ result: "green" });
    expect(green("No test files found, exiting with code 1")).toMatchObject({ result: "unknown" });
    expect(green("collected 0 items")).toMatchObject({ result: "unknown" });
    expect(green("No tests to run")).toMatchObject({ result: "unknown" });
    expect(green("No tests to run\nTests run: 0, Failures: 0")).toMatchObject({ result: "unknown" });
    expect(green("collected 0 items\n0 passed")).toMatchObject({ result: "unknown" });
    expect(green("No tests to run\nTests run: 1, Failures: 0")).toEqual({ result: "green" });
    expect(green("collected 0 items\n3 passed in 0.12s")).toEqual({ result: "green" });
  });

  it("R3: colours are removed, and a line that starts FAILED with ' - ' is a block of its own", () => {
    expect(red(`${ESC} FAIL ${RESET} tests/red.test.ts > readRed > compares\nAssertionError: expected 1`)).toEqual({ result: "red" });
    expect(red("FAILED tests/red.test.ts::compares - AssertionError: boom")).toEqual({ result: "red" });
    // The comparison below the other failure belongs to that failure, not to the selected one.
    expect(red("FAIL  tests/red.test.ts > readRed > other\nAssertionError: x\nFAIL  tests/red.test.ts > readRed > compares\n    at readRed")).toMatchObject({ result: "unknown" });
    // Head lines next to each other share a block: the naming head and the comparison below both count.
    expect(
      red("[ERROR] Tests run: 2, Failures: 1 <<< FAILURE! in tests/red.test.ts\n[ERROR] tests/red.test.ts compares  <<< FAILURE!\norg.opentest4j.AssertionFailedError: expected: <1>"),
    ).toEqual({ result: "red" });
  });

  it("R3: a standalone FAILED line takes only itself; the lines after it do not join its block", () => {
    expect(red("FAILED tests/red.test.ts::compares - TypeError: boom\nFAILED tests/red.test.ts::other - assert 1 == 2")).toMatchObject({ result: "unknown" });
    expect(red("FAILED tests/red.test.ts::compares - TypeError: boom\nAssertionError: x")).toMatchObject({ result: "unknown" });
  });

  it("R3: adjacent head lines share one block, so a comparison under the second head counts for the first", () => {
    expect(red("FAIL  tests/red.test.ts > compares\nFAIL  tests/red.test.ts > other\nAssertionError: x")).toEqual({ result: "red" });
  });

  it("R3: a line that ends with FAILED opens a block", () => {
    expect(red("RedTest > compares() FAILED\norg.opentest4j.AssertionFailedError: x", ["RedTest#compares"])).toEqual({ result: "red" });
  });

  it("R3: '<<< ERROR!' opens a block too, so the next test's error is not read as part of the selected one", () => {
    const output = "RedTest.compares <<< FAILURE!\njava.lang.IllegalStateException: boom\nRedTest.other <<< ERROR!\njava.lang.AssertionError: x";
    expect(red(output, ["RedTest#compares"])).toMatchObject({ result: "unknown" });
    expect(red("RedTest.compares <<< ERROR!\njava.lang.AssertionError: x", ["RedTest#compares"])).toEqual({ result: "red" });
  });

  it("R3: lines before the first block are not part of any block", () => {
    expect(red("AssertionError: x\nFAIL  tests/red.test.ts > compares\nTypeError: boom")).toMatchObject({ result: "unknown" });
  });

  it.each([
    "AssertionError: expected 1 to be 2",
    "org.opentest4j.AssertionFailedError: expected: <1>",
    "org.junit.ComparisonFailure: expected:<a> but was:<b>",
    "expect(received).toBe(2)",
    "E       - assert 1 == 2",
  ])("R4: a block that names the test and shows the comparison '%s' is red", (detail) => {
    expect(red(`FAIL  tests/red.test.ts > readRed > compares\n${detail}`)).toEqual({ result: "red" });
  });

  it("R4: a failure of the test that shows no comparison is unknown, and the reason says so", () => {
    const result = red("FAIL  tests/red.test.ts > readRed > compares\nTypeError: boom");
    expect(result).toMatchObject({ result: "unknown" });
    expect(result.result === "unknown" && result.reason).toContain("không thấy phép so sánh sai");
  });

  it("R5: a different test that fails on a comparison beside a TypeError of the named test is unknown", () => {
    const output = "FAIL  tests/red.test.ts > readRed > bugTest\nTypeError: boom\nFAIL  tests/red.test.ts > readRed > other\nAssertionError: x";
    expect(red(output, ["tests/red.test.ts#bugTest"])).toMatchObject({ result: "unknown" });
  });

  it("R5: the same file with another test name is unknown; a name that only contains the selected one is too", () => {
    expect(red("FAIL  tests/red.test.ts > readRed > other\nAssertionError: x")).toMatchObject({ result: "unknown" });
    expect(red("FAIL  tests/red.test.ts > readRed > compares2\nAssertionError: x")).toMatchObject({ result: "unknown" });
  });

  it("R5: with a class in the selector, the last name counts: another test of the same class is unknown", () => {
    const selectors = ["tests/test_x.py::TestA::test_bug"];
    expect(red("FAILED tests/test_x.py::TestA::test_other - assert 1 == 2", selectors)).toMatchObject({ result: "unknown" });
    expect(red("FAILED tests/test_x.py::TestA::test_bug - assert 1 == 2", selectors)).toEqual({ result: "red" });
  });

  it("R5: a head of another file that names the test is unknown, with a file selector or a file and name selector", () => {
    const output = "FAIL  tests/other.test.ts > compares\nAssertionError: x";
    expect(red(output, ["tests/red.test.ts"])).toMatchObject({ result: "unknown" });
    expect(red(output, ["tests/red.test.ts#compares"])).toMatchObject({ result: "unknown" });
  });

  it("R5: the file and the name must be on the same head line, not on two adjacent heads", () => {
    const output = "FAIL  tests/red.test.ts > other\nFAIL  tests/other.test.ts > compares\nAssertionError: x";
    expect(red(output)).toMatchObject({ result: "unknown" });
  });

  it("R5: a selector without a name, or with '::', matches on its file and name", () => {
    expect(red("FAIL  tests/red.test.ts > readRed > compares\nAssertionError: x", ["tests/red.test.ts"])).toEqual({ result: "red" });
    expect(red("FAILED tests/red.test.ts::compares - AssertionError: x", ["tests/red.test.ts::compares"])).toEqual({ result: "red" });
  });

  it.each([
    "error TS2304: Cannot find name 'x'.",
    "cannot find symbol",
    "SyntaxError: Unexpected token",
    "Cannot find module './red'",
    "TypeError: x is not a function",
    "ReferenceError: x is not defined",
    "COMPILATION ERROR",
    "Failed to resolve import \"./red\" from \"tests/red.test.ts\"",
    "ImportError: cannot import name 'x'",
    "ModuleNotFoundError: No module named 'x'",
    "AttributeError: module 'red' has no attribute 'x'",
  ])("R6: a block with the sign '%s' is not red, and the reason says the code does not build", (sign) => {
    const result = red(`FAIL  tests/red.test.ts > readRed > compares\nAssertionError: x\n${sign}`);
    expect(result).toMatchObject({ result: "unknown" });
    expect(result.result === "unknown" && result.reason).toContain("biên dịch");
  });

  it("R6: a sign of missing code in another block does not hide the red block", () => {
    const output = "FAIL  tests/red.test.ts > readRed > other\nCannot find module 'y'\nFAIL  tests/red.test.ts > readRed > compares\nAssertionError: x";
    expect(red(output)).toEqual({ result: "red" });
  });

  it("R6: no failing block gives unknown, and without a sign of missing code the reason says the comparison is not seen", () => {
    expect(red("")).toMatchObject({ result: "unknown" });
    const result = red("crashed without a report");
    expect(result).toMatchObject({ result: "unknown" });
    expect(result.result === "unknown" && result.reason).toContain("không thấy phép so sánh sai");
  });

  it("FP-1 red-needs-assertion: over every short run made of these lines, red only when the run failed, did not stall or stop, and a block names the test and compares", () => {
    const pool = [
      "FAIL  tests/red.test.ts > readRed > compares",
      "FAIL  tests/red.test.ts > readRed > other",
      "AssertionError: expected 1 to be 2",
      "    at readRed (tests/red.test.ts:12:5)",
      "TypeError: x is not a function",
      "FAILED tests/red.test.ts::compares - AssertionError: boom",
      "Tests  2 passed (2)",
    ];
    const runs: string[][] = [[]];
    for (let length = 1; length <= 3; length += 1) {
      for (const previous of runs.filter((lines) => lines.length === length - 1)) {
        for (const line of pool) runs.push([...previous, line]);
      }
    }
    let reds = 0;
    let unknowns = 0;
    for (const lines of runs) {
      for (const ok of [false, true]) {
        for (const stalled of [false, true]) {
          for (const tail of ["", STOP]) {
            const output = lines.join("\n") + tail;
            const reading = readRed({ ok, stalled, output }, SELECTED);
            if (reading.result === "red") {
              reds += 1;
              expect(ok).toBe(false);
              expect(stalled).toBe(false);
              expect(tail).toBe("");
              expect(lines.some((line) => line.includes("compares") && /FAIL/.test(line))).toBe(true);
              expect(lines.some((line) => /AssertionError/.test(line))).toBe(true);
            } else if (reading.result === "unknown") {
              unknowns += 1;
            } else {
              expect(ok && !stalled && tail === "").toBe(true);
            }
          }
        }
      }
    }
    expect(reds).toBeGreaterThan(0);
    expect(unknowns).toBeGreaterThan(reds);
  });
});
