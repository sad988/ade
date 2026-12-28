/** The results of single cases a final test command prints, so that a round of fixing repeats only what is still open. */
import type { FlowCase, FlowCheckStep, FlowFinalStep } from "../../../shared/flows";
import { ANSI } from "../workspace/judge";

const CASE_LINE = /(?:^|\s)ADE-CASE\s+(planned|passed|failed|undecided)\s+(\S{1,120})(?:\s+(.*))?$/;
const MAX_WHY = 300;
/** Cases kept per command. What comes later only counts through the result of the command. */
const MAX_CASES = 3000;
/** Named in the failures for the agent that places them. */
const MAX_NAMED = 40;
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

const planned = (cases: readonly FlowCase[]): FlowCase[] => cases.map(({ id }) => ({ id, status: "planned" }));

/**
 * What a step keeps for the next run. On the same code its results stand, and only the rest runs. On new code nothing stands,
 * but what was red is remembered, also through rounds in which the step did not get its turn.
 */
export function carryOver(step: FlowFinalStep, sameCode: boolean): FlowFinalStep {
  const { name, status, redOnly, cases = [] } = step;
  if (sameCode && status === "passed") return step;
  if (status === "failed" || redOnly) {
    const red = cases.filter((entry) => entry.status === "failed" || (redOnly && !hasResult(entry)));
    return { name, status: "pending", redOnly: true, ...(red.length > 0 ? { cases: planned(red) } : {}) };
  }
  return { name, status: "pending", ...(sameCode && cases.length > 0 ? { cases } : {}) };
}

/** The runs a step still needs, in order: `start` holds the results that stand before each one. */
export function stepRuns(step: FlowCheckStep, { redOnly, cases = [] }: FlowFinalStep): { kind: "red" | "rest" | "all"; argv: string[]; start: FlowCase[] }[] {
  const all = { kind: "all" as const, argv: [...step.argv], start: [] };
  if (redOnly) {
    if (step.caseArgs && cases.length > 0) return [{ kind: "red", argv: caseArgv(step, cases.map(({ id }) => id)), start: cases }, all];
    return step.retryArgs ? [{ kind: "red", argv: [...step.argv, ...step.retryArgs], start: [] }, all] : [all];
  }
  // Without a listed case that is still open nobody knows what is missing.
  if (!step.caseArgs || cases.every(hasResult)) return [all];
  const open = cases.filter((entry) => !isSettled(entry));
  return [{ kind: "rest", argv: caseArgv(step, open.map(({ id }) => id)), start: [...cases.filter(isSettled), ...planned(open)] }];
}

/** A red step whose cases all have a result says the same again on the same code, so running it once more tells nothing. */
export const staysRed = ({ status, cases = [] }: FlowFinalStep): boolean =>
  status === "failed" && cases.some((entry) => entry.status === "failed") && cases.every(hasResult);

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
