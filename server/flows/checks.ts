/** Everything ADE runs itself: the setup, the shared test runs of flows and the final tests. */
import path from "node:path";
import { type FlowCheckGroup, type FlowCheckStep, type FlowState, MAX_TEST_FIXES } from "../../shared/flows";
import {
  askAgent,
  boardOf,
  type FlowContext,
  flowOf,
  planOf,
  plansOf,
  sendBack,
  sendBackRecalled,
  stopCheckpoints,
  update,
  withoutCheckpoints,
} from "./context";
import { judgeOldCode, type OldCheck, redLogOf } from "./old-code";
import type { CommandResult } from "./workspace/command";
import { ownsFile } from "./workspace/files";
import { baselineOf, closedBugs, excerpt, judge, linesNaming, newErrors, type Suspect } from "./workspace/judge";
import { codeKeyOf } from "./code";
import { assignPrompt, contractText, directionsFor, setupPrompt } from "./prompts";
import { flowPayoffNow } from "../payoff";
import { type Assignment, parseAssignment } from "./replies";
import { promptInput } from "./debate";
import { allDependents, isCoded, ownerOf } from "./schedule";
import { readFlowFiles } from "./workspace/old-tree";
import { parseTestReview, testReviewPrompt, type WeakTest, wrongAbsences } from "./workspace/test-review";

export const commandText = ({ argv, cwd }: FlowCheckStep): string => `${cwd ? `(${cwd}) ` : ""}${argv.join(" ")}`;

export async function run(ctx: FlowContext, root: string, step: FlowCheckStep, argv: readonly string[] = step.argv): Promise<CommandResult> {
  const result = await ctx.deps.command(argv, {
    cwd: path.join(root, step.cwd),
    timeoutMs: step.timeoutMinutes * 60_000,
    signal: ctx.signal,
    ...(step.stallMinutes ? { stallMs: step.stallMinutes * 60_000 } : {}),
    onQuiet: (quietMs) => ctx.deps.log("warn", `"${step.name}" đã ${Math.round(quietMs / 60_000)} phút không có đầu ra và gần như không dùng CPU, có thể đang treo.`),
  });
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (result.stalled) ctx.deps.log("warn", `Đã dừng "${step.name}" vì treo.`);
  if (result.unavailable) throw new Error(`Không chạy được lệnh kiểm tra "${step.name}": ${commandText(step)}. ${result.output.slice(0, 500)}`);
  return result;
}

const baselineKey = (group: FlowCheckGroup, index: number): string => `${group.id}/${index}`;

/** Prepares the worktree and notes the build errors that are there before anybody codes. */
export async function setUp(ctx: FlowContext): Promise<void> {
  const { checks, setup, flows } = boardOf(ctx);
  const first = flows[0];
  if (!first) throw new Error("Job này không có luồng nào.");
  const cwd = await ctx.deps.directory(first.id);
  if (!(await ctx.deps.checkpoints(cwd))) withoutCheckpoints(ctx);
  if (setup) {
    const builds = checks.groups.flatMap((group) => [...group.build, group.test]).map(commandText);
    await ctx.slots(() =>
      ctx.deps.turn(
        { role: "executor", flowId: null, label: "Chuẩn bị môi trường", prompt: () => setupPrompt({ cwd, setup, builds }) },
        ctx.signal,
      ),
    );
  }
  // Better now than after an hour of work.
  for (const step of [...checks.groups.flatMap((group) => [...group.build, group.test]), ...checks.final]) {
    if (await ctx.deps.programExists(step.argv[0]!, path.join(cwd, step.cwd))) continue;
    throw new Error(`Máy này không có chương trình của lệnh kiểm tra "${step.name}": ${commandText(step)}`);
  }
  const baseline: Record<string, string[]> = {};
  for (const group of checks.groups) {
    const root = await ctx.deps.directory(group.flows.find((id) => flows.some((flow) => flow.id === id)) ?? first.id);
    for (const [index, step] of group.build.entries()) {
      const result = await run(ctx, root, step);
      if (result.ok) continue;
      baseline[baselineKey(group, index)] = baselineOf(result.output);
      ctx.deps.log("warn", `"${step.name}" đã có lỗi từ trước khi code; chỉ lỗi mới được tính cho luồng.`);
    }
  }
  await ctx.deps.prepareGates(ctx.signal);
  ctx.deps.mutate((r) => {
    if (!r.flows) return;
    r.flows.baseline = baseline;
    r.flows.setupDone = true;
  });
}

