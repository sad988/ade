/** Codes one flow whose contract is locked. */
import { boardOf, type FlowContext, flowOf, planOf, plansOf, putAside, sendBack, sendBackRecalled, update } from "./context";
import { promptInput } from "./debate";
import { tasksConflict } from "./workspace/files";
import { codePrompt, type CodePromptInput } from "./prompts";
import { parseCodeReport } from "./replies";
import { ownerOf } from "./schedule";

/** Turns one coding step may take when it keeps finding more files. */
const MAX_FILE_REQUESTS = 3;

/** Takes the files. Must run before anything else is scheduled, so it is not part of `code`. */
export function takeFiles(ctx: FlowContext, id: string): { hadCode: boolean } {
  const hadCode = flowOf(ctx, id).holdsFiles;
  update(ctx, id, (flow) => {
    flow.phase = "coding";
    flow.holdsFiles = true;
  }, "Bắt đầu code.");
  return { hadCode };
}

export async function code(ctx: FlowContext, id: string, start: { hadCode: boolean }): Promise<void> {
  const base = await promptInput(ctx, id);
  const { patches } = base.flow;
  let misfits: string[] = [];
  if (patches.length > 0) {
    const checkpoints = await ctx.deps.checkpoints(base.cwd);
    misfits = checkpoints ? await checkpoints.bringBack(patches) : [...patches];
    update(ctx, id, (flow) => (flow.patches = []));
  }
  let input: CodePromptInput = {
    ...base,
    properties: base.flow.formal?.properties.filter(({ status }) => status === "proved") ?? [],
    minorConcerns: base.flow.remarks,
    misfits,
    hasEarlierCode: start.hadCode || misfits.length < patches.length,
  };

  for (let request = 0; ; request += 1) {
    const current = input;
    const raw = await ctx.slots(() =>
      ctx.deps.turn(
        {
          role: "executor",
          flowId: id,
          label: `${id} · Code`,
          prompt: (fresh) => codePrompt(fresh ? { ...current, moreFiles: undefined, hasEarlierCode: current.hasEarlierCode || request > 0 } : current),
        },
        ctx.signal,
      ),
    );
    const { needFiles, contractProblem, modelRemark } = parseCodeReport(raw, planOf(ctx, id).targetCwd, id);
    // The model is not the coder's to change. The tests decide whether the code does what the contract says.
    if (modelRemark) update(ctx, id, (flow) => flow.remarks.push(modelRemark), "Coder lưu ý về mô hình AnTT; code vẫn đi tiếp, test contract quyết định.");
    if (contractProblem) {
      return sendBack(ctx, id, `The coder says the contract cannot be met as written:\n${contractProblem}`, { why: "Contract không làm được như đã viết" });
    }
    const known = flowOf(ctx, id).contract!.files;
    const more = needFiles.filter((file) => !known.includes(file));
    if (more.length === 0) break;
    if (request >= MAX_FILE_REQUESTS) {
      return sendBack(ctx, id, `The coder keeps finding more files to change, now ${more.join(", ")}. The contract misses part of the work.`, {
        why: "Contract thiếu file cần sửa",
      });
    }
    update(ctx, id, (flow) => flow.contract!.files.push(...more), `Cần thêm file: ${more.join(", ")}.`);
    const plans = plansOf(ctx);
    const owner = ownerOf(flowOf(ctx, id), plans);
    const taken = boardOf(ctx).flows.some((other) => other.id !== id && other.holdsFiles && tasksConflict(owner, ownerOf(other, plans)));
    if (taken) {
      // Holding some files while waiting for others is how two flows would wait forever.
      await putAside(ctx, id);
      return update(ctx, id, (flow) => (flow.phase = "ready"), "File đang bận: cất code dở, nhả khoá và xếp hàng lại.");
    }
    input = { ...input, moreFiles: more };
  }

  const { recall } = flowOf(ctx, id);
  if (recall) return sendBackRecalled(ctx, id);
  update(ctx, id, (flow) => {
    flow.phase = "queued";
    flow.blockedBy = [];
  }, "Code xong, chờ gom test.");
}
