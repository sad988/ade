import type { AdeRun, ModelStatRow, PairStatRow } from "../shared/contracts";
import { FLOW_DIFFICULTY_LABELS, FlowModelRoleSchema, type FlowDifficulty, type FlowModelRole, type FlowState } from "../shared/flows";
import { sharedPair } from "../shared/project-config";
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
  /** Items of the tests' review where the Critic called something absent that was there, per reply with its model. */
  falseClaims: { model?: string | undefined; items: number }[];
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
      falseClaims: flow.falseClaims.map(({ model, ids }) => ({ model, items: ids.length })),
      flags: flow.strayFiles.length + flow.weakenedTests.length,
      ...(flow.measure ? { codeLines: flow.measure.codeLines, testLines: flow.measure.testLines } : {}),
    }));
}

interface ModelGroup {
  role: FlowModelRole;
  model: string;
  difficulty: FlowDifficulty;
  flows: number;
  scoreSum: number;
  scoreCount: number;
  returns: number;
  weakTests: number;
  falseClaims: number;
  flags: number;
  codeSum: number;
  testSum: number;
  measured: number;
}

const DIFFICULTIES = Object.keys(FLOW_DIFFICULTY_LABELS) as FlowDifficulty[];
const ROLES = FlowModelRoleSchema.options;
const PAIRS: PairStatRow["pair"][] = ["same-provider", "different-provider"];

const average = (sum: number, count: number) => (count > 0 ? sum / count : null);

const emptyGroup = (role: FlowModelRole, model: string, difficulty: FlowDifficulty): ModelGroup => ({
  role,
  model,
  difficulty,
  flows: 0,
  scoreSum: 0,
  scoreCount: 0,
  returns: 0,
  weakTests: 0,
  falseClaims: 0,
  flags: 0,
  codeSum: 0,
  testSum: 0,
  measured: 0,
});

/**
 * Per role, model and difficulty: how many flows answered there and their averages. A flow counts once in each group it
 * answered in, however often; a flow without a score or lines adds nothing to those averages.
 */
export function modelStats(stats: readonly FlowStat[]): ModelStatRow[] {
  const groups = new Map<string, ModelGroup>();
  for (const stat of stats) {
    const answered = new Map<string, { role: FlowModelRole; model: string }>();
    for (const { role, providerModel } of stat.models) answered.set(JSON.stringify([role, providerModel]), { role, model: providerModel });
    for (const { role, model } of answered.values()) {
      const key = JSON.stringify([role, model, stat.difficulty]);
      const group = groups.get(key) ?? emptyGroup(role, model, stat.difficulty);
      groups.set(key, group);
      group.flows += 1;
      group.returns += stat.returns;
      group.weakTests += stat.weakTests;
      if (role === "critic") for (const claim of stat.falseClaims) if (claim.model === model) group.falseClaims += claim.items;
      group.flags += stat.flags;
      if (stat.score !== undefined) {
        group.scoreSum += stat.score;
        group.scoreCount += 1;
      }
      if (stat.codeLines !== undefined && stat.testLines !== undefined) {
        group.codeSum += stat.codeLines;
        group.testSum += stat.testLines;
        group.measured += 1;
      }
    }
  }
  return [...groups.values()]
    .map((group) => ({
      role: group.role,
      model: group.model,
      difficulty: group.difficulty,
      flows: group.flows,
      score: average(group.scoreSum, group.scoreCount),
      returns: group.returns / group.flows,
      weakTests: group.weakTests / group.flows,
      falseClaims: group.falseClaims,
      flags: group.flags / group.flows,
      codeLines: average(group.codeSum, group.measured),
      testLines: average(group.testSum, group.measured),
    }))
    .sort(
      (a, b) =>
        ROLES.indexOf(a.role) - ROLES.indexOf(b.role) ||
        DIFFICULTIES.indexOf(a.difficulty) - DIFFICULTIES.indexOf(b.difficulty) ||
        a.model.localeCompare(b.model),
    );
}

interface PairGroup {
  pair: PairStatRow["pair"];
  difficulty: FlowDifficulty;
  flows: number;
  scoreSum: number;
  scoreCount: number;
  returns: number;
  weakTests: number;
}

/**
 * Per pair of providers and difficulty: the flows that answered with a Proposer and a Critic model, and their averages.
 * A flow is "same-provider" when some answered Proposer model and some answered Critic model share a provider, so one that
 * changed provider mid-way (out of quota) is "same-provider" when any answered pair shares; otherwise "different-provider".
 * A flow missing either role is in no group.
 */
export function pairStats(stats: readonly FlowStat[]): PairStatRow[] {
  const groups = new Map<string, PairGroup>();
  for (const stat of stats) {
    const proposers = stat.models.filter((m) => m.role === "proposer").map((m) => m.providerModel);
    const critics = stat.models.filter((m) => m.role === "critic").map((m) => m.providerModel);
    if (proposers.length === 0 || critics.length === 0) continue;
    const pair = proposers.some((p) => critics.some((c) => sharedPair(p, c) !== null)) ? "same-provider" : "different-provider";
    const key = JSON.stringify([pair, stat.difficulty]);
    const group = groups.get(key) ?? { pair, difficulty: stat.difficulty, flows: 0, scoreSum: 0, scoreCount: 0, returns: 0, weakTests: 0 };
    groups.set(key, group);
    group.flows += 1;
    group.returns += stat.returns;
    group.weakTests += stat.weakTests;
    if (stat.score !== undefined) {
      group.scoreSum += stat.score;
      group.scoreCount += 1;
    }
  }
  return [...groups.values()]
    .sort((a, b) => DIFFICULTIES.indexOf(a.difficulty) - DIFFICULTIES.indexOf(b.difficulty) || PAIRS.indexOf(a.pair) - PAIRS.indexOf(b.pair))
    .map((group) => ({
      pair: group.pair,
      difficulty: group.difficulty,
      flows: group.flows,
      score: average(group.scoreSum, group.scoreCount),
      returns: group.returns / group.flows,
      weakTests: group.weakTests / group.flows,
    }));
}