// ---------------------------------------------------------------------------
// Contract tests
// ---------------------------------------------------------------------------

function suspectOf(ctx: FlowContext, flow: FlowState, root: string, group: FlowCheckGroup): Suspect {
  const owner = ownerOf(flow, plansOf(ctx));
  const bases = [...new Set([root, ...[...group.build, group.test].map((step) => path.join(root, step.cwd))])];
  return {
    id: flow.id,
    tests: flow.contract?.tests.map(({ selector }) => selector) ?? [],
    owns: (file) => bases.some((base) => ownsFile(owner, root, path.resolve(base, file))),
  };
}

export function testArguments(group: FlowCheckGroup, selectors: readonly string[]): string[] {
  const tests = [...new Set(selectors)];
  return group.test.argv.flatMap((arg) => {
    if (!arg.includes("{tests}")) return [arg];
    if (group.testJoin === undefined && arg === "{tests}") return tests;
    return [arg.replace("{tests}", tests.join(group.testJoin ?? " "))];
  });
}

const NOT_COMPILED = /\bcompilation (error|failure)\b/i;

/** What a failed contract test says about the code; nothing when the code did not even compile. */
function bugIn(flow: FlowState, failure: { lines: readonly string[]; compiled: boolean }): string | undefined {
  if (!failure.compiled || failure.lines.some((line) => NOT_COMPILED.test(line))) return undefined;
  return linesNaming(failure.lines, flow.contract?.tests.map(({ selector }) => selector) ?? []).slice(0, 5).join("\n") || undefined;
}

/** Output and error lines of the first command that failed; null when everything passed. */
async function firstFailure(
  ctx: FlowContext,
  root: string,
  group: FlowCheckGroup,
  flows: readonly FlowState[],
): Promise<{ text: string; lines: string[]; stalled: boolean; compiled: boolean; raw: string } | null> {
  const report = (step: FlowCheckStep, output: string, lines: string[], more: { stalled: boolean; compiled: boolean; raw: string }) => ({
    text: `$ ${commandText(step)}\n${excerpt(output)}`,
    lines,
    ...more,
  });
  for (const [index, step] of group.build.entries()) {
    const result = await run(ctx, root, step);
    if (result.ok) continue;
    const baseline = boardOf(ctx).baseline[baselineKey(group, index)] ?? [];
    const lines = newErrors(result.output, baseline);
    // Without any error line the reason is unknown, unless the build failed like that before.
    if (lines.length > 0 || baseline.length === 0)
      return report(step, lines.join("\n") || result.output, lines, { stalled: result.stalled === true, compiled: false, raw: result.output });
  }
  const argv = testArguments(group, flows.flatMap((flow) => flow.contract?.tests.map(({ selector }) => selector) ?? []));
  const result = await run(ctx, root, group.test, argv);
  return result.ok
    ? null
    : report({ ...group.test, argv }, result.output, newErrors(result.output, []), { stalled: result.stalled === true, compiled: true, raw: result.output });
}

/** The checks as the runs on the old code need them. */
const oldCheck = (ctx: FlowContext): OldCheck => ({
  run: (root, step, argv) => run(ctx, root, step, argv),
  argvFor: testArguments,
  baseline: (group, index) => boardOf(ctx).baseline[baselineKey(group, index)] ?? [],
});

