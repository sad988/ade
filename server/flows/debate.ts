/** The debates: how the job is cut into flows, and the contract of each flow. */
import path from "node:path";
import type { AdeRun } from "../../shared/contracts";
import { DEBATE_ROUNDS, findingKey, type FlowState } from "../../shared/flows";
import type { FormalState } from "../../shared/formal";
import { approvedPropertiesHash } from "../formal";
import { askAgent, askPerson, boardOf, type FlowContext, flowOf, lockContract, planOf, plansOf, sendBack, update } from "./context";
import {
  concernFixPrompt,
  draftPrompt,
  type FlowPromptInput,
  redraftPrompt,
  retryPrompt,
  reviewEvidencePrompt,
  reviewPrompt,
  splitPrompt,
  splitReviewPrompt,
  splitRevisionPrompt,
} from "./prompts";
import { isFirstDraft, noteFirstBug } from "./workspace/judge";
import { type ReuseCheck, type ReuseOwner, checkReuse } from "./workspace/reuse";
import { disagreementQuestion } from "./questions";
import {
  type CaseInput,
  concernFixes,
  type ContractDraft,
  type FlowPlan,
  isComplete,
  type Objection,
  parseContract,
  parseContractReview,
  parseFlowPlan,
  repairObjection,
  vacuousAgreement,
} from "./replies";
import { allDependents, isLocked, ownerOf } from "./schedule";

// ---------------------------------------------------------------------------
// Splitting the job
// ---------------------------------------------------------------------------

/** One proposal, one check, one correction: the flows get their own debates later. */
export async function splitJob(ctx: FlowContext): Promise<FlowPlan & { remarks: string[] }> {
  const run = ctx.deps.getRun();
  const read = (raw: string, last: boolean) => parseFlowPlan(raw, run.targets, { last, integrationTests: run.config.integrationTests });
  const ask = (label: string, prompt: string) =>
    askAgent(ctx, { role: "proposer", flowId: null, label, prompt: () => prompt }, read);

  const plan = await ask("Phân tích và cắt nhỏ", splitPrompt(run));
  const review = await askAgent(
    ctx,
    { role: "critic", flowId: null, label: "Kiểm tra cách cắt", prompt: () => splitReviewPrompt(run, planText(plan)) },
    (raw, last) => parseContractReview(raw, { last }),
  );
  const remarks = review.minor;
  if (review.blocking.length === 0) return { ...plan, remarks };
  const revision = splitRevisionPrompt(ctx.deps.getRun(), review.blocking);
  const corrected = await askAgent(
    ctx,
    {
      role: "proposer",
      flowId: null,
      label: "Sửa cách cắt",
      prompt: (fresh) => (fresh ? `${splitPrompt(run)}\n\nYour first version:\n${planText(plan)}\n\n${revision}` : revision),
    },
    read,
  );
  return { ...corrected, remarks };
}

function planText({ summary, spec, tasks, checks, setup, questions, alreadyDone, difficulty, parallel }: FlowPlan): string {
  const flows = tasks.map(({ id, title, description, targetCwd, files, dependsOn, requirementIds, acceptanceCriteria }) => ({
    id,
    title,
    description,
    difficulty: difficulty.get(id),
    targetCwd,
    files,
    dependsOn,
    requirementIds,
    acceptanceCriteria,
  }));
  return JSON.stringify({ summary, spec, alreadyDone, questions, parallel, setup, flows, checks }, null, 2);
}

// ---------------------------------------------------------------------------
// One flow
// ---------------------------------------------------------------------------

export async function promptInput(ctx: FlowContext, id: string): Promise<FlowPromptInput> {
  const run: AdeRun = ctx.deps.getRun();
  return {
    run,
    board: boardOf(ctx),
    plans: plansOf(ctx),
    flow: flowOf(ctx, id),
    cwd: await ctx.deps.directory(id),
    ...(boardOf(ctx).setupDone ? {} : { sourceCwd: run.memoryContext?.projectRootPath }),
  };
}

