/** The results of single cases a final test command prints, so that a round of fixing repeats only what is still open. */
import type { FlowCase, FlowCheckStep, FlowFinal, FlowFinalStep } from "../../../shared/flows";
import { ANSI } from "../workspace/judge";

const CASE_LINE = /(?:^|\s)ADE-CASE\s+(planned|passed|failed|undecided)\s+(\S{1,120})(?:\s+(.*))?$/;
const MAX_WHY = 300;
/** Cases kept per command. What comes later only counts through the result of the command. */
const MAX_CASES = 3000;
/** Named in the failures for the agent that places them. */
export const MAX_NAMED = 40;
/** Results of this run before their pace says anything. */
const MIN_PACE_CASES = 3;

export function parseCaseLine(line: string): FlowCase | null {
  const match = CASE_LINE.exec(line.replace(ANSI, "").trimEnd());
  if (!match) return null;
  const why = match[3]?.trim().slice(0, MAX_WHY);
  return { id: match[2]!, status: match[1] as FlowCase["status"], ...(why ? { why } : {}) };
}

const hasResult = ({ status }: FlowCase): boolean => status !== "planned";
const isSettled = ({ status }: FlowCase): boolean => status === "passed" || status === "undecided";

/** Collects the results of one run. A listing after a result does not take the result back. */
export function caseLog(start: readonly FlowCase[] = []) {
  const cases = new Map(start.map((entry) => [entry.id, entry]));
  let fresh = 0;
  return {
    add(entry: FlowCase): void {
      const before = cases.get(entry.id);
      if (!before && cases.size >= MAX_CASES) return;
      if (entry.status === "planned" && before) return;
      if (entry.status !== "planned" && !(before && hasResult(before))) fresh += 1;
      cases.set(entry.id, entry);
    },
    all: (): FlowCase[] => [...cases.values()],
    count: (status: FlowCase["status"]): number => [...cases.values()].filter((entry) => entry.status === status).length,
    /** What the open cases take at the pace of this run; undefined while nobody can say. */
    leftMs(spentMs: number): number | undefined {
      const open = [...cases.values()].filter((entry) => !hasResult(entry)).length;
      return open > 0 && fresh >= MIN_PACE_CASES ? Math.round((spentMs / fresh) * open) : undefined;
    },
  };
}

const caseArgv = ({ argv, caseArgs = [], caseJoin = "," }: FlowCheckStep, ids: readonly string[]): string[] => [
  ...argv,
  ...caseArgs.map((arg) => arg.replaceAll("{cases}", () => ids.join(caseJoin))),
];

const isListed = ({ listed, cases = [] }: FlowFinalStep): boolean => listed === true || cases.some((entry) => !hasResult(entry));

/** Nothing is left to run: every case has a result. */
const isComplete = (step: FlowFinalStep): boolean => isListed(step) && (step.cases ?? []).every(hasResult);
const outcome = ({ cases = [] }: FlowFinalStep): "passed" | "failed" => (cases.some(({ status }) => status === "failed") ? "failed" : "passed");

/**
 * What a step keeps for the next run. A case that passed never runs again, whatever changed since, and one that waits for a
 * decision of the person stays until they say something. A red one stands on the same code only. `selectable`: single cases can
 * run. Without that nothing stands on new code, and only a finished command stands on the same code.
 */
export function carryOver(step: FlowFinalStep, { sameCode, selectable }: { sameCode: boolean; selectable: boolean }): FlowFinalStep {
  const { name, status, redOnly, cases = [] } = step;
  if (sameCode && (status === "passed" || (status === "failed" && outcome(step) === "failed" && cases.every(hasResult)))) return step;
  if (!selectable || cases.length === 0) return { name, status: "pending", ...(status === "failed" || redOnly ? { redOnly: true } : {}) };
  const kept = cases.map((entry): FlowCase => {
    if (isSettled(entry) || (sameCode && entry.status === "failed")) return entry;
    return { id: entry.id, status: "planned", ...(entry.red || entry.status === "failed" ? { red: true } : {}) };
  });
  const next: FlowFinalStep = { name, status: "pending", cases: kept, ...(isListed(step) || status === "passed" ? { listed: true } : {}) };
  return isComplete(next) ? { ...next, status: outcome(next) } : next;
}

/**
 * The cases a step starts with. `others`: results of the other commands with the same cases, because a sample and its full
 * command never run a case twice. A sample that never ran has no list yet, and must not take over the cases of the full command.
 */
