/** One job in the outside world: worktrees, agents, proofs and commits for the steps of its flows. */
import path from "node:path";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import {
  type AdeRun,
  firstExecutionTarget,
  isExecutionTarget,
  type WorkspaceTargetInput,
  type WorkspaceTaskPlan,
} from "../../shared/contracts";
import { type FlowBoard, FlowBoardSchema } from "../../shared/flows";
import { DEBATE_THREAD_ID, forumThreadIdForTask } from "../../shared/forum";
import { commitTypeForRun, type ExecFn } from "../continuous-extras";
import type { AnttConfig } from "../formal";
import { markDebate } from "../engine/run-timings";
import { makeId, runShortId } from "../engine/run-ids";
import type { AdeRunStore } from "../store";
import { type AgentHost, JobAgents } from "./agents";
import { type Checkpoints, gitCheckpoints } from "./workspace/checkpoints";
import { programExists, runCommand } from "./workspace/command";
import type { FlowContext, FlowDeps, FlowTurn } from "./context";
import { splitJob } from "./debate";
import { type FileOwner, ownedDiff } from "./workspace/files";
import { mergedFormal, newFormalState, type ProofHost, prove, recheckProofs } from "./proofs";
import type { FlowPlan } from "./replies";
import { createContext, newFlow, runFlows } from "./runner";
import { ownerOf } from "./schedule";
import { createSharedWorktree, isRunWorktree } from "./workspace/worktree";

export interface JobHost extends AgentHost {
  exec: ExecFn;
  notify: (message: { title: string; body: string; key: string }) => void;
  antt: (formal: Parameters<ProofHost["config"]>[0]) => Promise<{ cfg: AnttConfig; formalDir: string; finalKernelRecheck: boolean }>;
  /** Issues of the configured quality gates in these directories. */
  qualityGates: (places: { plan: WorkspaceTaskPlan; cwd: string }[], signal: AbortSignal) => Promise<string[]>;
  /** Notes the state before anybody codes, which the quality gates compare with. */
  prepareGates: (plans: WorkspaceTaskPlan[], signal: AbortSignal) => Promise<void>;
  releaseSlot: () => void;
  acquireSlot: (signal: AbortSignal) => Promise<void>;
  collectDiff: (cwd: string) => Promise<{ diffStat: string; diffFiles: string[] }>;
  command?: FlowDeps["command"];
  programExists?: FlowDeps["programExists"];
}

interface Place {
  cwd: string;
  workspace: PaseoWorkspaceHandle;
  /** Made for this job, so ADE may commit and undo there. */
  own: boolean;
}

/** A thread is open while somebody may still write in it: the split until it is agreed, a flow until it passed. */
function closeDoneThreads(run: AdeRun): void {
  const passed = new Set(run.flows?.flows.filter(({ phase }) => phase === "passed").map(({ id }) => forumThreadIdForTask(id)));
  for (const thread of run.forum.threads) {
    if (thread.id === DEBATE_THREAD_ID) thread.status = run.status === "debating" ? "open" : "resolved";
    else if (thread.kind === "task") thread.status = passed.has(thread.id) ? "resolved" : "open";
  }
}

export class FlowJob {
  private readonly agents: JobAgents;
  private readonly places = new Map<string, Promise<Place>>();
  private readonly checkpoints = new Map<string, Checkpoints>();

  constructor(
    private readonly host: JobHost,
    private readonly runId: string,
    /** Directory for code that is put aside. */
    private readonly patchDir: string,
  ) {
    this.agents = new JobAgents(host, runId);
  }

  private get store(): AdeRunStore {
    return this.host.store;
  }

  private run(): AdeRun {
    const run = this.store.get(this.runId);
    if (!run) throw new Error("Run was deleted.");
    return run;
  }

  private mutate(fn: (run: AdeRun) => void): void {
    // A stopped engine must not write late: the next instance owns the stored run.
    if (this.host.stopping()) return;
    this.store.mutate(this.runId, (run) => {
      fn(run);
      if (run.flows) run.formal = mergedFormal(run);
      closeDoneThreads(run);
    });
  }