/** The `reuse` of a contract, checked against the code: before setup also where the code is copied from. */
async function reuseCheck(
  ctx: FlowContext,
  input: FlowPromptInput,
  id: string,
  reuse: readonly string[],
  include: (flow: FlowState) => boolean,
): Promise<ReuseCheck> {
  // Board and plans are read together, before the first await: a flow that a direction adds meanwhile has its plan here too.
  const board = boardOf(ctx);
  const plans = plansOf(ctx);
  const roots = [input.cwd, ...(board.setupDone ? [] : [planOf(ctx, id).targetCwd, input.sourceCwd])].filter(
    (root): root is string => Boolean(root),
  );
  const owners = board.flows.filter(include);
  const others: ReuseOwner[] = await Promise.all(
    owners.map(async (flow) => ({
      id: flow.id,
      cwd: await ctx.deps.directory(flow.id),
      files: ownerOf(flow, plans).files ?? [],
    })),
  );
  return checkReuse(reuse, { roots, others });
}

const reuseProblem = (wrong: readonly string[]): string => {
  const lines = wrong.map((line) => `- ${line}`).join("\n");
  return retryPrompt(`these reuse entries do not match the code:\n${lines}\nName only files and names that exist, or remove the entry.`);
};

/** The model of a flow lives in its own directory, which belongs to the flow like its code. */
const formalDirectory = (ctx: FlowContext, id: string): string => `${ctx.formalDir}/flows/${id}/`;

const roundLabel = (flow: FlowState): string => `${flow.id} · Vòng ${flow.round}`;

/** Keeps proofs of properties that did not change. */
async function formalFor(ctx: FlowContext, flow: FlowState, draft: ContractDraft): Promise<FormalState | null> {
  if (draft.properties.length === 0) return null;
  const root = path.resolve(await ctx.deps.directory(flow.id), formalDirectory(ctx, flow.id));
  const next = await ctx.deps.formalState(root, draft.properties);
  const same = flow.formal && approvedPropertiesHash(flow.formal.properties) === approvedPropertiesHash(next.properties);
  return same ? flow.formal! : next;
}

export async function draft(ctx: FlowContext, id: string): Promise<void> {
  const input = await promptInput(ctx, id);
  const { flow } = input;
  const label = `${roundLabel(flow)} · Đề xuất`;
  const read = (raw: string, last: boolean) =>
    parseContract(raw, planOf(ctx, id).targetCwd, {
      formal: ctx.formal,
      formalFiles: formalDirectory(ctx, id),
      bugs: isFirstDraft(flow) ? "first" : flow.bugs.map((bug) => bug.id),
      cases: flow.cases.map(({ id }) => id),
      last,
    });
  const first = await askAgent(
    ctx,
    {
      role: "proposer",
      flowId: id,
      label,
      // A later round only answers the Critic; a return or a new agent needs the whole picture.
      prompt: (fresh) => (fresh || flow.round === 1 ? draftPrompt({ ...input, formal: ctx.formal }) : redraftPrompt(input)),
    },
    read,
  );
  // Sent back once; what is still wrong at the review blocks the contract.
  const check = await reuseCheck(ctx, input, id, first.contract.reuse, (other) => other.id !== id);
  const reply =
    check.wrong.length === 0
      ? first
      : await askAgent(
          ctx,
          {
            role: "proposer",
            flowId: id,
            label,
            // A new agent has not seen the contract it sent, so it gets that as well.
            prompt: (fresh) => {
              if (!fresh) return reuseProblem(check.wrong);
              const earlier = JSON.stringify(first.contract, null, 2);
              return `${draftPrompt({ ...input, formal: ctx.formal })}\n\nYour first version:\n${earlier}\n\n${reuseProblem(check.wrong)}`;
            },
          },
          read,
        );
  const formal = await formalFor(ctx, flow, reply);
  update(ctx, id, (f) => {
    // Files it still holds stay its own, or nobody would ever release them.
    const held = f.holdsFiles ? (f.contract?.files ?? []) : [];
    const contract = { ...reply.contract, files: [...new Set([...held, ...reply.contract.files])] };
    f.contract = contract;
    // The criticism last answered is productive when this redraft differs from the one it criticized.
    if (f.pendingFindingKey !== undefined) {
      if (f.pendingFindingKey !== findingKey(contract)) f.productiveFindings += 1;
      delete f.pendingFindingKey;
    }
    f.formal = formal;
    if (isFirstDraft(f)) noteFirstBug(f, reply.contract.cause, ctx.deps.now());
    f.phase = "reviewing";
  });
  if (reply.question) askPerson(ctx, id, reply.question);
}

