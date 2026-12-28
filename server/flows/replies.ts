/** Reads what the agents of a flow answer. Every parser returns the problem to send back when it cannot. */
import { isExecutionTarget, type WorkspaceTargetInput, type WorkspaceTaskPlan } from "../../shared/contracts";
import {
  DEFAULT_PARALLEL,
  type FlowChecks,
  FlowChecksSchema,
  type FlowContract,
  FlowContractSchema,
  type FlowDifficulty,
  FlowDifficultySchema,
  MAX_PARALLEL,
  type PersonQuestion,
} from "../../shared/flows";
import type { FormalProperty } from "../../shared/formal";
import { normalizeFormalProperties } from "../formal";
import { argvExe, DANGEROUS_ARGV } from "../process-runner";
import { ANSI, FIRST_BUG, openBugs } from "./workspace/judge";
import { normalizeTaskFiles } from "./workspace/files";
import { readQuestion } from "./questions";
import { dependencyCycle } from "./schedule";
import { isIntegrationStep, slowTest } from "./workspace/test-kinds";
import { extractTaggedOrJson } from "./workspace/text";

export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

const fail = (problem: string): { ok: false; problem: string } => ({ ok: false, problem });
type Json = Record<string, unknown>;
const record = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

/** Like `texts`, for lists of free text where an agent may write an entry as an object: its texts are joined, so that no entry is lost. */
const looseTexts = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value])
    .map((entry) => text(entry) || Object.values(record(entry)).map((part) => text(part) || texts(part).join(", ")).filter(Boolean).join(": "))
    .filter(Boolean);

/** The reply's own tag; a stray JSON block of something else is not an answer. */
function tagged(raw: string, tag: string): Json | null {
  if (!new RegExp(`<${tag}>`, "i").test(raw)) return null;
  const value = extractTaggedOrJson(raw, tag);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}
const missing = (tag: string) => fail(`The reply has no readable <${tag}>{...}</${tag}> block with one JSON object.`);

function issuesOf(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return error.issues.slice(0, 5).map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`).join("; ");
}

/** One line for lists, and whether a review found nothing that blocks. */
export function replyGist(raw: string): { summary: string; agrees: boolean } {
  const flat = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 280);
  const review = parseContractReview(raw);
  if (review.ok) {
    const { summary, blocking, reopen, question } = review.value;
    return { summary: flat(blocking[0] ?? summary) || "Đồng ý.", agrees: blocking.length === 0 && reopen.length === 0 && !question };
  }
  const obj = tagged(raw, "ade_contract") ?? tagged(raw, "ade_flows") ?? {};
  const said = text(obj.answer) || text(obj.summary) || raw.replace(/<(ade_\w+)>[\s\S]*?<\/\1>/g, "");
  return { summary: flat(said) || "Xong.", agrees: false };
}

// ---------------------------------------------------------------------------
// Splitting the job
// ---------------------------------------------------------------------------

export interface FlowPlan {
  summary: string;
  spec: { title: string; markdown: string } | null;
  tasks: WorkspaceTaskPlan[];
  checks: FlowChecks;
  setup: string;
  /** Business decisions the documents leave open; the flow waits for the person's answer. */
  questions: { flow: string; question: PersonQuestion }[];
  difficulty: Map<string, FlowDifficulty>;
  /** Agents at work at the same time. */
  parallel: number;
  /** Requirements the code meets already. */
  alreadyDone: string[];
}

function checksProblem(checks: FlowChecks, ids: readonly string[], integrationTests: boolean): string | null {
  const steps = [...checks.groups.flatMap((group) => [...group.build, group.test]), ...checks.final];
  const banned = steps.find((step) => DANGEROUS_ARGV.some((re) => re.test(argvExe(step.argv))));
  if (banned) return `checks: the command \`${banned.argv.join(" ")}\` is not allowed.`;
  const outside = steps.find((step) => /^([/\\~]|[A-Za-z]:)/.test(step.cwd) || step.cwd.split(/[/\\]/).includes(".."));
  if (outside) return `checks: the cwd of "${outside.name}" must be a directory inside the worktree, relative to its root.`;
  const blind = checks.groups.find((group) => !group.test.argv.some((arg) => arg.includes("{tests}")));
  if (blind) return `checks: the test command of group "${blind.id}" needs a "{tests}" argument.`;
  const untested = ids.filter((id) => checks.groups.filter((group) => group.flows.includes(id)).length !== 1);
  if (untested.length > 0) return `checks: every flow belongs to exactly one group; check ${untested.join(", ")}.`;
  const slow = checks.groups.flatMap((group) => [...group.build, group.test]).find((step) => slowTest(step.argv));
  if (slow) {
    return `checks: \`${slow.argv.join(" ")}\` runs integration or end-to-end tests. \`groups\` run contract tests only: fast unit tests without a database, browser or network.`;
  }
  const unwanted = integrationTests ? undefined : checks.final.find(isIntegrationStep);
  if (unwanted) {
    return `checks: \`${unwanted.argv.join(" ")}\` in \`final\` runs integration tests, which the person did not choose for this job. Leave them out; when one command runs unit and integration tests, use the one that runs only the unit tests.`;
  }
  const blindCases = checks.final.find(({ caseArgs }) => caseArgs && !caseArgs.some((arg) => arg.includes("{cases}")));
  if (blindCases) return `checks: \`caseArgs\` of "${blindCases.name}" needs a "{cases}" argument.`;
  if (checks.final.length === 0) return "checks: `final` must list the commands for the final tests of the project.";
  return null;
}