export function startCases(state: FlowFinalStep, others: readonly FlowCase[], sample: boolean): FlowCase[] {
  const own = state.cases ?? [];
  const results = new Map(others.filter(hasResult).map((entry) => [entry.id, entry]));
  const merged = own.map((entry) => (hasResult(entry) ? entry : (results.get(entry.id) ?? entry)));
  if (sample || isListed(state)) return merged;
  const known = new Set(own.map(({ id }) => id));
  return [...merged, ...[...results.values()].filter(({ id }) => !known.has(id))];
}

/** A step that waits for its turn takes over what another command of the same cases just found out. */
export function takeResults(state: FlowFinalStep, others: readonly FlowCase[]): void {
  if (state.status !== "pending" || !isListed(state)) return;
  state.cases = startCases(state, others, true);
  if (isComplete(state)) state.status = outcome(state);
}

/** Whether a run of the step brings results of cases that never ran, and not only of those that were red. */
export const hasNewCases = (state: FlowFinalStep): boolean => !isListed(state) || (state.cases ?? []).some((entry) => !hasResult(entry) && !entry.red);

export interface CaseRun {
  kind: "red" | "rest" | "all";
  argv: string[];
  /** The cases it was asked for; absent when it runs whole. */
  ids?: string[];
}

/** What a step runs next, null when nothing is open. `select` is the command single cases run with, `done` what ran in this round. */
export function nextRun(step: FlowCheckStep, select: FlowCheckStep | undefined, state: FlowFinalStep, done: ReadonlySet<CaseRun["kind"]>): CaseRun | null {
  if (done.has("rest") || done.has("all")) return null;
  if (select && isListed(state)) {
    const open = (state.cases ?? []).filter((entry) => !hasResult(entry));
    const red = open.filter((entry) => entry.red);
    if (open.length === 0) return null;
    const kind = red.length > 0 && !done.has("red") ? "red" : "rest";
    const ids = (kind === "red" ? red : open).map(({ id }) => id);
    return { kind, argv: caseArgv(select, ids), ids };
  }
  if (state.redOnly && step.retryArgs && !done.has("red")) return { kind: "red", argv: [...step.argv, ...step.retryArgs] };
  return { kind: "all", argv: [...step.argv] };
}

/** The ids of the cases with a result, for a command that lists its cases itself. */
export const doneIds = (cases: readonly FlowCase[]): string[] => cases.filter(hasResult).map(({ id }) => id);

/**
 * The code changes after the final tests began: the next round runs what is open, and passed cases stay. `decided`: the person
 * said something, so cases that waited for a decision run again too.
 */
export function reopenFinal(board: { final?: FlowFinal | undefined }, { decided }: { decided: boolean }): void {
  const { final } = board;
  if (!final) return;
  if (!final.steps.some(({ cases = [] }) => cases.some(({ status }) => status === "passed"))) {
    delete board.final;
    return;
  }
  const reopened = (entry: FlowCase): FlowCase => (decided && entry.status === "undecided" ? { id: entry.id, status: "planned" } : entry);
  final.status = "fixing";
  final.steps = final.steps.map((step) => ({
    ...step,
    status: step.status === "running" || (decided && step.cases?.some(({ status }) => status === "undecided")) ? "pending" : step.status,
    ...(step.cases ? { cases: step.cases.map(reopened) } : {}),
  }));
}

/** Why a command that ended well is red all the same; empty when it is not. */
export function caseProblem(cases: readonly FlowCase[]): string {
  const ids = (status: FlowCase["status"]) => cases.filter((entry) => entry.status === status).map(({ id }) => id);
  const named = (all: string[]) => `${all.slice(0, MAX_NAMED).join(", ")}${all.length > MAX_NAMED ? ", …" : ""}`;
  const failed = ids("failed");
  if (failed.length > 0) return `${failed.length} cases failed: ${named(failed)}`;
  const open = ids("planned");
  return open.length > 0 ? `${open.length} cases were listed but have no result: ${named(open)}` : "";
}

/** The output without the lines of single cases, once these are listed on their own. */
export const withoutCases = (output: string): string =>
  output
    .split("\n")
    .filter((line) => !parseCaseLine(line))
    .join("\n");

/** The red cases, one line each, so that an agent can cite them as evidence. */
export function failedCaseLines(cases: readonly FlowCase[]): string {
  const failed = cases.filter(({ status }) => status === "failed");
  const more = failed.length - MAX_NAMED;
  return [...failed.slice(0, MAX_NAMED).map(({ id, why }) => `ADE-CASE failed ${id}${why ? ` ${why}` : ""}`), ...(more > 0 ? [`and ${more} more red cases`] : [])].join("\n");
}