/** Commits the code of a flow whose tests the Critic has read, and passes it. */
async function pass(ctx: FlowContext, id: string, since: ReadonlyMap<string, number>): Promise<void> {
  const flow = flowOf(ctx, id);
  let commits: FlowState["commits"] = [];
  if (flow.holdsFiles && boardOf(ctx).checkpoints) {
    try {
      const checkpoints = await ctx.deps.checkpoints(await ctx.deps.directory(id));
      // Nothing is committed for a flow that went back while its checkpoint was made.
      if (await leaveCheck(ctx, id, since)) return;
      if (checkpoints) commits = await checkpoints.commit(ownerOf(flow, plansOf(ctx)), ctx.deps.commitMessage(id));
    } catch (error) {
      stopCheckpoints(ctx, error);
    }
  }
  const bugs = closedBugs(flow, ctx.deps.now());
  const fixed = bugs.filter((_bug, index) => !flow.bugs[index]!.fixedAt);
  const kept = fixed.filter(({ tests }) => tests.length > 0).map((bug) => bug.id);
  const unguarded = fixed.filter(({ tests }) => tests.length === 0);
  for (const bug of unguarded) {
    ctx.deps.log(bug.noTestReason ? "info" : "warn", `${id}: ${bug.id} không có test riêng. ${bug.noTestReason ?? "Agent không nêu lý do."}`);
  }
  update(
    ctx,
    id,
    (f, run) => {
      f.bugs = bugs;
      f.phase = "passed";
      f.holdsFiles = false;
      f.blockedBy = [];
      f.commits.push(...commits);
      delete f.evidence;
      for (const property of f.formal?.properties ?? []) {
        const tests = f.contract!.tests.filter(({ covers }) => covers.some((name) => name.toUpperCase() === property.id.toUpperCase()));
        property.conformance = "property_tested";
        property.conformanceEvidence = tests.map(({ selector }) => selector);
      }
      f.score = flowPayoffNow(f, run.flows, ctx.deps.now());
    },
    `Test contract đạt${commits.length > 0 ? `, commit ${commits.map(({ sha }) => sha.slice(0, 7)).join(", ")}` : ""}${kept.length > 0 ? `, giữ test cho ${kept.join(", ")}` : ""}. Đợi test cuối.`,
  );
}

const requeue = (ctx: FlowContext, id: string, blockedBy: readonly string[], why: string): void =>
  update(
    ctx,
    id,
    (flow) => {
      flow.phase = "queued";
      flow.blockedBy = [...blockedBy];
    },
    why,
  );

/** How many times each flow was sent back so far: a run that began before a send-back says nothing about the code after it. */
const sendBackCounts = (ctx: FlowContext): Map<string, number> =>
  new Map(boardOf(ctx).flows.map(({ id, sendBacks }): [string, number] => [id, sendBacks.length]));

/** The flows `id` builds on that are not settled: uncoded, recalled, with weak tests, or sent back since `since`. */
function unsettledBases(ctx: FlowContext, id: string, since: ReadonlyMap<string, number>): string[] {
  const board = boardOf(ctx);
  const plans = plansOf(ctx);
  return board.flows
    .filter((base) => base.id !== id && allDependents([base.id], board, plans).has(id))
    .filter((base) => !isCoded(base) || Boolean(base.recall) || base.weakTests.length > 0 || base.sendBacks.length > (since.get(base.id) ?? 0))
    .map((base) => base.id);
}

/** Its own code is not at fault: it waits in the queue until the code it builds on has settled. */
const waitFor = (ctx: FlowContext, id: string, bases: readonly string[]): void =>
  requeue(ctx, id, bases, `Đợi ${bases.join(", ")} ổn định rồi test lại.`);

/** True when a flow in its check stops there: it went back, or the flows it builds on changed. Nothing is judged then. */
async function leaveCheck(ctx: FlowContext, id: string, since: ReadonlyMap<string, number>): Promise<boolean> {
  const flow = flowOf(ctx, id);
  if (flow.phase !== "checking") return true;
  if (flow.recall) {
    await sendBackRecalled(ctx, id);
    return true;
  }
  const bases = unsettledBases(ctx, id, since);
  if (bases.length === 0) return false;
  waitFor(ctx, id, bases);
  return true;
}