const caseKey = ({ input, wrong, right }: CaseInput): string =>
  [input, wrong, right].map((value) => value.replace(/\s+/g, " ").trim().toLowerCase()).join("\n");

/** A case the Critic raised is kept once; a repeat of a known one keeps its id. */
function recordCase(flow: FlowState, found: CaseInput, at: string): void {
  if (flow.cases.some((known) => caseKey(known) === caseKey(found))) return;
  const last = Math.max(0, ...flow.cases.map(({ id }) => Number(id.replace(/^CASE-/, "")) || 0));
  flow.cases.push({ id: `CASE-${last + 1}`, at, ...found });
}

/**
 * A blocking concern names a case or a place. The Critic is asked once for the ones that name neither;
 * what still names neither is softened into a remark and does not block.
 */
async function checkObjections(ctx: FlowContext, flow: FlowState, objections: readonly Objection[]): Promise<{ blocking: Objection[]; softened: string[] }> {
  const open = objections.flatMap((objection, index) => (isComplete(objection) ? [] : [{ n: index + 1, text: objection.text }]));
  if (open.length === 0) return { blocking: [...objections], softened: [] };
  const fixes = await askAgent(
    ctx,
    { role: "critic", flowId: flow.id, label: `${roundLabel(flow)} · Ca cụ thể`, prompt: () => concernFixPrompt(flow, open) },
    concernFixes,
  );
  const repaired = objections.map((objection, index) => repairObjection(objection, fixes.get(index + 1)));
  return {
    blocking: repaired.filter(isComplete),
    softened: repaired.filter((objection) => !isComplete(objection)).map(({ text }) => text),
  };
}

