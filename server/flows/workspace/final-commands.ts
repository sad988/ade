/**
 * The end-to-end commands of the final tests: what they print, and whether the runner takes them. The commands are written before
 * the runner exists, by another agent, so ADE tries them without running a case. See docs/final-tests.md.
 */
import path from "node:path";
import type { FlowCase, FlowCheckStep } from "../../../shared/flows";
import type { CommandOptions, CommandResult } from "./command";
import { ANSI, excerpt } from "./judge";

const CASE_LINE = /(?:^|\s)ADE-CASE\s+(planned|passed|failed|undecided)\s+(\S{1,120})(?:\s+(.*))?$/;
const MAX_WHY = 300;

export function parseCaseLine(line: string): FlowCase | null {
  const match = CASE_LINE.exec(line.replace(ANSI, "").trimEnd());
  if (!match) return null;
  const why = match[3]?.trim().slice(0, MAX_WHY);
  return { id: match[2]!, status: match[1] as FlowCase["status"], ...(why ? { why } : {}) };
}

/** The command that runs only these cases. */
export const caseArgv = ({ argv, caseArgs = [], caseJoin = "," }: FlowCheckStep, ids: readonly string[]): string[] => [
  ...argv,
  ...caseArgs.map((arg) => arg.replaceAll("{cases}", () => ids.join(caseJoin))),
];

/** The end-to-end commands that try a few cases of a longer one, each with that one: the longer command plus arguments that select them. */
export function sampleSteps(steps: readonly FlowCheckStep[]): Map<FlowCheckStep, FlowCheckStep> {
  const e2e = steps.filter(({ kind }) => kind === "e2e");
  const longer = (sample: FlowCheckStep, full: FlowCheckStep) =>
    full.cwd === sample.cwd && full.argv.length < sample.argv.length && full.argv.every((arg, index) => arg === sample.argv[index]);
  return new Map(
    e2e.flatMap((step) => {
      const full = e2e.find((other) => longer(step, other));
      return full ? [[step, full] as const] : [];
    }),
  );
}

/** Tells a runner to read its arguments, list its cases and end. */
const DRY_RUN = "ADE_DRY_RUN";
const DRY_RUN_MINUTES = 2;

const INTERPRETER = /^(node|python[\d.]*|bash|sh|zsh|tsx|ts-node|bun|deno)$/;
const SCRIPT = /\.([cm]?[jt]s|py|sh)$/;

/** Runs one command for a step, in its directory. */
export type RunStep = (step: FlowCheckStep, argv: readonly string[], options?: Pick<CommandOptions, "onLine" | "env">) => Promise<CommandResult>;

/** The script a command starts itself; null for test tools and package scripts, which bring their own way to read arguments. */
export function entryOf([program = "", ...args]: readonly string[]): string | null {
  if (SCRIPT.test(program)) return program;
  const name = path.basename(program);
  if (name === "npx") return entryOf(args);
  if (!INTERPRETER.test(name) || args.some((arg) => arg.startsWith("--test"))) return null;
  const inline = args.findIndex((arg) => /^-l?c$/.test(arg));
  if (inline >= 0) return entryOf((args[inline + 1] ?? "").trim().split(/\s+/));
  return args.find((arg) => !arg.startsWith("-") && SCRIPT.test(arg)) ?? null;
}

const shown = (argv: readonly string[], problem: string): string => `$ ${argv.join(" ")}\n${problem}`;

/** What is wrong with one command, null when the runner takes it; and the cases it lists. */
async function tryCommand(step: FlowCheckStep, argv: readonly string[], runStep: RunStep): Promise<{ problem: string | null; listed: string[] }> {
  const listed: string[] = [];
  let ran = false;
  const onLine = (line: string) => {
    const entry = parseCaseLine(line);
    if (entry?.status === "planned") listed.push(entry.id);
    ran ||= entry !== null && entry.status !== "planned";
    return ran ? "a dry run must not run a case" : undefined;
  };
  const { ok, output } = await runStep({ ...step, timeoutMinutes: DRY_RUN_MINUTES }, argv, { onLine, env: { [DRY_RUN]: "1" } });
  if (ran) return { problem: shown(argv, "It ran a case although this was a dry run."), listed };
  return { problem: ok ? null : shown(argv, excerpt(output, 2_000)), listed };
}

/** Whether the script of the command knows dry runs. Without that it must not be started: it would run its cases. */
const knowsDryRun = async (step: FlowCheckStep, runStep: RunStep): Promise<boolean> =>
  (await runStep({ ...step, timeoutMinutes: DRY_RUN_MINUTES }, ["git", "grep", "--no-index", "-l", "-e", DRY_RUN, "--", entryOf(step.argv)!])).ok;

/** What is wrong with a command that broke off before its first case, when a dry run shows it too: only the runner took part in that. */
export async function brokenCommand(step: FlowCheckStep, runStep: RunStep): Promise<string | null> {
  return (await knowsDryRun(step, runStep)) ? (await tryCommand(step, step.argv, runStep)).problem : null;
}

/** Every way ADE will call one command. `complete`: all cases are written, so there must be some. */
async function stepProblem(step: FlowCheckStep, complete: boolean, runStep: RunStep): Promise<string | null> {
  const { problem, listed } = await tryCommand(step, step.argv, runStep);
  if (problem) return problem;
  if (step.retryArgs) {
    const retry = await tryCommand(step, [...step.argv, ...step.retryArgs], runStep);
    if (retry.problem) return retry.problem;
  }
  if (!step.caseArgs) return null;
  const [first] = listed;
  if (first === undefined) return complete ? shown(step.argv, "It lists no case: a line `ADE-CASE planned <id>` for each one is missing.") : null;
  const argv = caseArgv(step, [first]);
  const single = await tryCommand(step, argv, runStep);
  if (single.problem) return single.problem;
  return single.listed.length === 1 && single.listed[0] === first ? null : shown(argv, `It has to list only ${first}, but lists ${single.listed.length} cases.`);
}

/**
 * Why a runner does not take the final commands that start it; null when it takes all. `complete`: every flow that builds on it
 * is coded; before that a sample may name cases nobody has written yet.
 */
export async function runnerProblem(input: { own: readonly FlowCheckStep[]; all: readonly FlowCheckStep[]; complete: boolean; runStep: RunStep }): Promise<string | null> {
  const { own, all, complete, runStep } = input;
  const samples = sampleSteps(all);
  const problems: string[] = [];
  for (const step of own) {
    if (!(await knowsDryRun(step, runStep))) problems.push(shown(step.argv, `${entryOf(step.argv)} does not read ${DRY_RUN}, so ADE cannot try the command.`));
    else if (complete || !samples.has(step)) problems.push((await stepProblem(step, complete, runStep)) ?? "");
  }
  return problems.filter(Boolean).join("\n\n") || null;
}

/** What the flow of the runner is told when it goes back. */
export const runnerEvidence = (problem: string): string =>
  `The runner does not take the commands of the final tests. ADE tried them with ${DRY_RUN}=1:\n\n${problem}\n\nThe commands are fixed. Change the runner until it takes each of them exactly as written, and change the contract where it says otherwise.`;