/** Tests the flows of one group until each of them passed its run, went back or waits for another flow. */
async function testGroup(ctx: FlowContext, group: FlowCheckGroup, ids: readonly string[]): Promise<string[]> {
  const root = await ctx.deps.directory(ids[0]!);
  const failed: string[] = [];
  let runs: string[][] = [[...ids]];
  for (let tested = runs.shift(); tested; tested = runs.shift()) {
    const since = sendBackCounts(ctx);
    const flows = tested.map((id) => flowOf(ctx, id));
    const failure = await firstFailure(ctx, root, group, flows);
    // A flow that builds on code which changed during the run waits for it: the run says nothing about its own code.
    const waiting = tested.map((id) => ({ id, bases: unsettledBases(ctx, id, since) })).filter(({ bases }) => bases.length > 0);
    for (const { id, bases } of waiting) waitFor(ctx, id, bases);
    const rest = tested.filter((id) => !waiting.some((entry) => entry.id === id));
    if (!failure) {
      for (const id of rest) update(ctx, id, (flow) => (flow.phase = "checking"), "Test contract đạt, Critic đang soi test.");
      continue;
    }
    if (waiting.length > 0) {
      if (rest.length > 0) runs.unshift(rest);
      continue;
    }
    // Whoever else has code in the shared worktree may have broken it, also a flow of this batch that has to wait now.
    const unfinished = boardOf(ctx).flows.filter((flow) => !tested.includes(flow.id) && flow.holdsFiles);
    const suspects = (list: readonly FlowState[]) => list.map((flow) => suspectOf(ctx, flow, root, group));
    const verdict = judge(failure.lines, suspects(flows), suspects(unfinished));
    if (verdict.failed.length === 0 && verdict.outside.length > 0) {
      for (const id of tested) requeue(ctx, id, verdict.outside, `Code dở của ${verdict.outside.join(", ")} làm hỏng lượt test, đợi luồng đó xong rồi test lại.`);
      continue;
    }
    if (verdict.failed.length === 0 && tested.length > 1) {
      ctx.deps.log("info", `Không rõ luồng nào gây lỗi trong lượt test ${tested.join(" + ")}, test lại từng luồng.`);
      runs = [...tested.map((id) => [id]), ...runs];
      continue;
    }
    const guilty = verdict.failed.length > 0 ? verdict.failed : tested;
    failed.push(...guilty);
    for (const id of guilty) {
      if (failure.stalled) {
        // The flow may be right: a hung command says something about the environment first.
        await sendBack(ctx, id, `The contract tests hung and were stopped. Find out what they wait for before you change any rule.\n\n${failure.text}`, {
          why: "Test contract bị treo",
          counts: false,
          failure: [],
        });
        continue;
      }
      const bug = bugIn(flowOf(ctx, id), failure);
      await sendBack(ctx, id, `The contract tests failed.\n\n${failure.text}`, {
        why: "Test contract lỗi",
        failure: failure.lines.length > 0 ? failure.lines : [failure.text],
        bug,
        red: bug === undefined ? undefined : await redLogOf(ctx, root, flowOf(ctx, id), { output: failure.raw, stalled: failure.stalled }),
      });
    }
    const needed = allDependents(guilty, boardOf(ctx), plansOf(ctx));
    const stuck = guilty.filter((id) => flowOf(ctx, id).holdsFiles);
    const again: string[] = [];
    for (const id of tested.filter((other) => !guilty.includes(other))) {
      if (needed.has(id) || stuck.length > 0) requeue(ctx, id, guilty, `Đợi ${guilty.join(", ")} sửa xong rồi test lại.`);
      else again.push(id);
    }
    if (again.length > 0) runs.unshift(again);
  }
  return failed;
}

/** Notes that the Critic called something absent that is there, under the model that said it. */
function noteFalseClaims(ctx: FlowContext, id: string, wrong: readonly WeakTest[], last: boolean): void {
  const ids = wrong.map((entry) => entry.id);
  update(
    ctx,
    id,
    (flow) => {
      const model = flow.models.filter(({ role }) => role === "critic").at(-1)?.providerModel;
      flow.falseClaims = [...flow.falseClaims, { at: ctx.deps.now(), ...(model ? { model } : {}), ids }];
    },
    `Critic nói file hoặc test không tồn tại (${ids.join(", ")}) nhưng ADE vừa đọc thấy: ${last ? "bỏ qua các mục này." : "yêu cầu soi lại."}`,
  );
}

