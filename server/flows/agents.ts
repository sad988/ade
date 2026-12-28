/** Agent turns of a job: one agent per role, flow and task, shown on the forum, with quota fallback. */
import type { PaseoAgentHandle, PaseoApi, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { AdeRun, DebateMessage } from "../../shared/contracts";
import { DEBATE_THREAD_ID, forumThreadIdForTask, type ForumPost, GENERAL_THREAD_ID } from "../../shared/forum";
import { stopLeftoverTurn } from "../engine/agent-turn";
import { makeId } from "../engine/run-ids";
import { addDebateTurn, markFirstCode } from "../engine/run-timings";
import type { MachineGuard } from "../machine-guard";
import type { AdeMcpServers } from "../memory";
import type { ResolvedRoleLaunch } from "../provider-selector";
import type { AdeRunStore } from "../store";
import type { FlowRole, FlowTurn } from "./context";
import { replyGist } from "./replies";

export type JobRole = FlowRole | "prover";

export interface AgentSlot {
  agent: PaseoAgentHandle;
  providerModel: string;
}

export interface FallbackTurn {
  role: FlowRole;
  overrideKey: string;
  counterpartProvider: () => string | undefined;
  workspace: PaseoWorkspaceHandle;
  recreate: (providerModel: string, modeId: string | undefined) => Promise<PaseoAgentHandle>;
  forumThreadId: string;
  handoffContext: () => string;
  executorNote: boolean;
  signal: AbortSignal;
  prompt: string;
  onPermissionPause: () => void;
  onRetry: (attempt: number, maxAttempts: number, error: string) => void;
  onAgentChange: (agent: PaseoAgentHandle, providerModel: string) => void;
}

/** What the engine lends to a job. */
export interface AgentHost {
  paseo: PaseoApi;
  store: AdeRunStore;
  /** The plugin is stopping: the stored run belongs to the next instance. */
  stopping: () => boolean;
  launch: (role: FlowRole, overrideKey: string) => ResolvedRoleLaunch;
  /** One turn; switches to another model when the quota is used up. */
  runTurn: (slot: AgentSlot, turn: FallbackTurn) => Promise<{ text: string }>;
  /** Holds turns and check commands back while the machine is short of memory; tests go without. */
  guard?: MachineGuard;
  /** MCP servers and labels of an agent. */
  extras: (role: FlowRole, labels: Record<string, string>) => { mcpServers?: AdeMcpServers; labels: Record<string, string> };
}

export interface AgentTurn extends Omit<FlowTurn, "role"> {
  role: JobRole;
  workspace: PaseoWorkspaceHandle;
}

const NAMES: Record<JobRole, string> = {
  proposer: "Đề xuất",
  critic: "Phản biện",
  executor: "Code",
  reviewer: "Tìm nguyên nhân",
  prover: "Chứng minh",
};
const POST_KINDS: Record<JobRole, ForumPost["kind"]> = {
  proposer: "proposal",
  critic: "critique",
  executor: "progress",
  reviewer: "review",
  prover: "proof",
};
const COUNTERPARTS: Record<JobRole, FlowRole> = {
  proposer: "critic",
  critic: "proposer",
  executor: "reviewer",
  reviewer: "executor",
  prover: "reviewer",
};

export class JobAgents {
  private readonly slots = new Map<string, AgentSlot & { used: boolean }>();

  constructor(
    private readonly host: AgentHost,
    private readonly runId: string,
  ) {}

  /** Agents outlive ADE: whatever they were doing before a restart must end before others start. */
  async stopLeftovers(): Promise<void> {
    const ids = this.host.store.get(this.runId)?.flows?.agentIds ?? [];
    await Promise.all(ids.map((id) => this.stop(this.host.paseo.agents.ref(id))));
    this.host.store.mutate(this.runId, (run) => {
      if (run.flows) run.flows.agentIds = [];
      for (const execution of run.executions) {
        delete execution.executorAgentId;
        delete execution.reviewerAgentId;
      }
    });
  }

  async turn(turn: AgentTurn, signal: AbortSignal): Promise<string> {
    const { host, runId } = this;
    const { role, flowId, label, workspace } = turn;
    if (signal.aborted) throw new Error("Run canceled.");
    const run = host.store.get(runId);
    if (!run) throw new Error("Run was deleted.");
    const launchRole: FlowRole = role === "prover" ? "executor" : role;
    const title = flowId ? (run.tasksPlan.find(({ id }) => id === flowId)?.title ?? flowId) : run.title;
    const threadId = this.thread(run, flowId, role, title);
    await host.guard?.enter(signal, (reason) => host.store.appendLog(runId, "warn", `${label}: ${reason}, đang chờ máy rảnh.`));

    const live = new Set<PaseoAgentHandle>();
    const creating = new Set<Promise<PaseoAgentHandle>>();
    const create = async (providerModel: string, modeId: string | undefined): Promise<PaseoAgentHandle> => {
      if (signal.aborted) throw new Error("Run canceled.");
      const extras = host.extras(launchRole, {
        ...(flowId ? { "ade/task": flowId } : {}),
        ...(role === "prover" ? { "ade/role": "prover", "ade/formal": "true" } : {}),
      });
      const env = await host.guard?.env();
      if (signal.aborted) throw new Error("Run canceled.");
      const pending = workspace.agents.create({
        config: {
          provider: providerModel,
          ...(modeId ? { modeId } : {}),
          ...(extras.mcpServers ? { mcpServers: extras.mcpServers } : {}),
        },
        title: `[ADE ${NAMES[role]}] ${flowId ? `${flowId} · ` : ""}${title.slice(0, 36)}`,
        labels: extras.labels,
        ...(env ? { env } : {}),
      });
      creating.add(pending);
      try {
        const agent = await pending;
        live.add(agent);
        this.register(agent, providerModel, role, flowId);
        if (signal.aborted) throw new Error("Run canceled.");
        return agent;
      } finally {
        creating.delete(pending);
      }
    };

    const key = [role, flowId ?? "job", ...(turn.task ? [turn.task] : [])].join(":");
    /** After a failed turn nobody may still be at work, and the next turn starts with a new agent. */
    const abandon = async () => {
      this.slots.delete(key);
      for (const created of await Promise.allSettled(creating)) if (created.status === "fulfilled") live.add(created.value);
      await Promise.all([...live].map((agent) => this.stop(agent)));
    };

    if (turn.anew) this.slots.delete(key);
    let slot = this.slots.get(key);
    try {
      if (!slot) {
        const launch = host.launch(launchRole, role);
        slot = { agent: await create(launch.providerModel, launch.modeId), providerModel: launch.providerModel, used: false };
        this.slots.set(key, slot);
      }
      live.add(slot.agent);
      const text = await this.post(turn, threadId, slot, async (onAgentChange) => {
        const active = slot!;
        const replies = host.store.takeUnconsumedHumanPosts(runId, threadId).map(({ body }) => `- ${body}`);
        const prompt = [turn.prompt(!active.used), replies.length > 0 ? `## The person wrote\n${replies.join("\n")}` : ""].filter(Boolean).join("\n\n");
        const reply = host.runTurn(active, {
          role: launchRole,
          overrideKey: role,
          counterpartProvider: () => host.launch(COUNTERPARTS[role], COUNTERPARTS[role]).providerModel.split("/")[0],
          workspace,
          recreate: create,
          forumThreadId: threadId,
          // The agent that takes over has seen nothing of what came before.
          handoffContext: () => (active.used ? turn.prompt(true) : ""),
          executorNote: role === "executor" || role === "prover",
          signal,
          prompt,
          onPermissionPause: () => host.store.appendLog(runId, "warn", `${label}: agent đang chờ cấp quyền trong Paseo.`),
          onRetry: (attempt, max, error) =>
            host.store.appendLog(runId, "warn", `${label}: lượt bị lỗi (lần ${attempt}/${max}): ${error}. Đang thử lại...`),
          onAgentChange,
        });
        const { text } = await raceAbort(reply, signal);
        active.used = true;
        return text;
      });
      return text;
    } catch (error) {
      await abandon();
      throw error;
    }
  }

  private thread(run: AdeRun, flowId: string | null, role: JobRole, title: string): string {
    const { store } = this.host;
    if (flowId) {
      const id = forumThreadIdForTask(flowId);
      store.ensureForumThread(run.id, { id, kind: "task", taskId: flowId, title: `${flowId} · ${title}` });
      return id;
    }
    return role === "proposer" || role === "critic" ? DEBATE_THREAD_ID : GENERAL_THREAD_ID;
  }

  /** The permission hooks find the run of an agent through these ids. */
  private register(agent: PaseoAgentHandle, providerModel: string, role: JobRole, flowId: string | null): void {
    if (this.host.stopping()) return;
    this.host.store.mutate(this.runId, (run) => {
      run.flows?.agentIds.push(agent.id);
      const flow = run.flows?.flows.find(({ id }) => id === flowId);
      if (flow && role === "prover") flow.proverAgentId = agent.id;
      const execution = run.executions.find(({ taskId }) => taskId === flowId);
      if (execution && role === "executor") {
        execution.executorAgentId = agent.id;
        execution.executorProvider = providerModel;
      }
      if (execution && role === "critic") {
        execution.reviewerAgentId = agent.id;
        execution.reviewerProvider = providerModel;
      }
    });
  }

  /**
   * The model that answered a turn, once it has answered. A reviewer turn with no flow counts for every
   * flow of the board; any other turn with no flow is not recorded.
   */
  private record(turn: AgentTurn, providerModel: string): void {
    const { role, flowId } = turn;
    if (!flowId && role !== "reviewer") return;
    if (this.host.stopping()) return;
    const at = new Date().toISOString();
    this.host.store.mutate(this.runId, (run) => {
      for (const flow of run.flows?.flows ?? []) {
        if (flowId && flow.id !== flowId) continue;
        flow.models = [
          ...flow.models.filter((entry) => entry.role !== role || entry.providerModel !== providerModel),
          { role, providerModel, at },
        ];
      }
    });
  }

  /** Shows the turn on the forum, and in the debate when it belongs there. */
  private async post(
    turn: AgentTurn,
    threadId: string,
    slot: AgentSlot,
    work: (onAgentChange: FallbackTurn["onAgentChange"]) => Promise<string>,
  ): Promise<string> {
    const { store } = this.host;
    const { runId } = this;
    const { role, flowId, label } = turn;
    const startedAt = new Date().toISOString();
    const messageId = makeId("msg");
    const debater = role === "proposer" || role === "critic" ? role : null;
    if (debater) {
      store.mutate(runId, (run) => {
        run.debateMessages.push({
          id: messageId,
          round: run.flows?.flows.find(({ id }) => id === flowId)?.round ?? 1,
          role: debater,
          ...(flowId ? { flowId } : {}),
          agentId: slot.agent.id,
          provider: slot.providerModel,
          title: label,
          status: "running",
          summary: "Đang làm…",
          fullText: "",
          createdAt: startedAt,
        });
      });
    } else if (role === "executor" && flowId) {
      const summary = this.markCode(startedAt);
      if (summary) store.appendLog(runId, "info", summary);
    }
    const post = store.addForumPost(runId, {
      threadId,
      authorRole: role,
      agentId: slot.agent.id,
      provider: slot.providerModel,
      kind: POST_KINDS[role],
      status: "running",
      summary: `${label}: đang làm…`,
      body: "",
    });
    const updateMessage = (change: (message: DebateMessage, run: AdeRun) => void) => {
      if (!debater || this.host.stopping()) return;
      store.mutate(runId, (run) => {
        const message = run.debateMessages.find(({ id }) => id === messageId);
        if (message) change(message, run);
      });
    };
    try {
      const text = await work((agent, providerModel) => {
        if (post) store.updateForumPost(runId, post.id, { agentId: agent.id, provider: providerModel });
        updateMessage((message) => {
          message.agentId = agent.id;
          message.provider = providerModel;
        });
      });
      this.record(turn, slot.providerModel);
      const { summary, agrees } = replyGist(text);
      const verdict = role === "critic" ? (agrees ? "CONSENSUS" : "CONCERNS") : role === "proposer" ? "PROPOSAL" : undefined;
      if (post) {
        store.updateForumPost(runId, post.id, { status: "completed", summary: `${label}: ${summary}`, body: text, ...(verdict ? { verdict } : {}) });
      }
      updateMessage((message, run) => {
        message.status = "completed";
        message.summary = summary;
        message.fullText = text;
        if (verdict) message.verdict = verdict;
        message.finishedAt = new Date().toISOString();
        // The timings are about cutting the job up; debates of flows overlap each other.
        if (!flowId) addDebateTurn(run, debater!, startedAt, message.finishedAt);
      });
      return text;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (post && !this.host.stopping()) {
        store.updateForumPost(runId, post.id, { status: "failed", verdict: "ERROR", summary: `${label}: ${message}`.slice(0, 280) });
      }
      updateMessage((entry) => {
        entry.status = "failed";
        entry.verdict = "ERROR";
        entry.summary = message;
        entry.finishedAt = new Date().toISOString();
      });
      throw error;
    }
  }

  private markCode(now: string): string | null {
    let summary: string | null = null;
    this.host.store.mutate(this.runId, (run) => {
      summary = markFirstCode(run, now);
    });
    return summary;
  }

  private async stop(agent: PaseoAgentHandle): Promise<void> {
    await stopLeftoverTurn(agent).catch((error: unknown) => {
      if (this.host.stopping()) return;
      const message = error instanceof Error ? error.message : String(error);
      this.host.store.appendLog(this.runId, "warn", `Không dừng được agent ${agent.id}: ${message}.`);
    });
  }
}

async function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stopListening = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(new Error("Đã dừng giữa chừng."));
    signal.addEventListener("abort", onAbort, { once: true });
    stopListening = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, aborted]);
  } finally {
    stopListening();
  }
}
