/** Finds the cause of red cases while the final tests go on, and sends the flows to work that can be corrected beside them. */
import type { FlowCase, FlowCheckStep, FlowState } from "../../../shared/flows";
import { blame, commandText, returnBlamed } from "../checks";
import { boardOf, type FlowContext, flowOf, plansOf, update } from "../context";
import type { Assignment } from "../replies";
import { flowsToCode } from "../schedule";
import { runnerEvidence } from "../workspace/final-commands";
import { isEndToEndFile } from "../workspace/test-kinds";
import { failedCaseLines, MAX_NAMED } from "./cases";

/** So many red cases are looked at together at once; fewer wait this long for others with the same cause. */
const ENOUGH_CASES = 3;
const GATHER_MS = 2 * 60_000;
const LOOK_EVERY_MS = 50;

/**
 * Whether a flow only owns the end-to-end runner. It may change while a run goes on, because the runner is loaded by then. Product
 * code may not: the system under test follows its files, builds again and turns the cases red that run just then.
 */
export function ownsOnlyRunner({ formalDir }: Pick<FlowContext, "formalDir">, { contract }: FlowState): boolean {
  const files = contract?.files ?? [];
  const aside = (file: string) => file.startsWith(`${formalDir}/`) || file.endsWith(".md");
  return files.some(isEndToEndFile) && files.every((file) => isEndToEndFile(file) || aside(file));
}

/** Waits until nobody has the runner half changed: a run that starts then would load broken files. */
export async function runnerAtRest(ctx: FlowContext): Promise<void> {
  const busy = () => {
    const board = boardOf(ctx);
    const next = new Set(flowsToCode(board, plansOf(ctx)).map(({ id }) => id));
    return board.flows.some(
      (flow) =>
        ownsOnlyRunner(ctx, flow) &&
        (next.has(flow.id) || ["coding", "testing", "checking"].includes(flow.phase) || (flow.phase === "queued" && flow.blockedBy.length === 0)),
    );
  };
  if (!busy()) return;
  ctx.deps.log("info", "Đợi sửa xong bộ chạy test rồi mới chạy lệnh tiếp theo.");
  while (busy()) await pause(ctx);
}

async function pause(ctx: FlowContext): Promise<void> {
  if (ctx.signal.aborted) throw new Error("Run canceled.");
  await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
}

/** One message with other numbers in it is taken for one cause. A different cause behind it shows once the first one is fixed. */
const messageKey = ({ why = "" }: FlowCase): string => why.replace(/\d+/g, "#");

export interface Triage {
  /** Takes red cases of a command; they are placed in groups, one agent at a time. */
  add(step: FlowCheckStep, cases: readonly FlowCase[], log?: string): void;
  /** Places failures no case explains. */
  place(failures: string): Promise<void>;
  /** Sends the flow of the runner back when the runner does not take the command. No agent has to find that out. */
  returnRunner(id: string, problem: string): Promise<void>;
  /** Until every failure so far has its place. */
  settled(): Promise<void>;
  /** Flows sent back or added so far. */
  readonly returned: ReadonlySet<string>;
  /** What no flow can fix. */
  readonly open: readonly string[];
}