/** The Critic reads the tests of a flow whose contract tests are green: weak tests send it back, sound ones pass it. */
export async function checkTests(ctx: FlowContext, id: string): Promise<void> {
  const since = sendBackCounts(ctx);
  if (await leaveCheck(ctx, id, since)) return;
  const { run, flow, cwd } = await promptInput(ctx, id);
  const group = boardOf(ctx).checks.groups.find((candidate) => candidate.flows.includes(id));
  // Before the Critic reads anything: a test that stays green on the code before its fix is weak whatever the Critic says.
  const greens = await judgeOldCode(ctx, id, group, oldCheck(ctx));
  if (await leaveCheck(ctx, id, since)) return;
  const seen = await readFlowFiles(cwd, {
    files: flow.contract?.files ?? [],
    selectors: flow.contract?.tests.map(({ selector }) => selector) ?? [],
    testDir: group?.test.cwd ?? "",
  });
  const reviewInput = { flow, cwd, contract: contractText(flow), directions: directionsFor(run, id), seen };
  const review = await askAgent(
    ctx,
    // Its own agent, new each time: in the debate the code was put aside, so the Critic there remembers files that are not there yet.
    { role: "critic", flowId: id, task: "tests", anew: true, label: `${id} · Soi test`, prompt: () => testReviewPrompt(reviewInput) },
    (raw, last) => {
      const read = parseTestReview(raw, flowOf(ctx, id));
      const wrong = read.ok ? wrongAbsences(read.value.weak, flow, seen) : [];
      if (!read.ok || wrong.length === 0) return read;
      noteFalseClaims(ctx, id, wrong, last);
      if (last) return { ok: true, value: { weak: read.value.weak.filter((entry) => !wrong.includes(entry)) } };
      return {
        ok: false,
        problem: `${wrong.map((entry) => entry.id).join(", ")}: you say that a file or a test does not exist, but ADE read it in ${cwd} just before your review. Judge every item again by the files shown under "Files of the flow now".`,
      };
    },
  ).catch((error: unknown) => {
    // A flow that went back while the Critic worked: its breakdown no longer matters.
    if (flowOf(ctx, id).phase !== "checking") return null;
    throw error;
  });
  if (!review || (await leaveCheck(ctx, id, since))) return;
  // One bug, one entry: the Critic and the run may both name it.
  const named = new Set(review.weak.map(({ id: bugId }) => bugId.toUpperCase()));
  const weak = [
    ...review.weak,
    ...greens
      .filter((bugId) => !named.has(bugId.toUpperCase()))
      .map((bugId) => ({
        id: bugId,
        gap: `${bugId}: the test stays green on the code before its fix, so it does not catch the bug.`,
        fix: `Make the test fail on the code before the fix of ${bugId}, with a wrong comparison.`,
      })),
  ];
  if (weak.length > 0) {
    const ids = weak.map((entry) => entry.id).join(", ");
    const fix = flowOf(ctx, id).testFixes < MAX_TEST_FIXES;
    const codeKey = fix ? await codeKeyOf(ctx, id) : undefined;
    if (await leaveCheck(ctx, id, since)) return;
    update(
      ctx,
      id,
      (flow) => {
        flow.weakTests = weak.map((entry) => ({ id: entry.id, advice: `${entry.gap}\nFix: ${entry.fix}` }));
        flow.weakCaught += weak.length;
        if (fix) {
          flow.testFixes += 1;
          flow.phase = "ready";
          if (codeKey === undefined) delete flow.codeKey;
          else flow.codeKey = codeKey;
        }
      },
      fix ? `Test yếu (${ids}): coder sửa test, lần ${flowOf(ctx, id).testFixes + 1}` : `Critic soi test: ${ids} chưa có test bắt.`,
    );
    if (fix) return;
    await sendBack(
      ctx,
      id,
      `The tests of ${id} stay green with wrong code:\n${weak.map((entry) => `- ${entry.id}: ${entry.gap}\n  Fix: ${entry.fix}`).join("\n")}`,
      { why: "Test yếu", failure: weak.map((entry) => `${entry.id}: ${entry.gap}`) },
    );
    return;
  }
  update(
    ctx,
    id,
    (flow) => {
      flow.weakTests = [];
    },
    "Critic đã soi test, không có test yếu.",
  );
  await pass(ctx, id, since);
}