  private readonly log = (level: "info" | "warn", message: string): void => {
    if (!this.host.stopping()) this.store.appendLog(this.runId, level, message);
  };

  // -------------------------------------------------------------------------
  // The list of flows
  // -------------------------------------------------------------------------

  /** Analyses the job and cuts it into flows. */
  async plan(note: string | undefined, signal: AbortSignal): Promise<void> {
    this.mutate((run) => {
      run.status = "debating";
      run.currentRound = 1;
      markDebate(run, "started", new Date().toISOString());
    });
    this.store.appendLog(this.runId, "info", note ? "Cắt lại các luồng theo yêu cầu của bạn..." : "Đang so tài liệu với code và cắt công việc thành luồng nhỏ...");
    try {
      const run = this.run();
      const plan = await splitJob(await this.context(signal), {
        note,
        specOff: run.config.specMode === "off",
      });
      this.savePlan(plan);
    } finally {
      this.mutate((run) => markDebate(run, "finished", new Date().toISOString()));
    }
  }

  private savePlan(plan: FlowPlan & { remarks: string[] }): void {
    const now = new Date().toISOString();
    this.mutate((run) => {
      run.consensusReached = true;
      run.agreedPlanSummary = planText(plan);
      run.tasksPlan = plan.tasks;
      run.flows = FlowBoardSchema.parse({ checks: plan.checks, setup: plan.setup, flows: plan.tasks.map(({ id }) => newFlow(id, now)) });
      run.executions = [];
      if (plan.spec) {
        run.spec = {
          id: run.spec?.id ?? makeId("spec"),
          title: plan.spec.title || run.spec?.title || run.title,
          markdown: plan.spec.markdown,
          status: "ready",
          version: (run.spec?.version ?? 0) + 1,
          updatedAt: now,
          source: run.spec ? "revised" : "generated",
        };
      }
    });
    this.store.appendLog(this.runId, "info", `Đã cắt thành ${plan.tasks.length} luồng.`);
  }

  /** The person agreed; `selected` leaves out the other flows. */
  approve(note: string | undefined, selected: readonly string[] | undefined): void {
    this.mutate((run) => {
      const board = run.flows;
      if (!board) return;
      if (note) board.approvalNote = note;
      if (!selected?.length) return;
      run.tasksPlan = run.tasksPlan.filter(({ id }) => selected.includes(id));
      board.flows = board.flows.filter(({ id }) => selected.includes(id));
      for (const group of board.checks.groups) group.flows = group.flows.filter((id) => selected.includes(id));
      board.checks.groups = board.checks.groups.filter(({ flows }) => flows.length > 0);
    });
  }

  // -------------------------------------------------------------------------
  // The flows
  // -------------------------------------------------------------------------

  /** Runs the flows until the final tests are through. */
  async execute(options: { resumed: boolean; revisionNote: string | undefined }, signal: AbortSignal): Promise<void> {
    if (options.resumed) await this.agents.stopLeftovers();
    const now = new Date().toISOString();
    this.mutate((run) => {
      run.status = "executing";
      const known = new Set(run.executions.map(({ taskId }) => taskId));
      for (const task of run.tasksPlan) {
        if (known.has(task.id)) continue;
        run.executions.push({
          taskId: task.id,
          title: task.title,
          description: task.description,
          targetCwd: this.target(run, task).cwd,
          sourceWorkspaceId: task.targetWorkspaceId,
          isWorktree: false,
          status: "pending",
          reviewCycles: 0,
          updatedAt: now,
        });
      }
    });
    await this.host.prepareGates(this.onePlanPerTarget(), signal);
    await runFlows(await this.context(signal), { revisionNote: options.revisionNote });
  }

  /** Checks the proofs again; returns the section for the final gate. */
  recheck(signal: AbortSignal): Promise<string> {
    return recheckProofs(this.proofs(), signal);
  }

  private onePlanPerTarget(): WorkspaceTaskPlan[] {
    const run = this.run();
    const seen = new Set<string>();
    return run.tasksPlan.filter((task) => {
      const { cwd } = this.target(run, task);
      return !seen.has(cwd) && seen.add(cwd);
    });
  }

