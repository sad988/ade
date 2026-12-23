/**
 * Phase 2 Kanban ticket kit: column mapping, the unstarted-queued-run edit
 * guard, `ade.jobs.submit` project inheritance + non-UI gate cap, per-role
 * providerModel forwarding to `paseo.agents.create` (with auto fallback),
 * safe TODO edit/reprioritize/cancel, and `ade.loop.ping`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { JobTemplateStore } from "../server/jobs/job-templates";
import { ProjectMemoryStatusStore } from "../server/memory-status-store";
import { ProjectPrefsStore } from "../server/project-prefs";
import { AdeRunStore } from "../server/store";
import {
  deriveKanbanColumn,
  deriveTicketTitle,
  isUnstartedQueuedRun,
  KANBAN_COLUMNS,
  kanbanColumnLabel,
  KanbanColumnSchema,
  RunStatusSchema,
  type AdeRun,
  type KanbanColumn,
  type UnstartedQueuedRunProbe,
  type WorkspaceTargetInput,
} from "../shared/contracts";
import { adeSettingsSchema, type AdeSettings } from "../shared/settings";

const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];
const trackedStores: { flush(): Promise<void> }[] = [];

async function makeTmpDir(prefix = "ade-kanban-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  await new Promise((r) => setTimeout(r, 20));
  await Promise.all(trackedStores.splice(0).map((st) => st.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function settingsWith(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({
    memoryEnabled: false,
    inboxFolderEnabled: false,
    ...overrides,
  });
  return {
    async read() {
      return { status: "ready" as const, revision: "1", values };
    },
    subscribe() {
      return () => {};
    },
  };
}

const notifications = {
  async send() {
    return { status: "sent" as const };
  },
};

// ---------------------------------------------------------------------------
// Fake Paseo: two selectable models on one provider; records every
// agents.create config so tests can assert the providerModel that was passed.
// ---------------------------------------------------------------------------

const MODEL_DEFAULT = "antigravity/gemini-4-hydrogen";
const MODEL_ALT = "antigravity/gemini-4-hydrogen-ultra";

interface CreatedAgent {
  workspaceId: string;
  title: string;
  provider?: string;
  modeId?: string;
  labels?: Record<string, string>;
}

function makeFakePaseo(opts: { projectRoot: string; execTargetCwd?: string }) {
  const createdAgents: CreatedAgent[] = [];
  const execTargetCwd = opts.execTargetCwd ?? opts.projectRoot;

  const proposal = `<ade_proposal>${JSON.stringify({
    summary: "Plan OK",
    tasks: [
      {
        id: "t1",
        title: "Do the work",
        description: "Implement the ticket",
        targetCwd: execTargetCwd,
        useWorktree: false,
        acceptanceCriteria: ["Done"],
        dependsOn: [],
      },
    ],
  })}</ade_proposal>`;

  function agentOutput(title: string): string {
    if (title.includes("Proposer")) return proposal;
    if (title.includes("Critic")) {
      return `<ade_critic>{"verdict":"CONSENSUS","summary":"Agreed","concerns":[],"suggestions":[]}</ade_critic>`;
    }
    if (title.includes("Synthesizer")) {
      return `<ade_proposal>${JSON.stringify({ summary: "Final plan", tasks: [] })}</ade_proposal>`;
    }
    if (title.includes("Review")) {
      return `<ade_review>{"verdict":"APPROVED","summary":"Reviewed","issues":[]}</ade_review>`;
    }
    return "Executed cleanly.";
  }

  function makeAgent(workspaceId: string, title: string) {
    const id = `agt_${Math.random().toString(36).slice(2, 9)}`;
    return {
      id,
      title,
      async run() {
        return { status: "idle" as const, final: null, error: null, lastMessage: agentOutput(title) };
      },
      async waitForFinish() {
        return { status: "idle" as const, final: null, error: null, lastMessage: "" };
      },
      subscribe() {
        return () => {};
      },
      async refresh() {
        return null;
      },
      timeline: {
        async refetch() {
          return { entries: [] };
        },
      },
    };
  }

  const wsHandle = (id: string, directory = opts.projectRoot) => ({
    id,
    name: `ws-${id}`,
    directory,
    agents: {
      async create(o: { title?: string; config?: { provider?: string; modeId?: string }; labels?: Record<string, string> }) {
        createdAgents.push({
          workspaceId: id,
          title: o.title ?? "agent",
          provider: o.config?.provider,
          modeId: o.config?.modeId,
          labels: o.labels,
        });
        return makeAgent(id, o.title ?? "agent");
      },
    },
  });

  const paseo = {
    providers: {
      async waitForReady() {
        return {
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              label: "Antigravity",
              models: [
                { provider: "antigravity", id: "gemini-4-hydrogen", label: "Gemini 4", isDefault: true },
                { provider: "antigravity", id: "gemini-4-hydrogen-ultra", label: "Gemini 4 Ultra" },
              ],
              modes: [
                { id: "plan", label: "Plan" },
                { id: "accept-edits", label: "Accept edits", isUnattended: true },
              ],
            },
          ],
        };
      },
      async snapshot() {
        return { entries: [] };
      },
      async listModels() {
        return {
          models: [
            { id: "gemini-4-hydrogen", label: "Gemini 4", isDefault: true },
            { id: "gemini-4-hydrogen-ultra", label: "Gemini 4 Ultra" },
          ],
        };
      },
    },
    workspaces: {
      ref: (id: string) => wsHandle(id),
      async open(cwd: string) {
        return wsHandle(`wks_open_${cwd.replace(/[^a-z0-9]/gi, "_")}`, cwd);
      },
      async create(o: unknown) {
        return wsHandle(`wks_created_${createdAgents.length + 1}_${Math.random().toString(36).slice(2, 6)}`);
      },
    },
    agents: {
      ref(id: string) {
        return makeAgent("ref", `[ADE] resumed ${id}`);
      },
    },
    projects: {
      async list() {
        return {
          requestId: "r1",
          projects: [
            {
              projectId: "prj_repo",
              projectDisplayName: "repo",
              projectCustomName: "repo",
              projectRootPath: opts.projectRoot,
              projectKind: "git",
            },
          ],
        };
      },
    },
  };
  return { paseo, createdAgents };
}

interface SetupOpts {
  settings?: Partial<AdeSettings>;
  maxActiveRuns?: number;
}

async function setup(opts: SetupOpts = {}) {
  const dir = await makeTmpDir();
  const projectRoot = path.join(dir, "repo");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "README.md"), "# Demo project", "utf8");

  const store = new AdeRunStore(path.join(dir, "runs.json"));
  trackedStores.push(store);
  await store.init();
  const prefs = makePrefsStore(dir);
  await prefs.init();
  const templates = makeTemplateStore(dir);
  await templates.init();
  const memoryStatus = new ProjectMemoryStatusStore(path.join(dir, "memory-status.json"));
  trackedStores.push(memoryStatus);
  await memoryStatus.init();

  const fake = makeFakePaseo({ projectRoot });
  const engine = new AdeDebateEngine({
    paseo: fake.paseo as never,
    store,
    settings: settingsWith(opts.settings) as never,
    notifications: notifications as never,
    projectPrefs: prefs,
    jobTemplates: templates,
    memoryStatus,
    maxActiveRuns: opts.maxActiveRuns ?? 2,
  });
  engines.push(engine);
  return { dir, projectRoot, store, engine, prefs, templates, memoryStatus, ...fake };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5000, label = "condition"): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makePrefsStore(dir: string): ProjectPrefsStore {
  const store = new ProjectPrefsStore(path.join(dir, "prefs.json"));
  trackedStores.push(store);
  return store;
}

function makeTemplateStore(dir: string): JobTemplateStore {
  const store = new JobTemplateStore(path.join(dir, "templates.json"));
  trackedStores.push(store);
  return store;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("kanban columns", () => {
  it("maps every RunStatus to exactly one kanban column", () => {
    const expected: Record<string, KanbanColumn> = {
      queued: "todo",
      reading_docs: "reading_docs",
      debating: "debating",
      awaiting_plan_approval: "awaiting_approval",
      awaiting_final_approval: "awaiting_approval",
      executing: "executing",
      completed: "done",
      failed: "failed",
      canceled: "failed",
    };
    for (const status of RunStatusSchema.options) {
      expect(deriveKanbanColumn(status), `status ${status}`).toBe(expected[status]);
    }
    // Every column is reachable.
    expect(new Set(Object.values(expected))).toEqual(new Set(KanbanColumnSchema.options));
  });

  it("exposes the Vietnamese column labels in board order", () => {
    expect(KANBAN_COLUMNS.map((c) => c.id)).toEqual([...KanbanColumnSchema.options]);
    expect(kanbanColumnLabel("todo")).toBe("TODO");
    expect(kanbanColumnLabel("reading_docs")).toBe("Đọc tài liệu");
    expect(kanbanColumnLabel("debating")).toBe("Trao đổi / Phân tích");
    expect(kanbanColumnLabel("awaiting_approval")).toBe("Chờ duyệt");
    expect(kanbanColumnLabel("executing")).toBe("Đang thực thi");
    expect(kanbanColumnLabel("done")).toBe("Hoàn thành");
    expect(kanbanColumnLabel("failed")).toBe("Lỗi / Hủy");
  });

  it("deriveTicketTitle takes the first non-empty line, collapsed and capped", () => {
    expect(deriveTicketTitle("Fix the login crash\nwith details")).toBe("Fix the login crash");
    expect(deriveTicketTitle("\n\n  Add   retry logic  \nmore")).toBe("Add retry logic");
    expect(deriveTicketTitle("x".repeat(120))).toHaveLength(81); // 80 chars + ellipsis
    expect(deriveTicketTitle("")).toBe("");
  });
});

describe("isUnstartedQueuedRun", () => {
  const base: UnstartedQueuedRunProbe = {
    status: "queued",
    startedAt: undefined,
    interruptedAt: undefined,
    decidedGate: undefined,
    activeRevision: undefined,
    currentRound: 0,
    debateMessages: [],
    forum: { threads: [], posts: [] },
    spec: null,
    executions: [],
    pendingGate: null,
    gateHistory: [],
  };
  const probe = (overrides: Partial<UnstartedQueuedRunProbe> = {}) => ({ ...base, ...overrides });

  it("accepts a fresh queued ticket and rejects every touched state", () => {
    expect(isUnstartedQueuedRun(probe(), false)).toBe(true);
    expect(isUnstartedQueuedRun(probe(), true)).toBe(false); // scheduler active
    expect(isUnstartedQueuedRun(probe({ startedAt: "2026-01-01T00:00:00Z" }), false)).toBe(false);
    expect(isUnstartedQueuedRun(probe({ interruptedAt: "2026-01-01T00:00:00Z" }), false)).toBe(false);
    expect(
      isUnstartedQueuedRun(probe({ decidedGate: { kind: "plan", decision: "approve" } }), false),
    ).toBe(false);
    expect(isUnstartedQueuedRun(probe({ activeRevision: { kind: "plan", note: "x" } }), false)).toBe(false);
    expect(isUnstartedQueuedRun(probe({ currentRound: 1 }), false)).toBe(false);
    expect(
      isUnstartedQueuedRun(
        probe({
          debateMessages: [
            {
              id: "m1",
              round: 1,
              role: "proposer",
              agentId: null,
              provider: "auto",
              title: "t",
              status: "completed",
              summary: "s",
              fullText: "x",
              createdAt: "2026-01-01T00:00:00Z",
            },
          ],
        }),
        false,
      ),
    ).toBe(false);
    expect(
      isUnstartedQueuedRun(
        probe({ forum: { threads: [], posts: [{ id: "p1" } as never] } }),
        false,
      ),
    ).toBe(false);
    expect(isUnstartedQueuedRun(probe({ spec: { id: "s" } as never }), false)).toBe(false);
    expect(isUnstartedQueuedRun(probe({ executions: [{ taskId: "t" } as never] }), false)).toBe(false);
    expect(
      isUnstartedQueuedRun(probe({ pendingGate: { kind: "plan", requestedAt: "x", summary: "s" } }), false),
    ).toBe(false);
    expect(
      isUnstartedQueuedRun(
        probe({ gateHistory: [{ kind: "plan", requestedAt: "x", summary: "s" }] }),
        false,
      ),
    ).toBe(false);
    expect(isUnstartedQueuedRun(probe({ status: "executing" }), false)).toBe(false);
    expect(isUnstartedQueuedRun(probe({ status: "debating" }), false)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ade.jobs.submit: project inheritance + non-UI gate cap
// ---------------------------------------------------------------------------

describe("ade.jobs.submit project config inheritance", () => {
  it("inherits all config groups job > template > project > global for a ui ticket", async () => {
    const { engine, prefs, templates, projectRoot } = await setup({
      settings: { defaultMaxDebateRounds: 2 },
    });
    engine.setQueuePaused(true); // keep every job queued & unstarted

    prefs.save({
      projectId: "prj_repo",
      projectName: "repo",
      rootPath: projectRoot,
      knowledgePaths: ["/proj-docs"],
      referenceUrls: ["https://proj.example.com/spec"],
      debate: { maxDebateRounds: 5 },
      execution: { gatePolicy: "full_auto", maxReviewCycles: 1 },
      docScan: { docMaxFiles: 40 },
      memory: { hindsightEnabled: false, graphifyEnabled: false },
      models: { executor: { providerId: MODEL_ALT, provider: "antigravity", model: "gemini-4-hydrogen-ultra" } },
    });
    templates.save({
      name: "Deep Feature",
      description: "",
      projectId: "prj_repo",
      instructions: "",
      knowledgePaths: ["/tpl-docs"],
      referenceUrls: ["https://tpl.example.com"],
      configOverrides: { maxDebateRounds: 6 },
    });

    const { run } = await engine.submitJob({
      goal: "Build the thing",
      projectId: "prj_repo",
      source: "ui",
      priority: 7,
      knowledgePaths: ["/job-docs", "/proj-docs"], // deduped against project paths
      referenceUrls: [],
    });
    expect(run.status).toBe("queued");
    expect(run.intake).toMatchObject({ source: "ui", priority: 7, gatePolicy: "full_auto" });
    // project layer beats global defaults
    expect(run.config.maxDebateRounds).toBe(5);
    expect(run.config.maxReviewCycles).toBe(1);
    expect(run.config.docMaxFiles).toBe(40);
    expect(run.config.memory?.hindsightEnabled).toBe(false);
    expect(run.config.executorProvider).toBe(MODEL_ALT);
    // ui source is never capped: full_auto survives
    expect(run.config.requirePlanApproval).toBe(false);
    expect(run.config.requireFinalApproval).toBe(false);
    // doc strings: project then job, deduplicated (this job has no template)
    expect(run.knowledgePaths).toEqual(["/proj-docs", "/job-docs"]);
    expect(run.referenceUrls).toEqual(["https://proj.example.com/spec"]);

    // template layer beats project layer
    const { run: templated } = await engine.submitJob({
      goal: "Build the other thing",
      projectId: "prj_repo",
      template: "Deep Feature",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
    });
    expect(templated.config.maxDebateRounds).toBe(6);
    expect(templated.intake?.templateName).toBe("Deep Feature");
    // template doc strings join the project layer for templated jobs
    expect(templated.knowledgePaths).toEqual(["/proj-docs", "/tpl-docs"]);
    expect(templated.referenceUrls).toEqual(["https://proj.example.com/spec", "https://tpl.example.com"]);

    // job layer beats template and project
    const { run: jobOverride } = await engine.submitJob({
      goal: "Build the third thing",
      projectId: "prj_repo",
      template: "Deep Feature",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { maxDebateRounds: 1 },
    });
    expect(jobOverride.config.maxDebateRounds).toBe(1);

    // Template/job doc strings are per-run: they must NOT be persisted back
    // into the project's saved prefs (only the project layer is remembered).
    const savedPrefs = prefs.get("prj_repo");
    expect(savedPrefs?.knowledgePaths).toEqual(["/proj-docs"]);
    expect(savedPrefs?.referenceUrls).toEqual(["https://proj.example.com/spec"]);
  });

  it("falls back to findByRootPath when projectId has no saved prefs", async () => {
    const { engine, prefs, projectRoot } = await setup();
    engine.setQueuePaused(true);

    // Prefs saved under a legacy/different projectId but the same rootPath.
    prefs.save({
      projectId: "prj_legacy",
      projectName: "repo",
      rootPath: projectRoot,
      knowledgePaths: ["/legacy-docs"],
      execution: { gatePolicy: "manual" },
    });

    const { run } = await engine.submitJob({
      goal: "Job on path-only project",
      projectId: "prj_repo",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
    });
    // The rootPath fallback found prj_legacy's prefs: gate policy and doc
    // strings are inherited even though get("prj_repo") missed.
    expect(run.intake?.gatePolicy).toBe("manual");
    expect(run.config.requirePlanApproval).toBe(true);
    expect(run.knowledgePaths).toContain("/legacy-docs");
    engine.cancelRun(run.id);
  });

  it("caps non-UI intake gate policies at intakeMaxGatePolicy", async () => {
    const { engine, prefs, projectRoot, store } = await setup();
    engine.setQueuePaused(true);

    prefs.save({
      projectId: "prj_repo",
      projectName: "repo",
      rootPath: projectRoot,
      execution: { gatePolicy: "full_auto" },
    });

    for (const source of ["rpc", "agent_tool", "inbox_folder", "file_import"] as const) {
      const { run } = await engine.submitJob({
        goal: `Job via ${source}`,
        projectId: "prj_repo",
        source,
        knowledgePaths: [],
        referenceUrls: [],
      });
      // full_auto requested by the project, capped to the default review_plan.
      expect(run.intake?.gatePolicy, source).toBe("review_plan");
      expect(run.config.requirePlanApproval, source).toBe(true);
      expect(run.config.finalAutoApproveIfGreen, source).toBe(true);
      expect(
        store.get(run.id)?.logs.some((l) => l.message.includes("lowered from full_auto to review_plan")),
        source,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Per-role providerModel forwarding + fallback
// ---------------------------------------------------------------------------

describe("role providerModel forwarding", () => {
  async function runCompletedJob(modelsConfig: Record<string, unknown>) {
    const { engine, store, prefs, projectRoot, createdAgents } = await setup({
      settings: { deliveryMode: "branch" },
    });
    prefs.save({
      projectId: "prj_repo",
      projectName: "repo",
      rootPath: projectRoot,
      execution: { gatePolicy: "full_auto", maxReviewCycles: 0 },
      models: modelsConfig as never,
    });

    const { run } = await engine.submitJob({
      goal: "Ship the feature",
      projectId: "prj_repo",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
    });
    const done = await waitFor(
      () => (store.get(run.id)?.status === "completed" ? store.get(run.id) : null),
      15000,
      "run completed",
    );
    expect(done.status).toBe("completed");
    return { done, createdAgents };
  }

  it("passes the project-configured per-role model verbatim to paseo.agents.create", async () => {
    const { createdAgents } = await runCompletedJob({
      executor: { providerId: MODEL_ALT, provider: "antigravity", model: "gemini-4-hydrogen-ultra" },
    });

    const executorAgent = createdAgents.find((a) => a.title.includes("[ADE Exec]"));
    expect(executorAgent, "executor agent was created").toBeTruthy();
    expect(executorAgent!.provider).toBe(MODEL_ALT);
    // Debate roles fell back to automatic selection (the daemon default model).
    const proposer = createdAgents.find((a) => a.title.includes("Proposer"));
    expect(proposer?.provider).toBe(MODEL_DEFAULT);
  }, 20000);

  it("falls back to automatic selection with a warning when the configured model is unavailable", async () => {
    const { done, createdAgents } = await runCompletedJob({ executor: "missing/model-x" });

    const executorAgent = createdAgents.find((a) => a.title.includes("[ADE Exec]"));
    expect(executorAgent?.provider).not.toBe("missing/model-x");
    expect(executorAgent?.provider).toBeTruthy();
    expect(
      done.logs.some(
        (l) => l.level === "warn" && l.message.includes("missing/model-x") && l.message.includes("not available"),
      ),
    ).toBe(true);
  }, 20000);
});

// ---------------------------------------------------------------------------
// Safe TODO editing, reprioritize, cancel
// ---------------------------------------------------------------------------

describe("TODO ticket editing", () => {
  it("edits title/goal/priority on an unstarted queued run and reorders the queue", async () => {
    const { engine, store } = await setup();
    engine.setQueuePaused(true);

    const low = await engine.submitJob({
      goal: "Low priority ticket\nwith a second line",
      projectId: "prj_repo",
      source: "ui",
      priority: 1,
      knowledgePaths: [],
      referenceUrls: [],
    });
    const high = await engine.submitJob({
      goal: "High priority ticket",
      projectId: "prj_repo",
      source: "ui",
      priority: 9,
      knowledgePaths: [],
      referenceUrls: [],
    });
    expect(store.get(low.run.id)?.status).toBe("queued");
    expect(engine.getQueueState().waitingRunIds).toEqual([high.run.id, low.run.id]);

    // Edit title, goal and priority on the unstarted ticket.
    const edited = await engine.updateRun({
      runId: low.run.id,
      title: "Renamed ticket",
      goal: "Updated requirement text",
      priority: 8,
    });
    expect(edited.title).toBe("Renamed ticket");
    expect(edited.goal).toBe("Updated requirement text");
    expect(edited.intake?.priority).toBe(8);
    expect(edited.startedAt).toBeUndefined();
    // Priority 8 < 9: the high-priority ticket still leads.
    expect(engine.getQueueState().waitingRunIds).toEqual([high.run.id, low.run.id]);

    // Drop the other ticket to priority 0 → it falls behind.
    await engine.updateRun({ runId: high.run.id, priority: 0 });
    expect(engine.getQueueState().waitingRunIds).toEqual([low.run.id, high.run.id]);

    // Cancel still works through ade.runs.cancel.
    const canceled = engine.cancelRun(low.run.id);
    expect(canceled?.status).toBe("canceled");
    engine.cancelRun(high.run.id);
  });

  it("rejects edits on a queued run that already started or was interrupted", async () => {
    const { engine, store, projectRoot } = await setup();
    const now = new Date().toISOString();
    const baseRun: AdeRun = {
      id: "run_started_queued",
      title: "Started",
      goal: "goal",
      status: "queued",
      createdAt: now,
      updatedAt: now,
      targets: [
        { workspaceId: "wks_full", cwd: projectRoot, name: "repo", projectName: "repo", isGit: true, targetRole: "full" },
      ],
      knowledgePaths: [],
      referenceUrls: [],
      config: {
        maxDebateRounds: 3,
        maxReviewCycles: 0,
        requirePlanApproval: false,
        requireFinalApproval: false,
        approvalTimeoutMinutes: 0,
        onPlanTimeout: "auto_approve",
        onFinalTimeout: "auto_approve",
        autoCreateWorktree: false,
        proposerProvider: "auto",
        criticProvider: "auto",
        synthesizerProvider: "auto",
        executorProvider: "auto",
        reviewerProvider: "auto",
      },
      spec: null,
      docs: [],
      docsContextSummary: "",
      currentRound: 0,
      consensusReached: false,
      debateMessages: [],
      agreedPlanSummary: "",
      tasksPlan: [],
      executions: [],
      pendingGate: null,
      gateHistory: [],
      forum: { threads: [], posts: [] },
      intake: { source: "ui", priority: 5, queuedAt: now },
      logs: [],
      startedAt: now, // previously started, then re-queued (e.g. by a restart)
    };
    store.upsert(baseRun);
    store.upsert({ ...baseRun, id: "run_interrupted", startedAt: undefined, interruptedAt: now });
    store.upsert({
      ...baseRun,
      id: "run_with_history",
      startedAt: undefined,
      debateMessages: [
        {
          id: "m1",
          round: 1,
          role: "proposer",
          agentId: null,
          provider: "auto",
          title: "t",
          status: "completed",
          summary: "s",
          fullText: "x",
          createdAt: now,
        },
      ],
    });

    for (const id of ["run_started_queued", "run_interrupted", "run_with_history"]) {
      await expect(engine.updateRun({ runId: id, title: "nope" })).rejects.toThrow(/Cannot update run/);
      await expect(engine.updateRun({ runId: id, priority: 1 })).rejects.toThrow(/Cannot update run/);
    }
    // An active (non-queued) run is still locked too.
    const active = await engine.startRun({
      goal: "Active run",
      targets: [
        { workspaceId: "wks_full", cwd: projectRoot, name: "repo", projectName: "repo", isGit: true, targetRole: "full" },
      ],
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { requirePlanApproval: true, approvalTimeoutMinutes: 0, requireFinalApproval: false, maxReviewCycles: 0 },
    });
    await waitFor(() => store.get(active.id)?.status === "awaiting_plan_approval", 5000, "plan gate");
    await expect(engine.updateRun({ runId: active.id, title: "nope" })).rejects.toThrow(/Cannot update run/);
    engine.cancelRun(active.id);
  }, 15000);

  it("rejects non-ticket fields on an unstarted queued run", async () => {
    const { engine } = await setup();
    engine.setQueuePaused(true);
    const { run } = await engine.submitJob({
      goal: "Ticket",
      projectId: "prj_repo",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
    });
    await expect(engine.updateRun({ runId: run.id, targets: [] as never })).rejects.toThrow(/only title, goal and priority/);
    await expect(engine.updateRun({ runId: run.id, configOverrides: { maxDebateRounds: 1 } })).rejects.toThrow(
      /only title, goal and priority/,
    );
    // Goal validation still applies.
    await expect(engine.updateRun({ runId: run.id, goal: "   " })).rejects.toThrow(/must not be empty/);
    engine.cancelRun(run.id);
  });
});

// ---------------------------------------------------------------------------
// ensureProjectMemory honors the run's merged memory config (job/template
// overrides), not just project prefs + global settings.
// ---------------------------------------------------------------------------

describe("project memory probe honors run memory overrides", () => {
  it("job-level memory overrides reach ensureProjectMemory", async () => {
    // Every memory endpoint is unreachable: without the override the probe
    // records a failed bank check; with hindsightEnabled=false it records
    // "disabled" and never calls fetch for the bank.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    const { engine, store, memoryStatus } = await setup({
      settings: {
        memoryEnabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://127.0.0.1:9/mcp/memory/",
        graphifyEnabled: false,
        deliveryMode: "branch",
      },
    });
    await engine.start();

    // Run A: no memory override → probe hits the unreachable bank. full_auto
    // skips the plan gate so the run can complete.
    const a = await engine.submitJob({
      goal: "Memory probe A",
      projectId: "prj_repo",
      source: "ui",
      gatePolicy: "full_auto",
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { maxReviewCycles: 0 },
    });
    await waitFor(
      () => (store.get(a.run.id)?.status === "completed" ? store.get(a.run.id) : null),
      15000,
      "run A completed",
    );
    const statusA = memoryStatus.get("prj_repo");
    expect(statusA?.hindsight?.init).toBe("failed");
    expect(statusA?.hindsight?.bankCheck).toBe("error");

    // Run B: job-level override disables Hindsight for this run only.
    const b = await engine.submitJob({
      goal: "Memory probe B",
      projectId: "prj_repo",
      source: "ui",
      gatePolicy: "full_auto",
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { maxReviewCycles: 0, memory: { hindsightEnabled: false } },
    });
    await waitFor(
      () => (store.get(b.run.id)?.status === "completed" ? store.get(b.run.id) : null),
      15000,
      "run B completed",
    );
    const statusB = memoryStatus.get("prj_repo");
    expect(statusB?.hindsight?.init).toBeUndefined();
    expect(statusB?.hindsight?.note).toContain("disabled");
  }, 40000);
});

// ---------------------------------------------------------------------------
// ade.queue.reorder: drag-and-drop ordering of fresh queued tickets
// ---------------------------------------------------------------------------

describe("queue reorder (drag-and-drop)", () => {
  async function threeQueued() {
    const ctx = await setup();
    ctx.engine.setQueuePaused(true);
    const mk = (goal: string, priority: number) =>
      ctx.engine.submitJob({
        goal,
        projectId: "prj_repo",
        source: "ui",
        priority,
        knowledgePaths: [],
        referenceUrls: [],
      });
    const a = await mk("Ticket A", 5);
    const b = await mk("Ticket B", 5);
    const c = await mk("Ticket C", 5);
    await waitFor(
      () => (ctx.engine.getQueueState().waitingRunIds.length === 3 ? true : null),
      5000,
      "three waiters",
    );
    return { ...ctx, a: a.run, b: b.run, c: c.run };
  }

  it("reorders same-score waiters before/after and persists compact queueOrder", async () => {
    const { engine, store, a, b, c } = await threeQueued();
    expect(engine.getQueueState().waitingRunIds).toEqual([a.id, b.id, c.id]);

    const res = engine.reorderQueue(c.id, a.id, "before");
    expect(res.waitingRunIds).toEqual([c.id, a.id, b.id]);
    expect(engine.getQueueState().waitingRunIds).toEqual([c.id, a.id, b.id]);

    // Compact queueOrder 1..k persisted across every fresh queued run.
    expect(store.get(c.id)?.intake?.queueOrder).toBe(1);
    expect(store.get(a.id)?.intake?.queueOrder).toBe(2);
    expect(store.get(b.id)?.intake?.queueOrder).toBe(3);

    // Drag B after C: order becomes c, b, a.
    const res2 = engine.reorderQueue(b.id, c.id, "after");
    expect(res2.waitingRunIds).toEqual([c.id, b.id, a.id]);
    expect(store.get(c.id)?.intake?.queueOrder).toBe(1);
    expect(store.get(b.id)?.intake?.queueOrder).toBe(2);
    expect(store.get(a.id)?.intake?.queueOrder).toBe(3);

    for (const r of [a, b, c]) engine.cancelRun(r.id);
  });

  it("aligns priority to the target tier on cross-tier drags and keeps queueOrder", async () => {
    const ctx = await setup();
    const { engine, store } = ctx;
    engine.setQueuePaused(true);
    const low = await engine.submitJob({
      goal: "Low tier",
      projectId: "prj_repo",
      source: "ui",
      priority: 3,
      knowledgePaths: [],
      referenceUrls: [],
    });
    const high = await engine.submitJob({
      goal: "High tier",
      projectId: "prj_repo",
      source: "ui",
      priority: 7,
      knowledgePaths: [],
      referenceUrls: [],
    });
    await waitFor(() => (engine.getQueueState().waitingRunIds.length === 2 ? true : null), 5000, "two waiters");
    expect(engine.getQueueState().waitingRunIds).toEqual([high.run.id, low.run.id]);

    // Drag the P3 ticket before the P7 one: priority aligns to 7 and it leads.
    const res = engine.reorderQueue(low.run.id, high.run.id, "before");
    expect(res.waitingRunIds).toEqual([low.run.id, high.run.id]);
    expect(store.get(low.run.id)?.intake?.priority).toBe(7);
    expect(store.get(low.run.id)?.intake?.queueOrder).toBe(1);
    expect(store.get(high.run.id)?.intake?.queueOrder).toBe(2);

    // Regression: the aligned priority did NOT clear the manual order — a fresh
    // engine recovering from the same store keeps the dragged order.
    engine.dispose();
    const engine2 = new AdeDebateEngine({
      paseo: ctx.paseo as never,
      store,
      settings: settingsWith() as never,
      notifications: notifications as never,
      projectPrefs: ctx.prefs,
      jobTemplates: ctx.templates,
      memoryStatus: ctx.memoryStatus,
      maxActiveRuns: 2,
    });
    engines.push(engine2);
    await engine2.start();
    await waitFor(() => (engine2.getQueueState().waitingRunIds.length === 2 ? true : null), 5000, "recovered waiters");
    expect(engine2.getQueueState().waitingRunIds).toEqual([low.run.id, high.run.id]);
    engine2.cancelRun(high.run.id);
    engine2.cancelRun(low.run.id);
  }, 15000);

  it("rejects reorder for missing, non-fresh, self, or terminal runs", async () => {
    const { engine, a, b, c } = await threeQueued();

    expect(() => engine.reorderQueue(a.id, a.id, "before")).toThrow();
    expect(() => engine.reorderQueue(a.id, "run_missing", "before")).toThrow(/not found/i);
    expect(() => engine.reorderQueue("run_missing", a.id, "before")).toThrow(/not found/i);

    const done = engine.cancelRun(a.id);
    expect(done?.status).toBe("canceled");
    expect(() => engine.reorderQueue(a.id, b.id, "before")).toThrow(/not an unstarted queued run/);
    expect(() => engine.reorderQueue(b.id, a.id, "before")).toThrow(/not an unstarted queued run/);
    engine.cancelRun(b.id);
    engine.cancelRun(c.id);
  });

  it("clears queueOrder on explicit setRunPriority, cancel, and when the run starts", async () => {
    const { engine, store, a, b, c } = await threeQueued();
    engine.reorderQueue(c.id, a.id, "before");
    // After the reorder every fresh run has a queueOrder.
    for (const r of [a, b, c]) {
      expect(store.get(r.id)?.intake?.queueOrder).toBeGreaterThan(0);
    }

    // Explicit priority change clears queueOrder on that run and resets manualOrder.
    engine.setRunPriority(b.id, 9);
    expect(store.get(b.id)?.intake?.queueOrder).toBeUndefined();
    expect(store.get(a.id)?.intake?.queueOrder).toBeGreaterThan(0);

    // Cancel clears queueOrder.
    engine.cancelRun(a.id);
    expect(store.get(a.id)?.intake?.queueOrder).toBeUndefined();
    engine.cancelRun(b.id);
    engine.cancelRun(c.id);
  });

  it("rejects stale approval gate kinds and mismatched cancel expectations", async () => {
    const { engine, store } = await setup();
    engine.setQueuePaused(true);
    const mk = (goal: string) =>
      engine.submitJob({
        goal,
        projectId: "prj_repo",
        source: "ui",
        priority: 5,
        knowledgePaths: [],
        referenceUrls: [],
      });
    const gated = await mk("Gate me");
    const plain = await mk("Plain queued");

    // expectedStatus guard on cancelRun: a queued run rejects a wrong expectation.
    expect(() => engine.cancelRun(plain.run.id, "completed")).toThrow(/status changed/i);
    const canceled = engine.cancelRun(plain.run.id, "queued");
    expect(canceled?.status).toBe("canceled");

    // Stale card: the gate is "plan", so a decision expecting "final" is rejected.
    store.mutate(gated.run.id, (r) => {
      r.status = "awaiting_plan_approval";
      r.pendingGate = { kind: "plan", requestedAt: new Date().toISOString(), summary: "Plan ready" };
    });
    expect(() =>
      engine.resolveApproval({ runId: gated.run.id, decision: "approve", expectedGateKind: "final" }),
    ).toThrow(/gate kind changed/i);
    // Matching kind passes the guard.
    expect(() =>
      engine.resolveApproval({ runId: gated.run.id, decision: "revise", note: "smaller", expectedGateKind: "plan" }),
    ).not.toThrow();
    engine.cancelRun(gated.run.id);
  }, 15000);

  it("keeps the dragged order after a restart via persisted queueOrder", async () => {
    const ctx = await threeQueued();
    const { engine, store, a, b, c } = ctx;
    engine.reorderQueue(c.id, a.id, "before");
    engine.reorderQueue(b.id, c.id, "after");
    expect(engine.getQueueState().waitingRunIds).toEqual([c.id, b.id, a.id]);

    // Simulate a daemon restart: dispose (runs stay queued) and recover on a
    // fresh engine over the same store.
    engine.dispose();
    const engine2 = new AdeDebateEngine({
      paseo: ctx.paseo as never,
      store,
      settings: settingsWith() as never,
      notifications: notifications as never,
      projectPrefs: ctx.prefs,
      jobTemplates: ctx.templates,
      memoryStatus: ctx.memoryStatus,
      maxActiveRuns: 2,
    });
    engines.push(engine2);
    await engine2.start();
    await waitFor(
      () => (engine2.getQueueState().waitingRunIds.length === 3 ? true : null),
      5000,
      "recovered waiters",
    );
    expect(engine2.getQueueState().waitingRunIds).toEqual([c.id, b.id, a.id]);
    for (const r of [a, b, c]) engine2.cancelRun(r.id);
  }, 15000);
});

// ---------------------------------------------------------------------------
// ade.loop.ping
// ---------------------------------------------------------------------------

describe("ade.loop.ping", () => {
  it("reports engine bootstrap and live queue/circuit-breaker state", async () => {
    // Pin the slot limit: the settings default (6 since v9) would replace the constructor's 2 on start().
    const { engine, store } = await setup({ settings: { pauseQueueAfterFailures: 4, maxActiveRuns: 2 } });

    const before = engine.loopPing();
    expect(before.engineStarted).toBe(false); // start() not finished yet
    expect(before).toMatchObject({
      paused: false,
      failureStreak: 0,
      activeCount: 0,
      limit: 2,
      waitingCount: 0,
    });

    engine.setQueuePaused(true, "maintenance");
    const { run } = await engine.submitJob({
      goal: "Queued ticket",
      projectId: "prj_repo",
      source: "ui",
      knowledgePaths: [],
      referenceUrls: [],
    });
    expect(store.get(run.id)?.status).toBe("queued");

    await engine.start();
    const ping = engine.loopPing();
    expect(ping.engineStarted).toBe(true);
    expect(ping.paused).toBe(true);
    expect(ping.waitingCount).toBe(1);
    expect(ping.activeCount).toBe(0);
    expect(ping.limit).toBe(2);
    expect(ping.pauseQueueAfterFailures).toBe(4);

    engine.cancelRun(run.id);
  });
});