export async function testBatch(ctx: FlowContext, batchId: string, ids: readonly string[]): Promise<void> {
  const { checks } = boardOf(ctx);
  const groups = checks.groups
    .map((group) => ({ group, ids: ids.filter((id) => group.flows.includes(id)) }))
    .filter((entry) => entry.ids.length > 0);
  // Different tools (Maven, Vitest) do not disturb each other.
  // None of them may still commit when this step ends.
  const results = await Promise.allSettled(groups.map((entry) => testGroup(ctx, entry.group, entry.ids)));
  const failed = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  ctx.deps.mutate((r) => {
    const batch = r.flows?.batches.find((candidate) => candidate.id === batchId);
    if (!batch) return;
    batch.finishedAt = ctx.deps.now();
    batch.failedIds = failed.flat();
  });
}

/** A test run that was stopped: whoever has no result yet is tested again. */
export function cutBatch(ctx: FlowContext, batchId: string, ids: readonly string[]): void {
  const untested = ids.filter((id) => flowOf(ctx, id).phase === "testing");
  for (const id of untested) requeue(ctx, id, [], "Lượt test dừng vì có chỉ đạo, sẽ test lại.");
  const tested = ids.filter((id) => !untested.includes(id));
  ctx.deps.mutate((r) => {
    const batch = r.flows!.batches.find(({ id }) => id === batchId)!;
    if (tested.length === 0) r.flows!.batches = r.flows!.batches.filter((other) => other !== batch);
    else
      Object.assign(batch, {
        flowIds: tested,
        finishedAt: ctx.deps.now(),
        failedIds: tested.filter((id) => !["passed", "checking"].includes(flowOf(ctx, id).phase)),
      });
  });
}

// ---------------------------------------------------------------------------
// Final tests
// ---------------------------------------------------------------------------

export async function assign(ctx: FlowContext, kind: "note" | "directive", problems: string, task?: string): Promise<Assignment> {
  const { flows, checks } = boardOf(ctx);
  const cwd = await ctx.deps.directory(flows[0]!.id);
  return askAgent(
    ctx,
    {
      role: "reviewer",
      flowId: null,
      ...(task ? { task } : {}),
      label: "Chia góp ý theo luồng",
      prompt: () => assignPrompt({ run: ctx.deps.getRun(), board: boardOf(ctx), plans: plansOf(ctx), cwd, problems, kind }),
    },
    (raw) => parseAssignment(raw, flows.map(({ id }) => id), kind === "directive" ? checks.final.map(({ name }) => name) : []),
  );
}

/** Finds the flows that caused failed final tests; each one must cite a line of the failures as its evidence. */
export async function blame(ctx: FlowContext, problems: string, options: { suspects?: readonly string[]; task?: string } = {}): Promise<Assignment> {
  const { flows } = boardOf(ctx);
  const cwd = await ctx.deps.directory(flows[0]!.id);
  const lines = problems.split("\n");
  return askAgent(
    ctx,
    {
      role: "reviewer",
      flowId: null,
      ...(options.task ? { task: options.task } : {}),
      label: "Tìm luồng gây lỗi",
      prompt: () => assignPrompt({ run: ctx.deps.getRun(), board: boardOf(ctx), plans: plansOf(ctx), cwd, problems, kind: "tests", suspects: options.suspects }),
    },
    (raw, last) => parseAssignment(raw, flows.map(({ id }) => id), [], { lines, last }),
  );
}