/** One flow of the reply as a task; a string is the problem with it. */
function flowTask(entry: unknown, targets: readonly WorkspaceTargetInput[]): WorkspaceTaskPlan | string {
  const flow = record(entry);
  const id = text(flow.id).replace(/[^\w-]/g, "-");
  const question = text(flow.question);
  const title = text(flow.title) || question;
  if (!id || !title) return "Every flow needs an `id`, a `title` and a `question`.";
  const wanted = text(flow.targetCwd);
  const target = targets.find(({ cwd, name, projectName }) => [cwd, name, projectName].includes(wanted)) ?? (wanted ? undefined : targets.length === 1 ? targets[0] : undefined);
  if (!target) return `\`targetCwd\` of ${id} must be one of: ${targets.map(({ cwd }) => cwd).join(", ")}.`;
  const files = normalizeTaskFiles(flow.files, target.cwd);
  if (!files) return `\`files\` of ${id} is missing or unclear: list paths, directories ending in "/" or simple globs, relative to targetCwd.`;
  return {
    id,
    title,
    description: [question, text(flow.description)].filter(Boolean).join("\n\n"),
    targetCwd: target.cwd,
    targetWorkspaceId: target.workspaceId,
    acceptanceCriteria: texts(flow.acceptanceCriteria),
    dependsOn: [...new Set(texts(flow.dependsOn))].filter((dependency) => dependency !== id),
    requirementIds: texts(flow.requirementIds),
    files,
  };
}

const difficultyOf = (entry: unknown): FlowDifficulty => FlowDifficultySchema.catch("normal").parse(text(record(entry).difficulty).toLowerCase().replace(/[\s-]+/g, "_"));

/** A wrong estimate is no reason to refuse the reply. */
function parallelOf(value: unknown): number {
  const wanted = Math.round(Number(value));
  return wanted > 0 ? Math.min(MAX_PARALLEL, wanted) : DEFAULT_PARALLEL;
}