export async function review(ctx: FlowContext, id: string): Promise<void> {
  const input = await promptInput(ctx, id);
  const { flow } = input;
  // Before the Critic and any reopen: a file that a locked contract is about to create is still there to be named.
  const reuse = await reuseCheck(ctx, input, id, flow.contract?.reuse ?? [], (other) =>
    other.id === id ? other.patches.length > 0 : isLocked(other),
  );
  const read = (raw: string, last: boolean) => parseContractReview(raw, { last });
  let reply = await askAgent(
    ctx,
    {
      role: "critic",
      flowId: id,
      label: `${roundLabel(flow)} · Phản biện`,
      prompt: (fresh) => reviewPrompt({ ...input, formal: ctx.formal, fresh: fresh || flow.round === 1 }),
    },
    read,
  );
  // Consensus without evidence gets one chance to name what was checked; the contract tests still decide.
  if (vacuousAgreement(reply, flowOf(ctx, id).contract)) {
    ctx.deps.log("warn", `${id}: phản biện đồng ý nhưng không nêu rule, test hay file nào — yêu cầu nêu bằng chứng.`);
    const again = await askAgent(
      ctx,
      { role: "critic", flowId: id, label: `${roundLabel(flow)} · Phản biện`, prompt: () => reviewEvidencePrompt(flowOf(ctx, id)) },
      read,
    );
    if (vacuousAgreement(again, flowOf(ctx, id).contract)) {
      update(ctx, id, (f) => {
        f.consensusStrikes += 1;
      }, "Phản biện vẫn không nêu bằng chứng; test contract sẽ quyết định.");
    }
    reply = again;
  }
  // Every blocking concern lands in exactly one place: the blocking ones here, the others in `softened`. Recorded before any exit below.
  const { blocking: objections, softened } = await checkObjections(ctx, flow, reply.objections);
  update(ctx, id, (f) => {
    f.softened.push(...softened);
    for (const { case: found } of objections) if (found) recordCase(f, found, ctx.deps.now());
  });
  if (reply.question) return askPerson(ctx, id, reply.question);

  const blocking = objections.map(({ text }) => text);
  const recalled: string[] = [];
  if (blocking.length > 0) {
    update(ctx, id, (f) => {
      f.blockingFindings += 1;
      if (f.contract) f.pendingFindingKey = findingKey(f.contract);
    });
  }
  for (const { id: other, reason } of reply.reopen) {
    const target = boardOf(ctx).flows.find((candidate) => candidate.id === other && candidate.id !== id);
    // A flow that builds on this one cannot be waited for; this one has to give way.
    if (!target || !isLocked(target) || allDependents([id], boardOf(ctx), plansOf(ctx)).has(other)) {
      blocking.push(`${other}: ${reason}`);
      continue;
    }
    recalled.push(other);
    update(ctx, id, (f) => {
      f.reopenChecks.push({ target: other, key: target.lockedKey ?? "" });
    });
    update(ctx, other, (f) => {
      const clash = `Contract này trái với ${id}: ${reason}`;
      f.recall = f.directed ? `${f.recall}\n\n${clash}` : clash;
    });
    ctx.deps.mutate((run) => {
      const plan = run.tasksPlan.find((candidate) => candidate.id === id);
      if (plan && !plan.dependsOn.includes(other)) plan.dependsOn.push(other);
    });
  }
  // Counted as blocking so the contract is not locked, but not as a finding of the Critic.
  blocking.push(...reuse.wrong);
  if (blocking.length > 0) {
    if (flow.round >= DEBATE_ROUNDS[flow.difficulty]) {
      update(ctx, id, (f) => (f.concerns = blocking));
      return askPerson(ctx, id, disagreementQuestion({ rounds: flow.round, proposal: flow.contract?.answer ?? "", objections: blocking }));
    }
    return update(
      ctx,
      id,
      (f) => {
        f.concerns = blocking;
        f.round += 1;
        f.phase = "drafting";
      },
      `Phản biện nêu ${blocking.length} vấn đề, sửa contract.`,
    );
  }
  // Reviewed again once the other contract is locked anew.
  if (recalled.length > 0) return update(ctx, id, () => {}, `Đợi ${recalled.join(", ")} sửa contract đang trái nhau.`);

  update(
    ctx,
    id,
    (f) => {
      f.concerns = [];
      // The softened ones of this flow are remarks too, not only the Critic's last words.
      f.remarks = [...new Set([...reply.minor, ...reuse.notes, ...f.softened])];
      f.phase = "proving";
    },
    reuse.notes.length > 0 ? `Chưa kiểm được reuse: ${reuse.notes.join("; ")}` : undefined,
  );
}

export async function prove(ctx: FlowContext, id: string): Promise<void> {
  const properties = flowOf(ctx, id).formal?.properties ?? [];
  if (properties.some(({ status }) => status !== "proved")) {
    const issues = await ctx.deps.prove(id, ctx.signal);
    // What a proof that was cut off reports says nothing about the contract.
    if (ctx.signal.aborted) throw new Error("Run canceled.");
    if (issues.length > 0) {
      const evidence = `AnTT could not prove the properties of this contract:\n${issues.map((issue) => `- ${issue}`).join("\n")}\n\nEither the rule is wrong, or the property says more than the rule guarantees.`;
      return sendBack(ctx, id, evidence, { why: "AnTT chưa chứng minh được", failure: issues });
    }
  }
  lockContract(ctx, id);
}