  private target(run: AdeRun, task: WorkspaceTaskPlan): WorkspaceTargetInput {
    const targets = run.targets.filter(isExecutionTarget);
    const target =
      targets.find(({ cwd }) => cwd === task.targetCwd) ??
      targets.find(({ workspaceId }) => workspaceId === task.targetWorkspaceId) ??
      firstExecutionTarget(run.targets);
    if (!target) throw new Error(`Không có thư mục nào để code luồng ${task.id}.`);
    return target;
  }

  /** The one place all flows of a target are coded in. */
  private place(flowId: string): Promise<Place> {
    const run = this.run();
    const task = run.tasksPlan.find(({ id }) => id === flowId);
    if (!task) throw new Error(`Không có luồng ${flowId}.`);
    const target = this.target(run, task);
    let place = this.places.get(target.cwd);
    if (!place) {
      place = this.openPlace(run, target);
      this.places.set(target.cwd, place);
      place.catch(() => this.places.delete(target.cwd));
    }
    return place;
  }

  private async openPlace(run: AdeRun, target: WorkspaceTargetInput): Promise<Place> {
    const { paseo } = this.host;
    const branchPrefix = `ade/${runShortId(run.id)}-`;
    const known = run.executions.find((execution) => execution.targetCwd === target.cwd && execution.isWorktree && execution.executionWorkspaceId);
    if (known?.executionCwd) return { cwd: known.executionCwd, workspace: paseo.workspaces.ref(known.executionWorkspaceId!), own: true };

    const here = { cwd: target.cwd, workspace: paseo.workspaces.ref(target.workspaceId) };
    // A queued job usually got a worktree of its own, but falls back to the person's checkout.
    if (run.createdWorkspaceIds?.includes(target.workspaceId) && (await isRunWorktree(target.cwd, branchPrefix))) {
      this.usePlace(target, { ...here, own: true }, undefined);
      return { ...here, own: true };
    }
    if (!target.isGit || !run.config.autoCreateWorktree) {
      this.usePlace(target, { ...here, own: false }, undefined);
      return { ...here, own: false };
    }
    const position = run.targets.findIndex(({ cwd }) => cwd === target.cwd) + 1;
    const { workspace, cwd, branchName } = await createSharedWorktree(paseo, {
      title: `[ADE] ${run.title.slice(0, 40)}`,
      targetCwd: target.cwd,
      branchName: `${branchPrefix}flows-${position}`,
      onRetry: (message) => this.log("warn", message),
    });
    this.usePlace(target, { cwd, workspace, own: true }, branchName);
    this.log("info", `Các luồng làm chung trong worktree "${branchName}" tại ${cwd}.`);
    return { cwd, workspace, own: true };
  }

  /** Saved for every flow at once, so a restart finds the worktree again. */
  private usePlace(target: WorkspaceTargetInput, place: Place, branchName: string | undefined): void {
    this.mutate((run) => {
      for (const execution of run.executions) {
        if (execution.targetCwd !== target.cwd) continue;
        execution.executionWorkspaceId = place.workspace.id;
        execution.executionCwd = place.cwd;
        execution.isWorktree = branchName !== undefined;
        if (branchName) execution.branchName = branchName;
      }
    });
  }

  private async checkpointsFor(cwd: string): Promise<Checkpoints | null> {
    const places = await Promise.all(this.places.values());
    if (!places.some((place) => place.cwd === cwd && place.own)) return null;
    let checkpoints = this.checkpoints.get(cwd);
    if (!checkpoints) {
      checkpoints = gitCheckpoints({ cwd, patchDir: this.patchDir, exec: this.host.exec });
      this.checkpoints.set(cwd, checkpoints);
    }
    return checkpoints;
  }

  // -------------------------------------------------------------------------
  // The outside world of the steps
  // -------------------------------------------------------------------------

