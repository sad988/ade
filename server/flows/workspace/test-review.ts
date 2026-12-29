/** The Critic's check of the tests of a flow whose contract tests are green, before the flow passes. */
import type { FlowState } from "../../../shared/flows";
import { extractTaggedOrJson } from "./text";

const TAG = "ade_test_review";
type Json = Record<string, unknown>;
const record = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();

/** A rule or a bug the tests must show. A bug excused by `untestedBugs` with no test that covers it is left out. */
interface ReviewItem {
  id: string;
  kind: "rule" | "bug";
  text: string;
}

function reviewItems(flow: FlowState): ReviewItem[] {
  const contract = flow.contract;
  const tests = contract?.tests ?? [];
  const excused = (id: string) =>
    (contract?.untestedBugs ?? []).some((entry) => same(entry.id, id)) && !tests.some(({ covers }) => covers.some((name) => same(name, id)));
  const items: ReviewItem[] = [
    ...(contract?.rules ?? []).map((rule): ReviewItem => ({ id: rule.id, kind: "rule", text: rule.text })),
    ...flow.bugs.filter((bug) => !excused(bug.id)).map((bug): ReviewItem => ({ id: bug.id, kind: "bug", text: bug.text })),
  ];
  return items.filter((item, index) => items.findIndex((other) => same(other.id, item.id)) === index);
}

/** The files of the flow as ADE read them just before the review (see `readFlowFiles`). */
interface SeenFiles {
  present: readonly string[];
  missing: readonly string[];
  tests: readonly { path: string; text: string }[];
}

interface TestReviewInput {
  flow: FlowState;
  cwd: string;
  /** The contract as text, from `contractText`. */
  contract: string;
  /** The directions of the person for this flow, from `directionsFor`; empty when there are none. */
  directions: string;
  seen: SeenFiles;
}

/** Characters of test files a prompt takes; a file that does not fit is named and the Critic opens it. */
const MAX_TEST_TEXT = 100_000;
const MAX_NAMED = 30;

