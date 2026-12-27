/** The Critic's check of the tests of a flow whose contract tests are green, before the flow passes. */
import type { FlowState } from "../../../shared/flows";
import { extractTaggedOrJson } from "../text";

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

interface TestReviewInput {
  flow: FlowState;
  cwd: string;
  /** The contract as text, from `contractText`. */
  contract: string;
  /** The directions of the person for this flow, from `directionsFor`; empty when there are none. */
  directions: string;
}

/** Sent once the contract tests are green: the Critic judges whether they would catch the wrong code. */
export function testReviewPrompt({ flow, cwd, contract, directions }: TestReviewInput): string {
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
    [
      "Read every test file of the flow, the files of the test selectors including untracked ones, and the git diff of the working directory. For each item, decide whether one of these tests fails when the code breaks that item.",
      "`red: true` when a test would fail. `red: false` when the wrong code stays green: name it in `gap` and say how the test must change in `fix`.",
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

const answerOk = (answer: Json): boolean =>
  typeof answer.red === "boolean" && (answer.red || (text(answer.gap) !== "" && text(answer.fix) !== ""));

/**
 * Reads the Critic's check. `weak` holds the items with `red: false`; the caller joins `gap` and `fix`
 * into the `advice` of `FlowState.weakTests`. Entries for other ids are not read.
 */
export function parseTestReview(
  raw: string,
  flow: FlowState,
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