export function parseFlowPlan(
  raw: string,
  targets: readonly WorkspaceTargetInput[],
  options: { last?: boolean; integrationTests?: boolean | undefined } = {},
): Parsed<FlowPlan> {
  const obj = tagged(raw, "ade_flows");
  if (!obj) return missing("ade_flows");
  if (!Array.isArray(obj.flows) || obj.flows.length === 0) return fail("`flows` must list at least one flow.");
  const tasks: WorkspaceTaskPlan[] = [];
  const difficulty = new Map<string, FlowDifficulty>();
  for (const entry of obj.flows) {
    const task = flowTask(entry, targets.filter(isExecutionTarget));
    if (typeof task === "string") return fail(task);
    tasks.push(task);
    difficulty.set(task.id, difficultyOf(entry));
  }
  const spec = record(obj.spec);
  const markdown = text(spec.markdown);
  const ids = tasks.map((task) => task.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated) return fail(`Two flows have the id ${repeated}.`);
  const unknown = tasks.find((task) => task.dependsOn.some((dep) => !ids.includes(dep)));
  if (unknown) return fail(`${unknown.id} depends on a flow that does not exist: ${unknown.dependsOn.join(", ")}.`);
  const cycle = dependencyCycle(tasks);
  if (cycle.length > 0) return fail(`These flows wait for each other in a circle: ${cycle.join(", ")}.`);
  const questions = (Array.isArray(obj.questions) ? obj.questions : [])
    .map((entry) => ({ flow: text(record(entry).flow).replace(/[^\w-]/g, "-"), ...readQuestion(entry) }))
    .flatMap(({ flow, question, problem }) => (question ? [{ flow, question, problem }] : []));
  const homeless = questions.find(({ flow }) => !ids.includes(flow));
  if (homeless) return fail(`\`questions\`: name in \`flow\` the flow that needs the answer to "${homeless.question.text.slice(0, 80)}".`);
  const unclear = options.last ? undefined : questions.find((entry) => entry.problem);
  if (unclear) return fail(`\`questions\`, ${unclear.flow}: ${unclear.problem}`);
  const checks = FlowChecksSchema.safeParse(obj.checks ?? {});
  if (!checks.success) return fail(`checks: ${issuesOf(checks.error)}`);
  const problem = checksProblem(checks.data, ids, options.integrationTests === true);
  if (problem) return fail(problem);
  return {
    ok: true,
    value: {
      summary: text(obj.summary) || `${tasks.length} flows`,
      spec: !markdown ? null : { title: text(spec.title), markdown },
      tasks,
      checks: checks.data,
      setup: text(obj.setup),
      questions: questions.map(({ flow, question }) => ({ flow, question })),
      difficulty,
      parallel: parallelOf(obj.parallel),
      alreadyDone: texts(obj.alreadyDone),
    },
  };
}

// ---------------------------------------------------------------------------
// Debate
// ---------------------------------------------------------------------------

export interface ContractDraft {
  contract: FlowContract;
  properties: FormalProperty[];
  /** A business decision only a person can take. */
  question: PersonQuestion | null;
}

export interface ContractOptions {
  formal: boolean;
  formalFiles: string;
  /** Bugs that need a test; "first" when only the contract itself can say that it fixes one. */
  bugs?: readonly string[] | "first";
  /** Ids of the cases the Critic raised: each needs a test in `covers` or a reason in `declinedCases`. */
  cases?: readonly string[];
  last?: boolean;
}

