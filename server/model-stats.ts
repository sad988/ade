import type { AdeRun } from "../shared/contracts";
import type { FlowState } from "../shared/flows";
import type { ExecFn } from "./continuous-extras";
import { isTestFile } from "./flows/workspace/test-kinds";
import { TERMINAL_RUN_STATUSES } from "./store";

export interface FlowLines {
  codeLines: number;
  testLines: number;
}

/** Lines of one commit, kept apart; null when git could not give every line of it. */
async function commitLines(commit: FlowState["commits"][number], exec: ExecFn): Promise<FlowLines | null> {
  let stdout: string;
  try {
    const args = ["show", "--numstat", "-z", "--no-renames", "--format=", commit.sha];
    stdout = (await exec("git", args, { cwd: commit.cwd, timeoutMs: 15_000 })).stdout;
  } catch {
    return null;
  }
  const lines: FlowLines = { codeLines: 0, testLines: 0 };
  for (const record of stdout.split("\0")) {
    const text = record.replace(/^\n+/, "");
    if (text === "") continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(text);
    if (!match) return null;
    // A binary file shows `-` for both counts and adds nothing.
    const changed = (match[1] === "-" ? 0 : Number(match[1])) + (match[2] === "-" ? 0 : Number(match[2]));
    if (isTestFile(match[3]!)) lines.testLines += changed;
    else lines.codeLines += changed;
  }
  return lines;
}

/** Lines changed by all commits of a flow, code and tests apart; null when there are no commits or one cannot be read. */
export async function measureFlow(flow: FlowState, exec: ExecFn): Promise<FlowLines | null> {
  if (flow.commits.length === 0) return null;
  const total: FlowLines = { codeLines: 0, testLines: 0 };
  for (const commit of flow.commits) {
    const lines = await commitLines(commit, exec);
    if (!lines) return null;
    total.codeLines += lines.codeLines;
    total.testLines += lines.testLines;
  }
  return total;
}

/** Flows that still need their lines counted: they have a model and a commit, and no measure yet. */
export function unmeasuredFlows(run: AdeRun): FlowState[] {
  return (run.flows?.flows ?? []).filter((flow) => flow.models.length > 0 && flow.commits.length > 0 && !flow.measure);
}

export interface FlowStat {
  flowId: string;
  models: FlowState["models"];
  difficulty: FlowState["difficulty"];
  score?: number;
  returns: number;
  weakTests: number;
  flags: number;
  codeLines?: number;
  testLines?: number;
}

/** What a finished job recorded per flow, for the model statistics; empty while the job runs or for jobs without models. */
export function flowStats(run: AdeRun): FlowStat[] {
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return [];
  return (run.flows?.flows ?? [])
    .filter((flow) => flow.models.length > 0)
    .map((flow) => ({
      flowId: flow.id,
      models: flow.models,
      difficulty: flow.difficulty,
      ...(flow.score ? { score: flow.score.value } : {}),
      returns: flow.pastReturns + flow.returns,
      weakTests: flow.weakCaught,
      flags: flow.strayFiles.length + flow.weakenedTests.length,
      ...(flow.measure ? { codeLines: flow.measure.codeLines, testLines: flow.measure.testLines } : {}),
    }));
}