/** Sends back every flow the blame named, with its reason and evidence; the spared ones keep their state and say why. */
export async function returnBlamed(
  ctx: FlowContext,
  assignment: Assignment,
  options: {
    opening: string;
    why: string;
    /** The run that failed: its output is the red log of the bugs, and `commit` is the code it ran on (HEAD when not given). */
    old?: { output: string; commit?: string };
  },
): Promise<void> {
  const blamed = [...new Set(assignment.flows.map(({ id }) => id))];
  for (const id of blamed) {
    // A run that was cut sends nothing more back.
    if (ctx.signal.aborted) throw new Error("Run canceled.");
    const entries = assignment.flows.filter((entry) => entry.id === id);
    const evidence = entries.map(({ reason, evidence: line }) => `${reason}\nLog: ${line ?? ""}`).join("\n\n");
    const bug = entries.map(({ reason }) => reason).join("\n");
    await sendBack(ctx, id, `${options.opening}\n\n${evidence}`, {
      why: options.why,
      bug,
      commit: options.old?.commit,
      red: options.old && bug ? await redLogOf(ctx, await ctx.deps.directory(id), flowOf(ctx, id), { output: options.old.output }) : undefined,
    });
  }
  for (const { id, root } of assignment.spared ?? []) {
    update(ctx, id, () => {}, `${options.why} do ${root}; luồng này giữ đạt và sẽ được kiểm lại ở lượt test cuối kế tiếp.`);
  }
}

/** Runs final commands the person asked for by name. `summary` is for the person, `report` for an agent. */
export async function runNamed(ctx: FlowContext, names: readonly string[]): Promise<{ summary: string; report: string }> {
  const { checks, flows } = boardOf(ctx);
  const root = await ctx.deps.directory(flows[0]!.id);
  const summary: string[] = [];
  const report: string[] = [];
  for (const step of checks.final.filter(({ name }) => names.includes(name))) {
    const result = await run(ctx, root, step);
    summary.push(`${step.name}: ${result.ok ? "đạt" : "lỗi"}.`);
    report.push(`### ${step.name}: ${result.ok ? "passed" : "failed"}\n$ ${commandText(step)}\n${excerpt(result.output, 12_000)}`);
  }
  return { summary: summary.join(" "), report: report.join("\n\n") };
}

/** The end-to-end commands that try a few cases of a longer one: the longer command plus arguments that select them. */
export function sampleSteps(steps: readonly FlowCheckStep[]): Set<FlowCheckStep> {
  const e2e = steps.filter(({ kind }) => kind === "e2e");
  const longer = (sample: FlowCheckStep, full: FlowCheckStep) =>
    full.cwd === sample.cwd && full.argv.length < sample.argv.length && full.argv.every((arg, index) => arg === sample.argv[index]);
  return new Set(e2e.filter((step) => e2e.some((full) => longer(step, full))));
}

/** After a red round, what was red comes first; only when that is green is the whole command worth its time. */
async function runFinalStep(ctx: FlowContext, root: string, step: FlowCheckStep, wasRed: boolean): Promise<CommandResult> {
  if (!wasRed || !step.retryArgs) return run(ctx, root, step);
  ctx.deps.log("info", `${step.name}: chạy lại phần chưa đạt trước.`);
  const retry = await run(ctx, root, { ...step, argv: [...step.argv, ...step.retryArgs] });
  if (!retry.ok || ctx.signal.aborted) return retry;
  ctx.deps.log("info", `${step.name}: phần chưa đạt đã xanh, chạy đủ một lần.`);
  const full = await run(ctx, root, step);
  return { ...full, durationMs: retry.durationMs + full.durationMs };
}