export function parseContract(raw: string, targetCwd: string, options: ContractOptions): Parsed<ContractDraft> {
  const obj = tagged(raw, "ade_contract");
  if (!obj) return missing("ade_contract");
  const files = normalizeTaskFiles(obj.files, targetCwd);
  if (!files) return fail('`files` is missing or unclear: list paths, directories ending in "/" or simple globs, relative to targetCwd.');
  const properties = options.formal ? normalizeFormalProperties(obj.formalProperties) : [];
  const contract = FlowContractSchema.safeParse({
    ...obj,
    files: options.formal ? [...new Set([...files, options.formalFiles])] : files,
    cause: text(obj.cause) || undefined,
    noProofReason: text(obj.noProofReason) || undefined,
  });
  if (!contract.success) return fail(issuesOf(contract.error));
  const { rules, tests, noProofReason } = contract.data;
  const slow = tests.filter(({ selector }) => slowTest([selector])).map(({ selector }) => selector);
  if (slow.length > 0) {
    return fail(`\`tests\`: ${slow.join(", ")} is an integration or end-to-end test. A flow is tested with AnTT and unit tests only, without a database, browser or network.`);
  }
  const covered = new Set(tests.flatMap((test) => test.covers.map((id) => id.toUpperCase())));
  const uncovered = [...rules, ...properties].map(({ id }) => id).filter((id) => !covered.has(id.toUpperCase()));
  if (uncovered.length > 0) return fail(`No test covers ${uncovered.join(", ")}: name each id in the \`covers\` of a test.`);
  // Not even the last reply may leave a case open: an accepted contract answers every case.
  const answered = new Set([...covered, ...(contract.data.declinedCases ?? []).map(({ id }) => id.toUpperCase())]);
  const open = (options.cases ?? []).filter((id) => !answered.has(id.toUpperCase()));
  if (open.length > 0) {
    return fail(`No test covers ${open.join(", ")}: name each case id in the \`covers\` of a test, or refuse it in \`declinedCases\` with the reason.`);
  }
  const bugs = options.bugs === "first" ? (contract.data.cause ? [FIRST_BUG] : []) : (options.bugs ?? []);
  const unguarded = openBugs(contract.data, bugs);
  // Not worth stopping the flow for: the Critic sees the gap too.
  if (unguarded.length > 0 && !options.last) {
    return fail(
      `No regression test for ${unguarded.join(", ")}: name each id in the \`covers\` of a test that fails while the bug is there. Only when no unit test can show it, give the reason in \`untestedBugs\`.`,
    );
  }
  if (options.formal && properties.length === 0 && !noProofReason) {
    return fail("List `formalProperties` for the rules of this flow, or say in `noProofReason` why there is nothing to prove.");
  }
  const { question, problem } = readQuestion(obj.businessQuestion);
  if (problem && !options.last) return fail(`\`businessQuestion\`: ${problem}`);
  return { ok: true, value: { contract: contract.data, properties, question } };
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * An agreement counts as a review only when it names what was checked: a rule id, a bug id, a
 * test selector or a contract file. Anything vaguer ("looks good") is no evidence at all.
 */
export function hasContractAnchor(text: string, contract: FlowContract): boolean {
  const haystack = text.toLowerCase();
  const cites = (anchor: string) => {
    const a = anchor.toLowerCase();
    if (a.length === 0) return false;
    // Paths and selectors are cited verbatim; bare ids need word boundaries so "R1" is not "R10".
    return /[\s/.*?[\]]/.test(a) ? haystack.includes(a) : new RegExp(`\\b${a.replace(REGEX_SPECIAL, "\\$&")}\\b`, "i").test(text);
  };
  const paths = (entry: string) => [entry, entry.split(/[*?[]/)[0]!.replace(/\/+$/, "")].filter((part) => part.length > 3);
  return [
    ...contract.rules.map(({ id }) => id),
    ...contract.untestedBugs.map(({ id }) => id),
    ...contract.tests.flatMap(({ selector }) => [selector, selector.split("/").pop() ?? selector]),
    ...contract.files.flatMap(paths),
  ].some(cites);
}

const reviewText = ({ summary, minor, blocking, reopen }: ContractReview): string =>
  [summary, ...minor, ...blocking, ...reopen.map(({ reason }) => reason)].join("\n");

/** True when the review agrees yet cites nothing of the contract: consensus without evidence. */
export function vacuousAgreement(review: ContractReview, contract: FlowContract | undefined): boolean {
  return (
    contract !== undefined &&
    review.blocking.length === 0 &&
    review.reopen.length === 0 &&
    !review.question &&
    !hasContractAnchor(reviewText(review), contract)
  );
}

export interface CaseInput {
  input: string;
  wrong: string;
  right: string;
}

/** A blocking concern of the Critic, with what makes it checkable: a case of behaviour, or the place of any other error. */
export interface Objection {
  text: string;
  case?: CaseInput;
  where?: string;
}

/** Where a concern points: a path, a code name (camelCase, snake_case or a call) or a code such as R1, REQ-1, CASE-1, BUG-1. */
const LOCATORS: readonly RegExp[] = [
  /[\w.-]+\/[\w./-]+/,
  /\b\w+\.\w{1,6}\b/,
  /\b[a-z]+[A-Z]\w*\b/,
  /\b\w+_\w+\b/,
  /\w\(/,
  /\b(?:REQ|CASE|FP|BUG)-\d+\b/,
  /\b[RLH]\d+\b/,
];
export const locates = (where: string): boolean => LOCATORS.some((locator) => locator.test(where));

/** Complete when it has a case of three filled fields, or a place that names something. */
export const isComplete = ({ case: found, where }: Objection): boolean => found !== undefined || (where !== undefined && locates(where));

const caseOf = (value: unknown): CaseInput | undefined => {
  const entry = record(value);
  const input = text(entry.input);
  const wrong = text(entry.wrong);
  const right = text(entry.right);
  return input && wrong && right ? { input, wrong, right } : undefined;
};

const objectionOf = (concern: Json): Objection => {
  const found = caseOf(concern.case);
  const where = text(concern.where);
  return { text: text(concern.text), ...(found ? { case: found } : {}), ...(where ? { where } : {}) };
};

export interface ConcernFix {
  case?: CaseInput;
  where?: string;
}

/** The answers of the Critic to the question about its incomplete concerns, by their number. Never a problem: a bad answer fixes nothing. */
export function concernFixes(raw: string): Parsed<Map<number, ConcernFix>> {
  const obj = tagged(raw, "ade_concern_fix");
  const list = obj?.concerns;
  const entries: unknown[] = Array.isArray(list) ? list : [];
  const fixes = entries.flatMap((entry): [number, ConcernFix][] => {
    const fix = record(entry);
    const where = text(fix.where);
    const found = caseOf(fix.case);
    return Number.isInteger(fix.n) ? [[fix.n as number, { ...(found ? { case: found } : {}), ...(where ? { where } : {}) }]] : [];
  });
  return { ok: true, value: new Map(fixes) };
}

/** The objection with the fix applied when the fix completes it; otherwise it stays as it was. */
export function repairObjection(objection: Objection, fix: ConcernFix | undefined): Objection {
  if (isComplete(objection) || !fix) return objection;
  if (fix.case) return { ...objection, case: fix.case };
  return fix.where && locates(fix.where) ? { ...objection, where: fix.where } : objection;
}

export interface ContractReview {
  summary: string;
  /** The texts of `objections`. */
  blocking: string[];
  /** The blocking concerns with what makes them checkable. */
  objections: Objection[];
  minor: string[];
  /** Locked contracts of other flows that contradict this one and are the wrong side. */
  reopen: { id: string; reason: string }[];
  question: PersonQuestion | null;
}

export function parseContractReview(raw: string, options: { last?: boolean } = {}): Parsed<ContractReview> {
  const obj = tagged(raw, "ade_contract_review");
  if (!obj) return missing("ade_contract_review");
  if (!Array.isArray(obj.concerns)) return fail("`concerns` must be a list; use [] when you agree.");
  const { question, problem } = readQuestion(obj.businessQuestion);
  if (problem && !options.last) return fail(`\`businessQuestion\`: ${problem}`);
  const concerns = obj.concerns.map((entry) => (typeof entry === "string" ? { text: entry } : record(entry)));
  const isMinor = (concern: Json) => text(concern.severity).toLowerCase() === "minor";
  const objections = concerns.filter((concern) => !isMinor(concern)).map(objectionOf).filter(({ text }) => text);
  return {
    ok: true,
    value: {
      summary: text(obj.summary),
      blocking: objections.map(({ text }) => text),
      objections,
      minor: concerns.filter(isMinor).map((c) => text(c.text)).filter(Boolean),
      reopen: (Array.isArray(obj.reopen) ? obj.reopen : [])
        .map((entry) => ({ id: text(record(entry).id), reason: text(record(entry).reason) }))
        .filter(({ id, reason }) => id && reason),
      question,
    },
  };
}

// ---------------------------------------------------------------------------
// Code and final tests
// ---------------------------------------------------------------------------

export interface CodeReport {
  /** Files outside the contract that must change too. */
  needFiles: string[];
  /** Why the contract cannot be met as written. */
  contractProblem: string;
  /** What the coder thinks of the AnTT model, which is not theirs to change. */
  modelRemark: string;
}

/** The block is optional: a coder without problems only writes a report. */
export function parseCodeReport(raw: string, targetCwd: string, flowId: string): CodeReport {
  const obj = tagged(raw, "ade_code") ?? {};
  const problem = text(obj.contractProblem);
  const model = `flows/${flowId}/`;
  const ofModel = (file: string) => file.includes(model);
  // Some coders still report the read-only model as a problem of the contract. A text that also names a rule is about more.
  const onlyModel = new RegExp(`flows/${flowId}(?![\\w-])`).test(problem) && !/\bR\d+\b/.test(problem);
  return {
    needFiles: (normalizeTaskFiles(obj.needFiles, targetCwd) ?? []).filter((file) => !ofModel(file)),
    contractProblem: onlyModel ? "" : problem,
    modelRemark: [text(obj.modelRemark), onlyModel ? problem : ""].filter(Boolean).join("\n"),
  };
}

export interface Assignment {
  /** What goes back to which flow; `evidence` holds the lines of the failures that show it (final tests only); `fault`: the test is wrong, the code is not. */
  flows: { id: string; reason: string; evidence?: string; fault?: "test" }[];
  /** Not caused by any flow: there before the job, or the machine. */
  open: string[];
  /** Work no flow covers (only for a person's note). */
  newFlow: string;
  /** Bugs of the product the final tests found that no flow covers and the goal of the job wants fixed: each becomes a flow. */
  added?: { question: string; reason: string; evidence: string }[];
  /** Final commands the person wants to see run now (only for a direction). */
  run: string[];
  /** Flows that cite a line whose root is another flow: they keep their state and are tested again. */
  spared?: { id: string; root: string }[];
}

/** The lines of the failures the final tests reported, and whether this is the last reply the agent gets. */
export interface Proof {
  lines: readonly string[];
  last: boolean;
  /** Whether an entry may ask for a new flow (`NEW_FLOW`). */
  mayAdd?: boolean;
}

/** The `id` of an entry about a bug of the product that no flow covers. */
export const NEW_FLOW = "NEW";
/** More bugs than this in one run: the rest waits for the person or the next run. */
const MAX_NEW_FLOWS = 4;

interface Cited {
  id: string;
  reason: string;
  evidence: string;
  /** Red cases of the final tests, by id: each one stands for its line of the failures. */
  cases: string[];
  root: boolean;
  fault?: "test";
  /** Only for a new flow: what it has to answer. */
  question?: string;
}

/** How a line is compared: colours gone, spaces folded, the ends cut. */
const plain = (line: string): string => line.replace(ANSI, "").replace(/\s+/g, " ").trim();

/** Lines that may serve as evidence: long enough to name something, and not the headings and commands ADE adds itself. */
const proofLines = (lines: readonly string[]): Set<string> =>
  new Set(lines.map(plain).filter((line) => line.length >= 8 && /\p{L}/u.test(line) && !line.startsWith("### ") && !line.startsWith("$ ")));

const RED_CASE = /^ADE-CASE failed (\S+)/;

/** Whether the failures hold red cases of a runner. */
export const hasRedCases = (failures: string): boolean => failures.split("\n").some((line) => RED_CASE.test(line));

/** The output repeats the line of a case, perhaps longer; one line per case is enough. */
function oncePerCase(lines: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  return new Set(
    [...lines].filter((line) => {
      const id = RED_CASE.exec(line)?.[1];
      if (id === undefined) return true;
      return !seen.has(id) && Boolean(seen.add(id));
    }),
  );
}

const caseIds = (value: unknown): string[] => (Array.isArray(value) ? value.map((id) => String(id).trim()).filter(Boolean) : []);

/** Names the case as a word of its own, so that case 11 is not found in "116". */
const mentions = (remarks: readonly string[], id: string): boolean =>
  remarks.some((remark) => remark.split(/[^\p{L}\p{N}_-]+/u).includes(id) || remark.includes(`ADE-CASE failed ${id} `));

/** The lines of the failures an entry stands on: its evidence and one line per case it names. Null when it names something that is not there. */
function citedLines({ evidence, cases }: Cited, lines: ReadonlySet<string>): string[] | null {
  const line = plain(evidence);
  // A long case line is often shortened or merged when it is copied; its id says all the same which one is meant.
  const cited = RED_CASE.exec(line)?.[1];
  const ids = new Set([...cases, ...(cited ? [cited] : [])]);
  const found = [...lines].filter((entry) => ids.has(RED_CASE.exec(entry)?.[1] ?? ""));
  if ([...ids].some((id) => !found.some((entry) => RED_CASE.exec(entry)?.[1] === id))) return null;
  if (line && !cited) {
    if (lines.has(line)) found.push(line);
    else if (found.length === 0) return null;
  }
  return found.length > 0 ? found : null;
}

export function parseAssignment(raw: string, ids: readonly string[], commands: readonly string[] = [], proof?: Proof): Parsed<Assignment> {
  const obj = tagged(raw, "ade_assign");
  if (!obj) return missing("ade_assign");
  const entries = (Array.isArray(obj.flows) ? obj.flows : []).map((entry): Cited => {
    const flow = record(entry);
    return { id: text(flow.id), reason: text(flow.reason), evidence: text(flow.evidence), cases: caseIds(flow.cases), root: flow.root === true, ...(flow.fault === "test" ? { fault: "test" } : {}), ...(text(flow.question) ? { question: text(flow.question) } : {}) };
  });
  const added = entries.filter(({ id }) => id === NEW_FLOW && proof?.mayAdd);
  if (added.some(({ question }) => !question)) return fail(`An entry with the id ${NEW_FLOW} needs a \`question\`: what the new flow has to answer, in one sentence.`);
  if (added.length > MAX_NEW_FLOWS) return fail(`At most ${MAX_NEW_FLOWS} new flows at once: join bugs with one cause, and name the least important ones in \`open\`.`);
  const unknown = entries.find((entry) => (!ids.includes(entry.id) && !added.includes(entry)) || !entry.reason);
  if (unknown) return fail(`\`flows\` must name existing flows (${ids.join(", ")}) with a reason; "${unknown.id}" does not.`);
  const value: Assignment = {
    flows: entries.map(({ id, reason }) => ({ id, reason })),
    open: looseTexts(obj.open),
    newFlow: text(obj.newFlow),
    run: commands.length > 0 ? texts(obj.run) : [],
  };
  const missingCommand = value.run.find((name) => !commands.includes(name));
  if (missingCommand) return fail(`\`run\` takes the names of final commands (${commands.join(", ")}); "${missingCommand}" is none.`);
  const result = proof ? citations(entries, value, proof) : { ok: true as const, value };
  if (!result.ok) return result;
  const { flows, open, newFlow, run, added: found = [] } = result.value;
  if (flows.length + open.length + found.length + run.length === 0 && !newFlow) return fail("Every problem needs a place: `flows` or `open`.");
  return { ok: true, value: result.value };
}

/**
 * Final tests: a flow goes back only with lines of the failures as evidence. Several flows that cite one line: only the root goes back,
 * the others are spared. Every red case needs a place. What still does not hold on the last reply goes to `open`, so that it is not lost.
 */
function citations(entries: readonly Cited[], value: Assignment, proof: Proof): Parsed<Assignment> {
  const lines = oncePerCase(proofLines(proof.lines));
  const wrong: Cited[] = [];
  const groups = new Map<string, Cited[]>();
  for (const entry of entries) {
    const cited = citedLines(entry, lines);
    if (!cited) wrong.push(entry);
    for (const line of cited ?? []) groups.set(line, [...(groups.get(line) ?? []), entry]);
  }
  const proven = new Map<Cited, string[]>();
  const spared = new Map<string, string>();
  const unresolved = new Set<Cited>();
  for (const [line, group] of groups) {
    const cites = [...new Set(group.map(({ id }) => id))];
    const roots = cites.filter((id) => group.some((entry) => entry.id === id && entry.root));
    const root = cites.length === 1 ? cites[0] : roots.length === 1 ? roots[0] : undefined;
    if (root === undefined) {
      for (const entry of group) unresolved.add(entry);
      continue;
    }
    for (const entry of group) if (entry.id === root) proven.set(entry, [...(proven.get(entry) ?? []), line]);
    for (const id of cites) if (id !== root && !spared.has(id)) spared.set(id, root);
  }
  const homeless = [...lines]
    .filter((line) => !groups.has(line))
    .flatMap((line) => RED_CASE.exec(line)?.[1] ?? [])
    .filter((id) => !mentions(value.open, id));
  if (wrong.length + unresolved.size + homeless.length > 0 && !proof.last) {
    const names = (rejected: Iterable<Cited>) => [...new Set([...rejected].map(({ id }) => id))].join(", ");
    const problems = [
      wrong.length > 0 && `No line of the failures equals the \`evidence\` of ${names(wrong)}: copy one whole line exactly as it is there, or name red cases by id in \`cases\`.`,
      unresolved.size > 0 && `${names(unresolved)} cite the same line: name exactly one of them with \`root\`: true, or give each flow its own line.`,
      homeless.length > 0 && `These red cases have no place yet: ${homeless.join(", ")}. Put each one into \`cases\` of the flow that has to fix it, or name it in \`open\` with your proof.`,
    ];
    return fail(problems.filter(Boolean).join(" "));
  }
  const settled = [...proven].map(([entry, cited]) => ({ ...entry, evidence: cited.join("\n") }));
  const blamed = settled.filter(({ id }) => id !== NEW_FLOW).map(({ id, reason, evidence, fault }) => ({ id, reason, evidence, ...(fault ? { fault } : {}) }));
  const added = settled.flatMap(({ id, question, reason, evidence }) => (id === NEW_FLOW && question ? [{ question, reason, evidence }] : []));
  const blamedIds = new Set(blamed.map(({ id }) => id));
  return {
    ok: true,
    value: {
      ...value,
      flows: blamed,
      ...(added.length > 0 ? { added } : {}),
      open: [
        ...value.open,
        ...wrong.map(({ id, reason }) => `${id}: ${reason} (không có dòng log nào khớp với bằng chứng, nên luồng này không bị trả về)`),
        ...[...unresolved].map(({ id, reason }) => `${id}: ${reason} (cùng dòng log với luồng khác mà không có đúng một gốc, nên không trả luồng nào về)`),
        ...(homeless.length > 0 ? [`Case đỏ chưa rõ do luồng nào: ${homeless.join(", ")}.`] : []),
      ],
      spared: [...spared].filter(([id]) => id !== NEW_FLOW && !blamedIds.has(id)).map(([id, root]) => ({ id, root })),
    },
  };
}
