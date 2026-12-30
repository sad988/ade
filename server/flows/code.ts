/** Codes one flow whose contract is locked, or fixes the tests the Critic found weak. */
import { boardOf, type FlowContext, flowOf, planOf, plansOf, putAside, sendBack, sendBackRecalled, update } from "./context";
import { promptInput } from "./debate";
import { tasksConflict } from "./workspace/files";
import { codePrompt, type CodePromptInput, type FlowPromptInput, testFixPrompt } from "./prompts";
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

/** The digest of the code a flow holds, test files left out; nothing when the job has no worktree of its own to read. */
export async function codeKeyOf(ctx: FlowContext, id: string): Promise<string | undefined> {
  const flow = flowOf(ctx, id);
  if (!flow.holdsFiles || !boardOf(ctx).checkpoints) return undefined;
  const checkpoints = await ctx.deps.checkpoints(await ctx.deps.directory(id));
  if (!checkpoints) {
    ctx.deps.log("warn", `${id}: job không có worktree riêng, nên không so được code trước và sau khi sửa test; bỏ so codeKey.`);
    return undefined;
  }
  try {
    return await checkpoints.codeKey(ownerOf(flow, plansOf(ctx)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.deps.log("warn", `${id}: không đọc được code để so trước và sau khi sửa test (${message}); bỏ so codeKey.`);
    return undefined;
  }
}

export async function code(ctx: FlowContext, id: string, start: { hadCode: boolean }): Promise<void> {
  const base = await promptInput(ctx, id);
  const { patches, weakTests } = base.flow;
  let misfits: string[] = [];
  if (patches.length > 0) {
    const checkpoints = await ctx.deps.checkpoints(base.cwd);
    misfits = checkpoints ? await checkpoints.bringBack(patches) : [...patches];
    update(
      ctx,
      id,
      (flow) => {
        flow.patches = [];
        // Not all code is back as the Critic read it: its advice becomes a remark and the flow is coded again as a whole.
        if (misfits.length > 0 && flow.weakTests.length > 0) {
          flow.remarks.push(...flow.weakTests.map((weak) => `${weak.id}: ${weak.advice}`));
          flow.weakTests = [];
          delete flow.testFault;
          delete flow.codeKey;
        }
      },
      misfits.length > 0 && weakTests.length > 0 ? "Code cất trước không khớp nữa: góp ý về test thành lời dặn, code làm lại." : undefined,
    );
  }
  if (weakTests.length > 0 && misfits.length === 0) return fixTests(ctx, id, base, start, patches.length > 0);
  let input: CodePromptInput = {
    ...base,
    properties: base.flow.formal?.properties.filter(({ status }) => status === "proved") ?? [],
    minorConcerns: flowOf(ctx, id).remarks,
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
    // The findings were fixed; the fixes made so far still count.
    if (flow.deslop) flow.deslop.findings = [];
  }, "Code xong, chờ gom test.");
}

/**
 * Fixes the tests the Critic found weak. The code must stay as the Critic read it, so the coder may only change test files:
 * a change to the code, or a request for more files, goes back to the debate.
 */
async function fixTests(ctx: FlowContext, id: string, base: FlowPromptInput, start: { hadCode: boolean }, patched: boolean): Promise<void> {
  if (!start.hadCode || patched || flowOf(ctx, id).codeKey === undefined) {
    const codeKey = await codeKeyOf(ctx, id);
    update(ctx, id, (flow) => {
      if (codeKey === undefined) delete flow.codeKey;
      else flow.codeKey = codeKey;
    });
  }
  const { weakTests, testFault = false } = flowOf(ctx, id);
  const raw = await ctx.slots(() =>
    ctx.deps.turn({ role: "executor", flowId: id, label: `${id} · Sửa test`, prompt: () => testFixPrompt({ ...base, weakTests, testFault }) }, ctx.signal),
  );
  const { needFiles, contractProblem, modelRemark } = parseCodeReport(raw, planOf(ctx, id).targetCwd, id);
  if (modelRemark) update(ctx, id, (flow) => flow.remarks.push(modelRemark), "Coder lưu ý về mô hình AnTT; test vẫn đi tiếp, test contract quyết định.");
  if (contractProblem) {
    return sendBack(ctx, id, `The coder says the contract cannot be met as written:\n${contractProblem}`, { why: "Contract không làm được như đã viết" });
  }
  const more = needFiles.filter((file) => !flowOf(ctx, id).contract!.files.includes(file));
  if (more.length > 0) {
    return sendBack(ctx, id, `Fixing the tests needs more files: ${more.join(", ")}. Only test files may change now.`, { why: "Sửa test cần thêm file" });
  }
  const before = flowOf(ctx, id).codeKey;
  const after = before === undefined ? undefined : await codeKeyOf(ctx, id);
  if (before !== undefined && after !== undefined && after !== before) {
    return sendBack(ctx, id, "The coder changed code while it was only allowed to fix tests. The code goes back to the debate with the tests.", {
      why: "Sửa test đã đổi code",
    });
  }
  const { recall } = flowOf(ctx, id);
  if (recall) return sendBackRecalled(ctx, id);
  update(ctx, id, (flow) => {
    flow.weakTests = [];
    delete flow.testFault;
    delete flow.codeKey;
    flow.phase = "queued";
    flow.blockedBy = [];
  }, testFault ? "Đã sửa bộ test, chờ test lại." : "Đã sửa test theo góp ý của Critic, chờ test lại.");
}