  private async context(signal: AbortSignal): Promise<FlowContext> {
    const run = this.run();
    const { formalDir } = await this.host.antt(null);
    const { config } = run;
    const maxAgents = config.scalingMode === "fixed" ? (config.maxConcurrentTasks ?? 6) : (config.maxAutoConcurrency ?? 6);
    return createContext(this.deps(signal), {
      signal,
      formal: config.verification?.mode === "antt",
      formalDir: modelDirectory(formalDir),
      maxRounds: config.maxDebateRounds,
      maxAgents,
    });
  }

  private deps(jobSignal: AbortSignal): FlowDeps {
    const { host, runId } = this;
    const proofs = this.proofs();
    return {
      getRun: () => this.run(),
      mutate: (fn) => this.mutate(fn),
      log: this.log,
      now: () => new Date().toISOString(),
      turn: (turn, signal) => this.turn(turn, signal),
      directory: async (flowId) => (await this.place(flowId)).cwd,
      command: (argv, options) => (host.command ?? runCommand)(argv, options),
      programExists: host.programExists ?? programExists,
      checkpoints: (cwd) => this.checkpointsFor(cwd),
      formalState: (root, properties) => newFormalState(proofs, root, properties),
      prove: (flowId, signal) => prove(proofs, flowId, signal),
      qualityGates: async (signal) => {
        const places = await Promise.all(this.onePlanPerTarget().map(async (plan) => ({ plan, cwd: (await this.place(plan.id)).cwd })));
        return host.qualityGates(places, signal);
      },
      ask: (flowId, question) => this.ask(flowId, question),
      takeAnswers: (flowId) =>
        this.store
          .takeUnconsumedHumanPosts(runId, forumThreadIdForTask(flowId))
          .map(({ body }) => body)
          .join("\n\n"),
      whileIdle: async (wait) => {
        host.releaseSlot();
        await wait();
        if (!jobSignal.aborted) await host.acquireSlot(jobSignal);
      },
      commitMessage: (flowId) => {
        const run = this.run();
        const title = run.tasksPlan.find(({ id }) => id === flowId)?.title ?? flowId;
        const subject = `${commitTypeForRun(run)}: ${title.replace(/[.\s]+$/, "")}`;
        return `${subject.length <= 72 ? subject : `${subject.slice(0, 71).trimEnd()}…`}\n\nADE run: ${run.id}, flow ${flowId}`;
      },
    };
  }

  private proofs(): ProofHost {
    return {
      getRun: () => this.run(),
      mutate: (fn) => this.mutate(fn),
      log: this.log,
      config: async (formal) => {
        const { cfg, finalKernelRecheck } = await this.host.antt(formal);
        return { cfg, useCoreKernel: finalKernelRecheck };
      },
      prover: async (flowId, label, prompt, signal) => {
        const { workspace } = await this.place(flowId);
        return this.agents.turn({ role: "prover", flowId, label, prompt, workspace }, signal);
      },
    };
  }

  private async turn(turn: FlowTurn, signal: AbortSignal): Promise<string> {
    const run = this.run();
    const { role, flowId } = turn;
    const first = run.executions[0]?.taskId;
    const planning = run.executions.length === 0;
    const place = planning ? null : await this.place(flowId ?? first!);
    const debateWorkspace = run.debateWorkspaceId ?? run.primaryWorkspaceId ?? firstExecutionTarget(run.targets)?.workspaceId;
    const workspace = place?.workspace ?? this.host.paseo.workspaces.ref(debateWorkspace ?? run.targets[0]!.workspaceId);
    const text = await this.agents.turn({ ...turn, workspace }, signal);
    if (role === "executor" && flowId && place) await this.recordChanges(flowId, place.cwd, text);
    return text;
  }

  /** What the flow changed, taken before its code is committed. */
  private async recordChanges(flowId: string, cwd: string, report: string): Promise<void> {
    const run = this.run();
    const flow = run.flows?.flows.find(({ id }) => id === flowId);
    if (!flow) return;
    const owner: FileOwner = ownerOf(flow, new Map(run.tasksPlan.map((plan) => [plan.id, plan])));
    const { diffStat, diffFiles } = ownedDiff(await this.host.collectDiff(cwd), owner);
    this.mutate((r) => {
      const execution = r.executions.find(({ taskId }) => taskId === flowId);
      if (!execution) return;
      execution.lastExecutorOutput = report;
      execution.diffStat = diffStat || execution.diffStat;
      execution.diffFiles = [...new Set([...(execution.diffFiles ?? []), ...diffFiles])];
    });
  }