const fenced = (content: string): string => {
  const longest = Math.max(2, ...[...content.matchAll(/`{3,}/g)].map(([ticks]) => ticks.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${content.replace(/\n$/, "")}\n${fence}`;
};

function seenText({ present, missing, tests }: SeenFiles, cwd: string): string {
  let left = MAX_TEST_TEXT;
  const shown: string[] = [];
  const long: string[] = [];
  for (const file of tests) {
    if (file.text.length > left) {
      long.push(`- ${file.path} (${file.text.length} characters)`);
      continue;
    }
    left -= file.text.length;
    shown.push(`### ${file.path}\n${fenced(file.text)}`);
  }
  if (present.length === 0 && missing.length === 0) return "";
  const others = present.filter((file) => !tests.some(({ path }) => path === file));
  const names = (files: readonly string[]) => [...files.slice(0, MAX_NAMED), ...(files.length > MAX_NAMED ? [`- … and ${files.length - MAX_NAMED} more`] : [])];
  return [
    `## Files of the flow now\nADE read these files in ${cwd} just now, after the tests ran green. This is their current state: do not judge them from memory or from another checkout, and do not say that one of them does not exist.`,
    ...shown,
    long.length > 0 ? `Also there, too long to show. Open them yourself:\n${names(long).join("\n")}` : "",
    others.length > 0 ? `Also there:\n${names(others.map((file) => `- ${file}`)).join("\n")}` : "",
    missing.length > 0 ? `Named in the contract but not there:\n${names(missing.map((file) => `- ${file}`)).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The objections of the last review to items that are still there. The Critic is new each time and would raise them again in other words. */
function earlierObjections(flow: FlowState, items: readonly ReviewItem[]): string {
  // A correction after the final tests is judged by itself, see "What changed".
  const seen = flow.testFaults > 0 ? [] : flow.weakSeen.filter(({ id }) => items.some((item) => same(item.id, id)));
  if (seen.length === 0) return "";
  return `## Objections of the last review
${seen.map(({ id, advice }) => `- ${id}: ${advice.replace(/\n/g, "\n  ")}`).join("\n")}

The tests were changed because of these, and the contract may have changed too; the contract above counts. Check each one first. It is answered when a test now fails on the wrong code it names: do not raise it again in other words. Set \`red: false\` for that item only when the objection still stands, and then name the exact input and assertion that is missing, or when other wrong code breaks the item and stays green.`;
}

/** Sent once the contract tests are green: the Critic judges whether they would catch the wrong code. */
export function testReviewPrompt({ flow, cwd, contract, directions, seen }: TestReviewInput): string {
  const items = reviewItems(flow);
  const tests = flow.contract?.tests ?? [];
  const example = { checks: [{ id: "R1", red: false, gap: "the wrong code that stays green", fix: "how the test must change" }] };
  return [
    `You are the Critic of flow ${flow.id}. Its contract tests are green. Check whether they would turn red if the code did what each item below says is wrong.`,
    `Working directory: ${cwd}`,
    directions,
    `## Contract\n${contract}`,
    `## Items to check\n${
      items.length > 0 ? items.map((item) => `- ${item.id} (${item.kind}): ${item.text}`).join("\n") : "None: the contract has no rules and no bugs to check."
    }`,
    `## Test selectors\n${tests.map(({ selector, covers }) => `- ${selector} covers ${covers.join(", ")}`).join("\n")}`,
    seenText(seen, cwd),
    // Set when the final tests returned only the tests, and cleared when the flow goes back to its debate.
    flow.testFaults > 0
      ? "## What changed\nThese tests passed your check before. Then the final tests showed that the tests or their data were wrong, and only those were corrected (git diff). Judge the correction: `red: false` only when it took a check away or weakened one, so that wrong code stays green now and did not before. A gap that was there before is no objection here."
      : "",
    earlierObjections(flow, items),
    [
      "Read every test file of the flow, the files of the test selectors including untracked ones, and the git diff of the working directory. A file shown above in full need not be opened again. For each item, decide whether one of these tests fails when the code breaks that item.",
      "`red: true` when a test would fail. `red: false` when the wrong code stays green: name it in `gap` and say how the test must change in `fix`. When the tests already cover the item, `red` is true and both stay empty.",
      "Change no file, run no test, and do not comment on wording, names or style. Answer in text: do not call tools like ExitPlanMode or AskUserQuestion.",
    ].join("\n"),
    `Reply with exactly one block, one entry per item in the same order (an empty \`checks\` list when there are no items):\n<${TAG}>\n${JSON.stringify(example, null, 2)}\n</${TAG}>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** An item whose tests would stay green: `gap` is the wrong code, `fix` how the test must change. */
export interface WeakTest {
  id: string;
  gap: string;
  fix: string;
}

const ABSENT = /\b(?:does|do|did)(?:\s+not|n['’]t)\s+(?:yet\s+|currently\s+|even\s+)?exist\b|(?:không|chưa)\s+(?:hề\s+)?tồn tại/i;
/** `if a.json does not exist` tells what the code should do, not what is on disk. */
const SUPPOSED = /(^|[^\p{L}])(if|when|whenever|unless|nếu|khi)(?![\p{L}])/iu;
const FILE_NAME = /[\w@./-]*\w\.[A-Za-z]\w{0,7}(?![\w/])/g;

/** Whether the claim that something does not exist, up to the verb in `before`, is wrong. Doubt counts as not wrong. */
function wrongClaim(before: string, flow: FlowState, seen: SeenFiles): boolean {
  if (SUPPOSED.test(before)) return false;
  // What the sentence says is absent stands right before the verb.
  const subject = before.replace(/[\s"'`)\]’”]+$/, "");
  const last = subject.split(/[\s"'`(\[‘“,]+/).pop() ?? "";
  const names = (flow.contract?.tests ?? []).map(({ selector }) => /(?:#|::)([^#:]+)$/.exec(selector)?.[1]?.trim() ?? "");
  const test = last.split(/#|::/).pop()!;
  if (test && names.includes(test)) return seen.tests.some((file) => file.text.includes(test));
  const files = subject.match(FILE_NAME) ?? [];
  const there = (name: string) => seen.present.some((file) => file === name || file.endsWith(`/${name}`) || name.endsWith(`/${file}`));
  if (files.length > 0) return (files.at(-1) === last || /^(files?|tệp)$/i.test(last)) && files.every(there);
  return /(test files?|files? tests?|tệp test)$/i.test(subject) && seen.tests.length > 0 && seen.missing.length === 0;
}

/**
 * The weak items that rest on a file or a test that "does not exist" although ADE read it just before the review.
 * Only claims about the files of the flow and the tests its contract names are judged; every other claim stands.
 */
export function wrongAbsences(weak: readonly WeakTest[], flow: FlowState, seen: SeenFiles): WeakTest[] {
  return weak.filter(({ gap }) =>
    gap.split(/(?<=[.;!?])\s+|\n/).some((sentence) => {
      const match = ABSENT.exec(sentence);
      return match !== null && wrongClaim(sentence.slice(0, match.index), flow, seen);
    }),
  );
}

const answerOk = (answer: Json): boolean =>
  typeof answer.red === "boolean" && (answer.red || (text(answer.gap) !== "" && text(answer.fix) !== ""));

const NO_CHANGE = /\bno (?:fix|change|action)(?:es|s)?(?: (?:is|are))? (?:needed|required|necessary)\b|không cần (?:sửa|đổi|thay đổi)/i;

/** `red: false` next to "no fix needed": the Critic took `red` for something else, the tests do cover the item. */
const deniesItself = (answer: Json): boolean => answer.red === false && NO_CHANGE.test(text(answer.fix));

/** An objection that names neither the wrong code nor a change: nobody could act on it. */
const saysNothing = (answer: Json): boolean => answer.red === false && text(answer.gap) === "" && text(answer.fix) === "";

/**
 * Reads the Critic's check. On the `last` reply an objection without content, or one that says no change is needed, counts as none:
 * the Critic was asked about it once more.
 * `weak` holds the items with `red: false`; the caller joins `gap` and `fix`
 * into the `advice` of `FlowState.weakTests`. Entries for other ids are not read.
 */
export function parseTestReview(
  raw: string,
  flow: FlowState,
  last = false,
): { ok: true; value: { weak: WeakTest[] } } | { ok: false; problem: string } {
  const value = /<ade_test_review>/i.test(raw) ? extractTaggedOrJson(raw, TAG) : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problem: `The reply has no readable <${TAG}>{...}</${TAG}> block with one JSON object.` };
  }
  const { checks } = value as Json;
  if (!Array.isArray(checks)) return { ok: false, problem: "`checks` must be a list with one entry per item to check." };
  const answers = checks.map(record);
  const weak: WeakTest[] = [];
  const unclear: string[] = [];
  for (const item of reviewItems(flow)) {
    const mine = answers.filter((answer) => same(text(answer.id), item.id));
    if (mine.length === 0) {
      unclear.push(`${item.id} (missing)`);
      continue;
    }
    if (last && mine.every((answer) => saysNothing(answer) || deniesItself(answer))) continue;
    if (mine.some(deniesItself)) {
      unclear.push(`${item.id} (\`red\` is false, but \`fix\` says that nothing has to change; \`red\` is true when the tests already catch it)`);
      continue;
    }
    if (!mine.every(answerOk)) {
      unclear.push(`${item.id} (invalid)`);
      continue;
    }
    const doubtful = mine.find((answer) => answer.red === false);
    if (doubtful) weak.push({ id: item.id, gap: text(doubtful.gap), fix: text(doubtful.fix) });
  }
  if (unclear.length > 0) {
    return {
      ok: false,
      problem: `checks: no valid answer for ${unclear.join(", ")}. Each item needs an entry with its "id" and a boolean "red"; with red false, also "gap" and "fix".`,
    };
  }
  return { ok: true, value: { weak } };
}