export function startTriage(ctx: FlowContext, addFlow: (question: string, details: string) => string): Triage {
  let waiting: { step: FlowCheckStep; entry: FlowCase; log: string }[] = [];
  const keys = new Set<string>();
  const returned = new Set<string>();
  const open: string[] = [];
  /** Corrections for a flow that is still at work on an earlier one. */
  let later: { flows: Assignment["flows"]; failures: string }[] = [];
  let working: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  ctx.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

  const send = async (assignment: Assignment, failures: string): Promise<void> => {
    for (const { id } of assignment.flows) returned.add(id);
    // The results so far no longer belong to the code that comes out of this.
    if (assignment.flows.length > 0) ctx.deps.mutate((run) => void (run.flows!.final!.changed = true));
    await returnBlamed(ctx, assignment, {
      opening: "The final tests of the whole job failed because of this flow:",
      why: "Test cuối lỗi",
      old: { output: failures },
    });
  };

  const isPassed = (id: string) => flowOf(ctx, id).phase === "passed" && !flowOf(ctx, id).recall;

  const deliver = async (assignment: Assignment, failures: string): Promise<void> => {
    open.push(...assignment.open);
    const free = assignment.flows.filter(({ id }) => isPassed(id));
    const busy = assignment.flows.filter((entry) => !free.includes(entry));
    if (free.length + (assignment.spared?.length ?? 0) > 0) await send({ ...assignment, flows: free }, failures);
    for (const entry of busy) {
      returned.add(entry.id);
      if (ownsOnlyRunner(ctx, flowOf(ctx, entry.id))) later.push({ flows: [entry], failures });
      // It has not been coded again yet, so the coder can take this in as well.
      else update(ctx, entry.id, (flow) => flow.remarks.push(`The final tests also found: ${entry.reason}\nLog: ${entry.evidence ?? ""}`), "Test cuối tìm thêm lỗi cho luồng này, sửa cùng lượt.");
    }
    const added = (assignment.added ?? []).map(({ question, reason, evidence }) =>
      addFlow(question, `The final tests of the whole job found this bug of the product:\n${reason}\n\nLog: ${evidence}`),
    );
    if (added.length === 0) return;
    for (const id of added) returned.add(id);
    ctx.deps.mutate((run) => void (run.flows!.final!.changed = true));
    ctx.deps.log("info", `Test cuối tìm ra lỗi sản phẩm chưa có luồng nào giữ: thêm ${added.join(", ")}.`);
  };

  const place = async (failures: string): Promise<void> => {
    const assignment = await blame(ctx, failures, { mayAdd: true }).catch((error: unknown): Assignment => {
      if (ctx.signal.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      return { flows: [], open: [`Chưa xác định được luồng gây lỗi (${reason}).\n${failures.slice(0, 2000)}`], newFlow: "", run: [] };
    });
    await deliver(assignment, failures);
  };

  const placeWaiting = async (): Promise<void> => {
    const group = waiting.slice(0, MAX_NAMED);
    waiting = waiting.slice(MAX_NAMED);
    for (const { entry } of group) if (entry.why) keys.add(messageKey(entry));
    const failures = [...new Set(group.map(({ step }) => step))].map((step) => {
      const own = group.filter((one) => one.step === step);
      return [`### ${step.name}`, `$ ${commandText(step)}`, failedCaseLines(own.map(({ entry }) => entry)), own.at(-1)!.log].filter(Boolean).join("\n");
    });
    ctx.deps.log("info", `Tìm nguyên nhân ${group.length} case đỏ (${group.map(({ entry }) => entry.id).join(", ")}), test vẫn chạy tiếp.`);
    await place(failures.join("\n\n"));
    waiting = waiting.filter(({ entry }) => !entry.why || !keys.has(messageKey(entry)));
  };

  /** Hands over what waited for a flow that has passed again. */
  const sendLater = async (): Promise<void> => {
    const ready = later.filter(({ flows }) => flows.every(({ id }) => isPassed(id)));
    later = later.filter((entry) => !ready.includes(entry));
    for (const { flows, failures } of ready) {
      const still = flows.filter(({ id }) => isPassed(id));
      if (still.length > 0) await send({ flows: still, open: [], newFlow: "", run: [] }, failures);
    }
  };

  const work = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    working ??= (async () => {
      await sendLater();
      while (waiting.length > 0) await placeWaiting();
    })().finally(() => (working = undefined));
    // Whoever waits in `settled` gets the error; without anybody waiting it must not end the process.
    working.catch(() => {});
    return working;
  };

  return {
    returned,
    open,
    add(step, cases, log = "") {
      for (const entry of cases) {
        const known = entry.why && keys.has(messageKey(entry));
        if (known) ctx.deps.log("info", `Case ${entry.id} đỏ cùng lý do với case đã chia lỗi: thêm vào danh sách test lại.`);
        else waiting.push({ step, entry, log });
      }
      if (waiting.length === 0) return;
      if (waiting.length >= ENOUGH_CASES) void work();
      else timer ??= setTimeout(() => void work(), GATHER_MS);
    },
    async place(failures) {
      await working;
      await place(failures);
    },
    async returnRunner(id, problem) {
      await working;
      const reason = runnerEvidence(problem);
      await deliver({ flows: [{ id, reason, evidence: problem.split("\n").at(-1)! }], open: [], newFlow: "", run: [] }, problem);
    },
    async settled() {
      while (working || waiting.length > 0) await work();
      const atWork = () => later.some(({ flows }) => flows.some(({ id }) => !isPassed(id) && ownsOnlyRunner(ctx, flowOf(ctx, id)) && flowOf(ctx, id).phase !== "asking"));
      while (later.length > 0 && atWork()) {
        await work();
        await pause(ctx);
      }
      await work();
    },
  };
}