  private ask(flowId: string, question: string): void {
    const run = this.run();
    const title = run.tasksPlan.find(({ id }) => id === flowId)?.title ?? flowId;
    const threadId = forumThreadIdForTask(flowId);
    this.store.ensureForumThread(this.runId, { id: threadId, kind: "task", taskId: flowId, title: `${flowId} · ${title}` });
    this.store.addForumPost(this.runId, {
      threadId,
      authorRole: "system",
      agentId: null,
      kind: "status",
      summary: `${flowId} cần bạn trả lời`,
      body: question,
    });
    this.host.notify({
      title: `ADE cần bạn trả lời: ${flowId} · ${title}`,
      body: `${run.title}: ${question.split("\n")[0]!.slice(0, 160)}`,
      key: `ade-ask-${this.runId}-${flowId}`,
    });
  }
}

/** The text of the plan gate. */
export function planGateSummary(run: AdeRun): string {
  const board: FlowBoard | undefined = run.flows;
  if (!board) return run.agreedPlanSummary;
  const flows = run.tasksPlan.map((task) => {
    const after = task.dependsOn.length > 0 ? ` · sau ${task.dependsOn.join(", ")}` : "";
    return `- **${task.id} · ${task.title}**${after}\n  ${task.description.split("\n")[0]}\n  File: ${(task.files ?? []).join(", ")}`;
  });
  const command = ({ name, argv, cwd }: FlowBoard["checks"]["final"][number]) => `${name}: \`${argv.join(" ")}\`${cwd ? ` (trong ${cwd})` : ""}`;
  return [
    run.agreedPlanSummary,
    `## ${flows.length} luồng\n${flows.join("\n")}`,
    `## Cách test\nTest contract (2 đến 3 luồng một lượt):\n${board.checks.groups.map((group) => `- ${group.flows.join(", ")}: ${[...group.build, group.test].map(command).join("; ")}`).join("\n")}\n\nTest cuối, một lần khi mọi luồng đã đạt:\n${board.checks.final.map((step) => `- ${command(step)}`).join("\n")}`,
    board.setup ? `## Chuẩn bị môi trường\n${board.setup}` : "",
    run.config.verification?.mode === "antt" ? "" : "⚠ AnTT đang tắt: contract không được chứng minh.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function planText({ summary, questions, alreadyDone, remarks }: FlowPlan & { remarks: string[] }): string {
  const list = (title: string, items: readonly string[]) => (items.length > 0 ? `## ${title}\n${items.map((item) => `- ${item}`).join("\n")}` : "");
  return [
    summary,
    list("Câu hỏi cần bạn trả lời (ghi vào ô ghi chú khi duyệt)", questions),
    list("Đã đúng sẵn, không làm lại", alreadyDone),
    list("Lưu ý khi kiểm tra cách cắt", remarks),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The text of the final gate about the flows. */
export function finalGateSummary(run: AdeRun): string {
  const final = run.flows?.final;
  if (!final) return "";
  const icon = { passed: "✓", failed: "✗", running: "…", pending: "–" } as const;
  return [
    "## Test cuối",
    final.steps.map(({ name, status }) => `- ${icon[status]} ${name}`).join("\n"),
    final.open.length > 0 ? `⚠ Lỗi không thuộc luồng nào, cần bạn quyết định:\n${final.open.map((item) => `- ${item}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The models are part of the code, so a setting that points outside of it does not count. */
export function modelDirectory(setting: string): string {
  const relative = path.normalize(setting).replace(/\/+$/, "");
  return path.isAbsolute(relative) || relative === "." || relative.split("/")[0] === ".." ? "formal" : relative;
}

export const jobPatchDir = (root: string, runId: string): string => path.join(root, runId.replace(/[^\w-]/g, "-"));
