/** Reads a test run against the old code: red only when the test named by the bug failed on a wrong comparison, not on missing code (REQ-1, L2). */
import type { CommandResult } from "../workspace/command";
import { ANSI, linesNaming } from "../workspace/judge";

export type RedReading = { result: "red" | "green" } | { result: "unknown"; reason: string };

type RunFacts = Pick<CommandResult, "ok" | "output" | "stalled">;

/** A failing block: its head lines open it, the lines after them are its body (R3). */
interface Block {
  heads: string[];
  body: string[];
}

const STOPPED = /stopped after \d+(?:\.\d+)? minutes?$/;
const NO_TESTS = /No test files found|No tests to run|collected 0 items/;
const RAN_TESTS = /Tests run: [1-9]|\b[1-9]\d* passed\b/;
const COMPARISON = /AssertionError|AssertionFailedError|ComparisonFailure|expect\(received\)|- assert /;
const MISSING_CODE = /COMPILATION ERROR|cannot find symbol|error TS\d{4}|SyntaxError|Failed to resolve import|Cannot find module|ImportError|ModuleNotFoundError|is not a function|is not defined|has no attribute/;
const HEAD = /^FAIL(?:ED)?\b|<<< (?:FAILURE|ERROR)!|FAILED$/;

const unknown = (reason: string): RedReading => ({ result: "unknown", reason });

/** A line with the `[ERROR]` prefix of build logs and the spaces around it removed. */
const tidy = (line: string): string => line.trim().replace(/^\[ERROR\]\s*/, "").trim();

/** Splits the failures of a plain output into blocks. Head lines next to each other share one block. */
function blocksOf(plain: string): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  let afterHead = false;
  for (const line of plain.split("\n").map(tidy)) {
    if (/^FAILED\b/.test(line) && line.includes(" - ")) {
      blocks.push({ heads: [line], body: [] });
      current = undefined;
      afterHead = false;
    } else if (HEAD.test(line)) {
      if (current && afterHead) current.heads.push(line);
      else {
        current = { heads: [line], body: [] };
        blocks.push(current);
      }
      afterHead = true;
    } else {
      afterHead = false;
      current?.body.push(line);
    }
  }
  return blocks;
}

/** The last name of a selector: `#bar` and `::bar` give `bar`; a selector without one gives nothing. */
const nameOf = (selector: string): string | undefined => selector.match(/(?:#|::)([^#:]+)$/)?.[1]?.trim() || undefined;

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The head names the selected test: its file, and its name when the selector has one, as a whole word. */
function namesTest(head: string, selectors: readonly string[]): boolean {
  return selectors.some((selector) => {
    if (linesNaming([head], [selector]).length === 0) return false;
    const name = nameOf(selector);
    return name === undefined || new RegExp(`(?<!\\w)${escapeRe(name)}(?!\\w)`).test(head);
  });
}

/** R4 and R5 for one block: a head names the test, the block shows a comparison, and no sign of missing code. */
function redBlock({ heads, body }: Block, selectors: readonly string[]): boolean {
  const text = [...heads, ...body];
  return heads.some((head) => namesTest(head, selectors)) && text.some((line) => COMPARISON.test(line)) && !text.some((line) => MISSING_CODE.test(line));
}

/** Reads one run of the test that the bug names. `selectors` are the `covers` tests as written in the contract. */
export function readRed(run: RunFacts, selectors: string[]): RedReading {
  const plain = run.output.replace(ANSI, "");
  if (run.stalled) return unknown("lệnh bị treo: không ghi gì và không dùng CPU, nên không kết luận được");
  if (STOPPED.test(plain.trim())) return unknown("lệnh bị dừng vì chạy quá lâu, nên không kết luận được");
  if (run.ok) {
    return NO_TESTS.test(plain) && !RAN_TESTS.test(plain) ? unknown("không có test nào được chạy, nên không kết luận được") : { result: "green" };
  }
  if (blocksOf(plain).some((block) => redBlock(block, selectors))) return { result: "red" };
  return unknown(
    MISSING_CODE.test(plain)
      ? "không biên dịch được hoặc thiếu hàm mới, nên không kết luận được"
      : "không thấy phép so sánh sai của test này",
  );
}