/** Runs the final commands, then sends each failure to the flow that caused it. */
export async function finalTests(ctx: FlowContext): Promise<void> {
  const { checks, final: earlier, flows } = boardOf(ctx);
  const root = await ctx.deps.directory(flows[0]!.id);
  // Cut off without any change to the code: what passed stays, only the rest runs again.
  const goesOn = earlier?.status === "running";
  const passed = new Set(goesOn ? earlier.steps.filter(({ status }) => status === "passed").map(({ name }) => name) : []);
  ctx.deps.mutate((r) => {
    r.flows!.final = {
      status: "running",
      round: (earlier?.round ?? 0) + (goesOn ? 0 : 1),
      steps: checks.final.map(({ name }) => earlier?.steps.find((step) => passed.has(name) && step.name === name) ?? { name, status: "pending" }),
      open: [],
    };
  });
  const names = checks.final.map(({ name }) => name).filter((name) => !passed.has(name));
  ctx.deps.log("info", `${goesOn ? "Chạy tiếp" : "Mọi luồng đã đạt. Bắt đầu"} test cuối: ${names.join(", ")}.`);
  const setStep = (index: number, change: { status: "running" | "passed" | "failed"; durationMs?: number }) =>
    ctx.deps.mutate((r) => {
      Object.assign(r.flows!.final!.steps[index]!, change);
    });

  const failures: string[] = [];
  const broken: string[] = [];
  const held: string[] = [];
  const samples = sampleSteps(checks.final);
  const wasRed = new Set(earlier?.steps.filter(({ status }) => status === "failed").map(({ name }) => name));
  for (const [index, step] of checks.final.entries()) {
    if (passed.has(step.name)) continue;
    // The code changes after a failure and everything runs again, so hours of end-to-end tests would be thrown away.
    // The samples still run: one round of fixing should see as many problems as it can get cheaply.
    if (failures.length > 0 && samples.size > 0 && step.kind === "e2e" && !samples.has(step)) {
      held.push(step.name);
      continue;
    }
    setStep(index, { status: "running" });
    const result = await runFinalStep(ctx, root, step, wasRed.has(step.name));
    setStep(index, { status: result.ok ? "passed" : "failed", durationMs: result.durationMs });
    if (!result.ok) {
      failures.push(`### ${step.name}\n$ ${commandText(step)}\n${excerpt(result.output, 12_000)}`);
      broken.push(result.output);
    }
  }
  if (held.length > 0) ctx.deps.log("info", `Có bước đỏ nên chưa chạy bộ E2E đủ: ${held.join(", ")}.`);
  failures.push(...(await ctx.deps.qualityGates(ctx.signal)));
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  if (failures.length === 0) {
    ctx.deps.mutate((r) => {
      r.flows!.final!.status = "passed";
      const at = ctx.deps.now();
      for (const flow of r.flows!.flows) flow.score = flowPayoffNow(flow, r.flows, at);
    });
    ctx.deps.log("info", "Test cuối đạt hết.");
    return;
  }

  const assignment = await blame(ctx, failures.join("\n\n")).catch((error: unknown): Assignment => {
    if (ctx.signal.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return { flows: [], open: [`Chưa xác định được luồng gây lỗi (${reason}).\n${failures.join("\n").slice(0, 2000)}`], newFlow: "", run: [] };
  });
  const returned = [...new Set(assignment.flows.map(({ id }) => id))];
  ctx.deps.mutate((r) => {
    r.flows!.final!.status = returned.length > 0 ? "fixing" : "failed";
    r.flows!.final!.open = assignment.open;
    r.flows!.finalRounds.push({ round: r.flows!.final!.round, at: ctx.deps.now(), returned });
  });
  await returnBlamed(ctx, assignment, {
    opening: "The final tests of the whole job failed because of this flow:",
    why: "Test cuối lỗi",
    old: { output: broken.join("\n") },
  });
}

/** The group a flow added later is tested with: the one whose directory holds its files. */
export function joinGroup(ctx: FlowContext, id: string): void {
  const files = [...(flowOf(ctx, id).contract?.files ?? []), ...(planOf(ctx, id).files ?? [])];
  ctx.deps.mutate((r) => {
    const groups = r.flows!.checks.groups;
    if (groups.some((group) => group.flows.includes(id))) return;
    const depth = (group: FlowCheckGroup) => (files.some((file) => file.startsWith(group.test.cwd)) ? group.test.cwd.length : -1);
    const best = [...groups].sort((a, b) => depth(b) - depth(a))[0];
    best?.flows.push(id);
  });
}
