import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { AdeDebateEngine } from "../server/debate-engine";
import { normalizeTaskList, parseProposalOutput } from "../server/debate-parser";
import { formatContextBrief } from "../server/docs-reader";
import { registerAdeHooks } from "../server/hooks";
import { pickModeForRole, resolveRoleLaunches } from "../server/provider-selector";
import { AdeRunStore, toRunSummary } from "../server/store";
import {
  AdeRunSchema,
  createRunRpc,
  firstExecutionTarget,
  isExecutionTarget,
  RunConfigSchema,
  scanDocsRpc,
  updateRunRpc,
  type AdeRun,
  type WorkspaceTargetInput,
} from "../shared/contracts";
import { adeSettings, adeSettingsSchema, type AdeSettings } from "../shared/settings";

const tmpDirs: string[] = [];

async function makeTmpDir(prefix = "ade-foundation-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makeSettingsPlugin(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({ memoryEnabled: false, ...overrides });
  return {
    async read() {
      return {
        status: "ready" as const,
        revision: "1",
        values,
      };
    },
    subscribe() {
      return () => {};
    },
  };
}

function makeFakePaseo(wsDir: string, options?: {
  modes?: { id: string; label: string; isUnattended?: boolean }[];
  onRunTask?: (title: string) => Promise<string>;
}) {
  const modes = options?.modes ?? [
    { id: "plan", label: "Plan" },
    { id: "accept-edits", label: "Accept Edits" },
  ];
  return {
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
                {
                  provider: "antigravity",
                  id: "gemini-4-hydrogen",
                  label: "Gemini 4",
                  isDefault: true,
                },
              ],
              modes,
            },
          ],
        };
      },
      async snapshot() {
        return { entries: [] };
      },
      async listModels() {
        return { models: [] };
      },
    },
    workspaces: {
      ref(id: string) {
        return {
          id,
          directory: wsDir,
          agents: {
            async create(opts: { title?: string }) {
              const title = opts.title ?? "agent";
              return {
                id: `agt_${Math.random().toString(36).slice(2, 8)}`,
                async run() {
                  if (title.includes("Proposer")) {
                    return {
                      status: "idle" as const,
                      final: null,
                      error: null,
                      lastMessage: `<ade_proposal>{"summary":"Plan OK","tasks":[{"id":"t1","title":"Run step","description":"Work","targetCwd":${JSON.stringify(wsDir)},"useWorktree":false,"acceptanceCriteria":["Done"],"dependsOn":[]}]}</ade_proposal>`,
                    };
                  }
                  if (title.includes("Critic")) {
                    return {
                      status: "idle" as const,
                      final: null,
                      error: null,
                      lastMessage: `<ade_critic>{"verdict":"CONSENSUS","summary":"OK","concerns":[],"suggestions":[]}</ade_critic>`,
                    };
                  }
                  const text = options?.onRunTask
                    ? await options.onRunTask(title)
                    : "Executed cleanly.";
                  return {
                    status: "idle" as const,
                    final: null,
                    error: null,
                    lastMessage: text,
                  };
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
            },
          },
        };
      },
    },
  };
}

function makeBaseRun(overrides: Partial<AdeRun> = {}): AdeRun {
  return {
    id: "run_1",
    title: "Test Run",
    goal: "Initial goal",
    status: "completed",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    targets: [
      {
        workspaceId: "wks_full_1",
        cwd: "/tmp/repo-a",
        name: "main",
        projectName: "repo-a",
        isGit: true,
        targetRole: "full",
      },
    ],
    knowledgePaths: ["/tmp/kb-run"],
    referenceUrls: ["https://example.com/spec"],
    config: {
      maxDebateRounds: 3,
      maxReviewCycles: 2,
      requirePlanApproval: true,
      requireFinalApproval: true,
      approvalTimeoutMinutes: 5,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      autoCreateWorktree: true,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
    },
    debateWorkspaceId: "wks_full_1",
    spec: null,
    docs: [
      {
        id: "doc-1",
        sourceType: "workspace",
        label: "README.md",
        pathOrUrl: "/tmp/repo-a/README.md",
        sizeChars: 10,
        excerpt: "# Readme",
        truncated: false,
      },
    ],
    docsContextSummary: "## Docs",
    currentRound: 1,
    consensusReached: true,
    debateMessages: [
      {
        id: "msg-1",
        round: 1,
        role: "proposer",
        agentId: "agt_1",
        provider: "antigravity/gemini-4-hydrogen",
        title: "Round 1",
        status: "completed",
        summary: "Plan",
        fullText: "Plan",
        createdAt: "2026-12-18T00:00:00.000Z",
      },
    ],
    agreedPlanSummary: "Agreed",
    tasksPlan: [
      {
        id: "t1",
        title: "Task 1",
        description: "Do work",
        targetCwd: "/tmp/repo-a",
        targetWorkspaceId: "wks_full_1",
        useWorktree: false,
        acceptanceCriteria: ["Pass"],
        dependsOn: [],
      },
    ],
    executions: [
      {
        taskId: "t1",
        title: "Task 1",
        description: "Do work",
        targetCwd: "/tmp/repo-a",
        sourceWorkspaceId: "wks_full_1",
        executionCwd: "/tmp/repo-a",
        isWorktree: false,
        status: "completed",
        executorAgentId: "agt_exec_1",
        reviewCycles: 0,
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    ],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
    ...overrides,
  };
}

describe("settings v4 & contracts foundation", () => {
  it("bumps adeSettings to version 4 and migrates v2 values without invalidation", () => {
    expect(adeSettings.version).toBeGreaterThanOrEqual(4);
    expect(adeSettings.migrate).toBeTypeOf("function");

    const v2Stored = {
      knowledgePaths: ["/kb/global"],
      defaultMaxDebateRounds: 4,
      requirePlanApproval: false,
      memoryEnabled: true,
    };

    const migrated = adeSettingsSchema.parse(adeSettings.migrate!(v2Stored, 2));
    expect(migrated.knowledgePaths).toEqual(["/kb/global"]);
    expect(migrated.defaultMaxDebateRounds).toBe(4);
    expect(migrated.requirePlanApproval).toBe(false);
    expect(migrated.memoryEnabled).toBe(true);
    expect(migrated.defaultMaxConcurrentTasks).toBe(3);
    expect(migrated.agentPermissionMode).toBe("autonomous");
    expect(migrated.autoApprovePermissions).toBe(true);
    expect(migrated.specMode).toBe("embedded");

    const fromNull = adeSettingsSchema.parse(adeSettings.migrate!(null, 2));
    expect(fromNull.defaultMaxConcurrentTasks).toBe(3);
    expect(fromNull.agentPermissionMode).toBe("autonomous");
    expect(fromNull.autoApprovePermissions).toBe(true);
    expect(fromNull.specMode).toBe("embedded");
  });

  it("validates RunConfigSchema with all new override fields and rejects maxConcurrentTasks=0", () => {
    const valid = RunConfigSchema.parse({
      maxDebateRounds: 2,
      maxReviewCycles: 1,
      requirePlanApproval: true,
      requireFinalApproval: false,
      autoCreateWorktree: true,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
      docMaxFiles: 50,
      docMaxCharsPerFile: 20000,
      docTotalMaxChars: 120000,
      maxConcurrentTasks: 6,
      specMode: "off",
      agentPermissionMode: "guarded",
    });

    expect(valid.docMaxFiles).toBe(50);
    expect(valid.docMaxCharsPerFile).toBe(20000);
    expect(valid.docTotalMaxChars).toBe(120000);
    expect(valid.maxConcurrentTasks).toBe(6);
    expect(valid.specMode).toBe("off");
    expect(valid.agentPermissionMode).toBe("guarded");

    const zeroConcurrency = RunConfigSchema.safeParse({
      ...valid,
      maxConcurrentTasks: 0,
    });
    expect(zeroConcurrency.success).toBe(false);

    const overMaxConcurrency = RunConfigSchema.safeParse({
      ...valid,
      maxConcurrentTasks: 9,
    });
    expect(overMaxConcurrency.success).toBe(false);
  });

  it("parses legacy runs without new v3 fields and supports targetRole/isExecutionTarget helpers", () => {
    const legacyRun = {
      id: "legacy_1",
      title: "Legacy Run",
      goal: "Run something",
      status: "completed",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      targets: [
        {
          workspaceId: "wks_legacy",
          cwd: "/tmp/legacy",
          name: "main",
          projectName: "legacy",
          isGit: false,
        },
      ],
      knowledgePaths: [],
      referenceUrls: [],
      config: {
        maxDebateRounds: 3,
        maxReviewCycles: 2,
        requirePlanApproval: true,
        requireFinalApproval: true,
        autoCreateWorktree: true,
        proposerProvider: "auto",
        criticProvider: "auto",
        synthesizerProvider: "auto",
        executorProvider: "auto",
        reviewerProvider: "auto",
      },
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
      logs: [],
    };

    const parsed = AdeRunSchema.parse(legacyRun);
    expect(parsed.spec).toBeNull();
    expect(parsed.primaryWorkspaceId).toBeUndefined();
    expect(parsed.sourceRunId).toBeUndefined();
    expect(parsed.inputsUpdatedAt).toBeUndefined();

    const targets: WorkspaceTargetInput[] = [
      {
        workspaceId: "wks_docs",
        cwd: "/tmp/docs",
        name: "docs",
        projectName: "docs",
        isGit: false,
        targetRole: "docs_only",
      },
      {
        workspaceId: "wks_exec",
        cwd: "/tmp/exec",
        name: "app",
        projectName: "app",
        isGit: true,
        targetRole: "full",
      },
      {
        workspaceId: "wks_omitted",
        cwd: "/tmp/omitted",
        name: "lib",
        projectName: "lib",
        isGit: false,
      },
    ];

    expect(isExecutionTarget(targets[0]!)).toBe(false);
    expect(isExecutionTarget(targets[1]!)).toBe(true);
    expect(isExecutionTarget(targets[2]!)).toBe(true);
    expect(firstExecutionTarget(targets)?.workspaceId).toBe("wks_exec");

    const brief = formatContextBrief(targets, [], "wks_omitted");
    expect(brief).toContain("workspaceId: wks_docs, cwd: /tmp/docs, git: no, role: docs_only)");
    expect(brief).toContain("workspaceId: wks_exec, cwd: /tmp/exec, git: yes, role: full)");
    expect(brief).toContain("workspaceId: wks_omitted, cwd: /tmp/omitted, git: no, role: full, primary)");
  });

  it("excludes primaryWorkspaceId from scanDocsRpc and includes doc-limit overrides", () => {
    const parsedScan = scanDocsRpc.input.parse({
      targets: [],
      knowledgePaths: [],
      referenceUrls: [],
      docMaxFiles: 12,
      docMaxCharsPerFile: 4000,
      docTotalMaxChars: 25000,
      primaryWorkspaceId: "wks_ignored",
    });
    expect(parsedScan.docMaxFiles).toBe(12);
    expect(parsedScan.docMaxCharsPerFile).toBe(4000);
    expect(parsedScan.docTotalMaxChars).toBe(25000);
    expect("primaryWorkspaceId" in parsedScan).toBe(false);
  });

  it("includes sourceRunId, spec, and inputsUpdatedAt in AdeRunStore summaries", () => {
    const run = makeBaseRun({
      sourceRunId: "run_parent",
      inputsUpdatedAt: "2026-12-18T01:00:00.000Z",
      spec: {
        id: "spec_1",
        title: "Spec v1",
        markdown: "# Spec",
        status: "ready",
        version: 2,
        updatedAt: "2026-12-18T01:00:00.000Z",
        source: "revised",
      },
    });
    const summary = toRunSummary(run);
    expect(summary.sourceRunId).toBe("run_parent");
    expect(summary.inputsUpdatedAt).toBe("2026-12-18T01:00:00.000Z");
    expect(summary.spec?.id).toBe("spec_1");
    expect(summary.spec?.version).toBe(2);
  });
});

describe("provider-selector permission modes", () => {
  it("prefers plan for read-only roles, isUnattended for executor, and omits modeId for provider_default", async () => {
    const modesWithUnattended = [
      { id: "plan", label: "Plan" },
      { id: "ask", label: "Ask" },
      { id: "yolo", label: "Unattended", isUnattended: true },
      { id: "accept-edits", label: "Accept Edits" },
    ];
    const modesWithoutPlan = [
      { id: "ask", label: "Ask" },
      { id: "yolo", label: "Unattended", isUnattended: true },
    ];
    const modesLegacyExecutor = [
      { id: "ask", label: "Ask" },
      { id: "accept-edits", label: "Accept Edits" },
    ];

    expect(pickModeForRole("proposer", modesWithUnattended, "autonomous")).toBe("plan");
    expect(pickModeForRole("critic", modesWithUnattended, "guarded")).toBe("plan");
    expect(pickModeForRole("reviewer", modesWithoutPlan, "autonomous")).toBe("yolo");
    expect(pickModeForRole("synthesizer", modesLegacyExecutor, "autonomous")).toBeUndefined();
    // The spec-gate formalizer is read-only like the debate roles.
    expect(pickModeForRole("formalizer", modesWithUnattended, "autonomous")).toBe("plan");
    expect(pickModeForRole("formalizer", modesWithUnattended, "provider_default")).toBeUndefined();

    expect(pickModeForRole("executor", modesWithUnattended, "autonomous")).toBe("yolo");
    expect(pickModeForRole("executor", modesWithUnattended, "guarded")).toBe("yolo");
    expect(pickModeForRole("executor", modesLegacyExecutor, "autonomous")).toBe("accept-edits");

    expect(pickModeForRole("proposer", modesWithUnattended, "provider_default")).toBeUndefined();
    expect(pickModeForRole("executor", modesWithUnattended, "provider_default")).toBeUndefined();

    const paseo = makeFakePaseo("/tmp/ws", { modes: modesWithUnattended });
    const launches = await resolveRoleLaunches(
      paseo as never,
      {
        proposer: "auto",
        critic: "auto",
        synthesizer: "auto",
        executor: "auto",
        reviewer: "auto",
      },
      { permissionMode: "provider_default" },
    );
    expect(launches.proposer.modeId).toBeUndefined();
    expect(launches.executor.modeId).toBeUndefined();
  });
});

describe("debate-parser docs_only filtering", () => {
  it("filters docs_only targets in normalizeTaskList and falls back to first execution target", () => {
    const targets: WorkspaceTargetInput[] = [
      {
        workspaceId: "wks_docs",
        cwd: "/tmp/docs-only",
        name: "docs",
        projectName: "docs-proj",
        isGit: false,
        targetRole: "docs_only",
      },
      {
        workspaceId: "wks_app",
        cwd: "/tmp/app",
        name: "main",
        projectName: "app-proj",
        isGit: true,
        targetRole: "full",
      },
    ];

    const parsed = parseProposalOutput(
      `<ade_proposal>{"summary":"Plan","tasks":[{"id":"t1","title":"Illegal docs write","description":"Edit docs_only","targetCwd":"/tmp/docs-only","targetWorkspaceId":"wks_docs","acceptanceCriteria":["OK"],"dependsOn":[]}]}</ade_proposal>`,
      targets,
      true,
      "runslug",
    );

    expect(parsed.tasks[0]?.targetWorkspaceId).toBe("wks_app");
    expect(parsed.tasks[0]?.targetCwd).toBe("/tmp/app");
    expect(parsed.tasks[0]?.useWorktree).toBe(true);

    const emptyTasks = normalizeTaskList([], targets, true, "runslug");
    expect(emptyTasks[0]?.targetWorkspaceId).toBe("wks_app");
  });
});

describe("hooks destructive guard & scoped permission auto-approve", () => {
  function setupHooksHarness(run: AdeRun, settingsOverrides: Partial<AdeSettings> = {}) {
    const store = new AdeRunStore(path.join(os.tmpdir(), `nonexistent-${Math.random()}.json`));
    store.upsert(run);
    const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    const responses: { requestId: string; response: unknown }[] = [];

    const fakeServer = {
      addHook(name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    };
    const fakeCtx = {
      paseo: {
        agents: {
          ref() {
            return {
              async respondToPermission(payload: { requestId: string; response: unknown }) {
                responses.push(payload);
              },
            };
          },
        },
      },
    };

    registerAdeHooks(fakeServer as never, {
      store,
      settings: makeSettingsPlugin(settingsOverrides),
    });

    const permissionHook = hooks.get("agent.permission.before")!;
    return {
      responses,
      async firePermission(agentId: string, agentCwd: string, request: Record<string, unknown>) {
        await permissionHook(
          {
            agent: {
              id: agentId,
              workspaceId: "wks_full_1",
              parentAgentId: null,
              provider: "claude",
              cwd: agentCwd,
              title: "Executor",
              background: false,
              metadata: {},
            },
            request,
          },
          fakeCtx,
        );
      },
    };
  }

  it("denies destructive patterns from both request.input and request.detail (shell + worktree_setup)", async () => {
    const run = makeBaseRun();
    const harness = setupHooksHarness(run, { agentPermissionMode: "provider_default" });

    const destructiveCases = [
      { id: "p1", name: "Bash", kind: "tool", input: { command: "git reset --hard HEAD~1" } },
      { id: "p2", name: "Bash", kind: "tool", input: { cmd: "git clean -fd" } },
      { id: "p3", name: "Bash", kind: "tool", input: { script: "git clean -fdx" } },
      { id: "p4", name: "Bash", kind: "tool", input: { command: "rm -fr /" } },
      { id: "p5", name: "Bash", kind: "tool", input: { command: "rm -r -f ~" } },
      { id: "p5b", name: "Bash", kind: "tool", input: { command: "rm -rf ./" } },
      { id: "p5c", name: "Bash", kind: "tool", input: { command: "rm -rf *" } },
      { id: "p5d", name: "Bash", kind: "tool", input: { command: "rm -rf /tmp/repo-a/build" } },
      { id: "p5e", name: "Bash", kind: "tool", input: { command: "rm --recursive --force ./dist" } },
      { id: "p6", name: "Bash", kind: "tool", input: { command: "mkfs.ext4 /dev/sda1" } },
      { id: "p7", name: "Bash", kind: "tool", input: { command: "dd if=/dev/zero of=/dev/disk1" } },
      {
        id: "p8",
        name: "Bash",
        kind: "tool",
        detail: { type: "shell", command: "git reset --hard", cwd: "/tmp/repo-a" },
      },
      {
        id: "p9",
        name: "Setup",
        kind: "tool",
        detail: {
          type: "worktree_setup",
          worktreePath: "/tmp/wt",
          branchName: "ade/b",
          log: "",
          commands: [
            { index: 0, command: "git clean -fdx", cwd: "/tmp/wt", log: "", status: "running", exitCode: null },
          ],
        },
      },
    ];

    for (const req of destructiveCases) {
      await harness.firePermission("agt_exec_1", "/tmp/repo-a", req);
    }

    expect(harness.responses).toHaveLength(destructiveCases.length);
    for (const r of harness.responses) {
      expect((r.response as { behavior: string }).behavior).toBe("deny");
    }
  });

  it("auto-approves only kind='tool' in-scope requests and leaves non-tool or out-of-root writes for user", async () => {
    const run = makeBaseRun({
      targets: [
        {
          workspaceId: "wks_full_1",
          cwd: "/tmp/repo-a",
          name: "main",
          projectName: "repo-a",
          isGit: true,
          targetRole: "full",
        },
        {
          workspaceId: "wks_docs_only",
          cwd: "/tmp/docs-only-repo",
          name: "docs",
          projectName: "docs-repo",
          isGit: false,
          targetRole: "docs_only",
        },
      ],
      executions: [
        {
          taskId: "t1",
          title: "Task 1",
          description: "Work",
          targetCwd: "/tmp/repo-a",
          sourceWorkspaceId: "wks_full_1",
          executionCwd: "/tmp/worktrees/task-1",
          isWorktree: true,
          status: "executing",
          executorAgentId: "agt_exec_1",
          reviewCycles: 0,
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      ],
    });

    const harness = setupHooksHarness(run, {
      agentPermissionMode: "autonomous",
      autoApprovePermissions: true,
    });

    // Should NOT auto-approve non-tool kinds
    for (const kind of ["mode", "other"] as const) {
      await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
        id: `non_tool_${kind}`,
        name: "SwitchMode",
        kind,
        input: { path: "/tmp/repo-a/plan.md" },
      });
    }
    // Plan exits and questions would stall an unattended run: declined (never allowed) so it continues.
    for (const [kind, name] of [["plan", "ExitPlanMode"], ["question", "AskUserQuestion"], ["other", "ExitPlanMode"]] as const) {
      await harness.firePermission("agt_exec_1", "/tmp/repo-a", { id: `unattended_${kind}_${name}`, name, kind, input: {} });
    }
    expect(harness.responses).toHaveLength(3);
    expect(harness.responses.every((r) => (r as { response: { behavior: string } }).response.behavior === "deny")).toBe(true);
    harness.responses.length = 0;

    // Should NOT auto-approve out-of-root writes or writes to docs_only target
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "out_etc",
      name: "Write",
      kind: "tool",
      input: { filePath: "/etc/hosts" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "out_rel",
      name: "Edit",
      kind: "tool",
      input: { path: "../outside/secret.ts" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "out_docs_only",
      name: "Write",
      kind: "tool",
      input: { target_file: "/tmp/docs-only-repo/readme.md" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "out_notebook",
      name: "NotebookEdit",
      kind: "tool",
      input: { notebook_path: "/tmp/other-project/nb.ipynb" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "out_shell_cwd",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "npm test", cwd: "/tmp/docs-only-repo" },
    });
    expect(harness.responses).toHaveLength(0);

    // SHOULD auto-approve in-scope writes (target cwd and task executionCwd) and safe shell
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_repo",
      name: "Edit",
      kind: "tool",
      input: { filePath: "/tmp/repo-a/src/index.ts" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_worktree",
      name: "NotebookEdit",
      kind: "tool",
      input: { notebook_path: "/tmp/worktrees/task-1/demo.ipynb" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_shell",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "npm test", cwd: "/tmp/worktrees/task-1" },
    });

    // Safe non-recursive/non-forced rm (e.g. rm -f file or rm -r my-folder) is allowed in-scope
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_rm_safe_f",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -f /tmp/repo-a/temp.log", cwd: "/tmp/repo-a" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_rm_safe_r",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -r my-folder", cwd: "/tmp/repo-a" },
    });
    // Recursive+force rm in autonomous mode with in-scope cwd must still be denied, never auto-approved
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_rm_rf_dot",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -rf ./", cwd: "/tmp/repo-a" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_rm_rf_star",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -rf *", cwd: "/tmp/repo-a" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "in_rm_rf_target",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -rf /tmp/repo-a/sub", cwd: "/tmp/repo-a" },
    });

    expect(harness.responses.map((r) => [r.requestId, (r.response as { behavior: string }).behavior])).toEqual([
      ["in_repo", "allow"],
      ["in_worktree", "allow"],
      ["in_shell", "allow"],
      ["in_rm_safe_f", "allow"],
      ["in_rm_safe_r", "allow"],
      ["in_rm_rf_dot", "deny"],
      ["in_rm_rf_star", "deny"],
      ["in_rm_rf_target", "deny"],
    ]);

    // provider_default and autoApprovePermissions=false never auto-allow
    const providerDefaultHarness = setupHooksHarness(
      makeBaseRun({
        config: { ...makeBaseRun().config, agentPermissionMode: "provider_default" },
      }),
    );
    await providerDefaultHarness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "pd_1",
      name: "Edit",
      kind: "tool",
      input: { filePath: "/tmp/repo-a/a.ts" },
    });
    expect(providerDefaultHarness.responses).toHaveLength(0);

    const disabledAutoHarness = setupHooksHarness(makeBaseRun(), {
      autoApprovePermissions: false,
    });
    await disabledAutoHarness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "da_1",
      name: "Edit",
      kind: "tool",
      input: { filePath: "/tmp/repo-a/a.ts" },
    });
    expect(disabledAutoHarness.responses).toHaveLength(0);
  });
});

describe("debate-engine validation, worker pool, knowledgePaths, and updateRun", () => {
  it("validates goal, execution-eligible targets, primaryWorkspaceId, specSeed, sourceRunId, and knowledgePaths union", async () => {
    const tmpDir = await makeTmpDir();
    const wsA = path.join(tmpDir, "ws-a");
    const wsB = path.join(tmpDir, "ws-b");
    const kbGlobal = path.join(tmpDir, "kb-global");
    const kbRun = path.join(tmpDir, "kb-run");
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await mkdir(kbGlobal, { recursive: true });
    await mkdir(kbRun, { recursive: true });
    await writeFile(path.join(kbGlobal, "global.md"), "Global KB doc", "utf8");
    await writeFile(path.join(kbRun, "run.md"), "Run KB doc", "utf8");

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();
    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(wsB) as never,
      store,
      settings: makeSettingsPlugin({ knowledgePaths: [kbGlobal] }),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    const docsOnlyTarget: WorkspaceTargetInput = {
      workspaceId: "wks_docs",
      cwd: wsA,
      name: "docs",
      projectName: "docs",
      isGit: false,
      targetRole: "docs_only",
    };
    const fullTarget: WorkspaceTargetInput = {
      workspaceId: "wks_full",
      cwd: wsB,
      name: "app",
      projectName: "app",
      isGit: false,
      targetRole: "full",
    };

    try {
      await expect(
        engine.startRun({
          goal: "   ",
          targets: [fullTarget],
          knowledgePaths: [],
          referenceUrls: [],
        }),
      ).rejects.toThrow(/goal/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget],
          knowledgePaths: [],
          referenceUrls: [],
        }),
      ).rejects.toThrow(/execution-eligible/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget, fullTarget],
          primaryWorkspaceId: "wks_missing",
          knowledgePaths: [],
          referenceUrls: [],
        }),
      ).rejects.toThrow(/primaryWorkspaceId/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget, fullTarget],
          primaryWorkspaceId: "wks_docs",
          knowledgePaths: [],
          referenceUrls: [],
        }),
      ).rejects.toThrow(/full/i);

      // Whitespace specSeed must NOT initialize run.spec
      const runWithoutSpec = await engine.startRun({
        goal: "No spec run",
        targets: [docsOnlyTarget, fullTarget],
        knowledgePaths: [kbRun],
        referenceUrls: [],
        sourceRunId: "run_origin_1",
        specSeed: { title: "Ignored", markdown: "   \n  " },
        configOverrides: {
          requirePlanApproval: false,
          requireFinalApproval: false,
          maxReviewCycles: 0,
        },
      });
      expect(runWithoutSpec.debateWorkspaceId).toBe("wks_full");
      expect(runWithoutSpec.knowledgePaths).toEqual([kbRun]); // per-run explicit list only
      expect(runWithoutSpec.sourceRunId).toBe("run_origin_1");
      expect(runWithoutSpec.spec).toBeNull();

      // Non-empty specSeed initializes run.spec, and effective scan includes union of global + per-run knowledge
      const runWithSpec = await engine.startRun({
        goal: "Seeded spec run",
        targets: [docsOnlyTarget, fullTarget],
        primaryWorkspaceId: "wks_full",
        knowledgePaths: [kbRun],
        referenceUrls: [],
        specSeed: { title: "API Spec", markdown: "# Endpoints\n- GET /health" },
        configOverrides: {
          requirePlanApproval: false,
          requireFinalApproval: false,
          maxReviewCycles: 0,
        },
      });
      expect(runWithSpec.spec?.title).toBe("API Spec");
      expect(runWithSpec.spec?.markdown).toContain("GET /health");
      expect(runWithSpec.primaryWorkspaceId).toBe("wks_full");
      expect(runWithSpec.debateWorkspaceId).toBe("wks_full");

      const finished = await new Promise<AdeRun>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("Timed out")), 3000);
        const unsub = store.subscribe((ev) => {
          if (ev.type === "run_updated" && ev.run.id === runWithSpec.id && ev.run.status === "completed") {
            clearTimeout(t);
            unsub();
            resolve(ev.run);
          }
        });
      });

      expect(finished.docs.some((d) => d.pathOrUrl.endsWith("global.md"))).toBe(true);
      expect(finished.docs.some((d) => d.pathOrUrl.endsWith("run.md"))).toBe(true);
      expect(finished.docsContextSummary).toContain("## Specification (API Spec)");
    } finally {
      engine.dispose();
      await new Promise((r) => setTimeout(r, 20));
      await store.flush();
    }
  });

  it("uses bounded worker pool in runWorkspaceExecutions without wave stalls", async () => {
    const tmpDir = await makeTmpDir();
    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    let inFlight = 0;
    let maxObservedInFlight = 0;
    const startedOrder: string[] = [];

    const run = makeBaseRun({
      id: "run_pool",
      status: "executing",
      targets: [
        {
          workspaceId: "wks_1",
          cwd: tmpDir,
          name: "main",
          projectName: "pool",
          isGit: false,
          targetRole: "full",
        },
      ],
      config: {
        ...makeBaseRun().config,
        maxReviewCycles: 0,
        maxConcurrentTasks: 2,
      },
      tasksPlan: [
        {
          id: "t1",
          title: "Fast 1",
          description: "fast",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
        {
          id: "t2",
          title: "Slow 2",
          description: "slow",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
        {
          id: "t3",
          title: "After Fast 1",
          description: "after t1",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: ["t1"],
        },
        {
          id: "t4",
          title: "Independent 4",
          description: "indep",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
      ],
      executions: [],
    });
    store.upsert(run);

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(tmpDir, {
        onRunTask: async (title) => {
          inFlight += 1;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
          startedOrder.push(title);
          const delayMs = title.includes("Slow 2") ? 80 : 15;
          await new Promise((r) => setTimeout(r, delayMs));
          inFlight -= 1;
          return `Done ${title}`;
        },
      }) as never,
      store,
      settings: makeSettingsPlugin({ defaultMaxConcurrentTasks: 2 }),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      await (engine as unknown as {
        runWorkspaceExecutions: (...args: unknown[]) => Promise<void>;
      }).runWorkspaceExecutions(
        "run_pool",
        {
          proposer: { providerModel: "antigravity/gemini-4-hydrogen" },
          critic: { providerModel: "antigravity/gemini-4-hydrogen" },
          synthesizer: { providerModel: "antigravity/gemini-4-hydrogen" },
          executor: { providerModel: "antigravity/gemini-4-hydrogen" },
          reviewer: { providerModel: "antigravity/gemini-4-hydrogen" },
        },
        { enabled: false, hindsightEnabled: false, hindsightUrl: "", graphifyEnabled: false, graphifyUrl: "", scope: "all_roles" },
        undefined,
        new AbortController().signal,
      );

      expect(maxObservedInFlight).toBe(2);
      const after = store.get("run_pool")!;
      expect(after.executions).toHaveLength(4);
      expect(after.executions.every((e) => e.status === "completed")).toBe(true);
      expect(startedOrder.length).toBe(4);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("treats absent/falsy concurrency limit as unbounded and handles empty tasks without stalling", async () => {
    const tmpDir = await makeTmpDir();
    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    let inFlight = 0;
    let maxObservedInFlight = 0;

    const run = makeBaseRun({
      id: "run_unbounded",
      status: "executing",
      targets: [
        {
          workspaceId: "wks_1",
          cwd: tmpDir,
          name: "main",
          projectName: "pool",
          isGit: false,
          targetRole: "full",
        },
      ],
      config: {
        ...makeBaseRun().config,
        maxReviewCycles: 0,
      },
      tasksPlan: [
        {
          id: "t1",
          title: "U1",
          description: "u1",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
        {
          id: "t2",
          title: "U2",
          description: "u2",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
        {
          id: "t3",
          title: "U3",
          description: "u3",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
        {
          id: "t4",
          title: "U4",
          description: "u4",
          targetCwd: tmpDir,
          targetWorkspaceId: "wks_1",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
      ],
      executions: [],
    });
    store.upsert(run);

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(tmpDir, {
        onRunTask: async () => {
          inFlight += 1;
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return "Done";
        },
      }) as never,
      store,
      settings: {
        async read() {
          return {
            status: "error" as const,
            revision: "0",
            error: "unavailable",
          } as never;
        },
        subscribe() {
          return () => {};
        },
      } as never,
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      await (engine as unknown as {
        runWorkspaceExecutions: (...args: unknown[]) => Promise<void>;
      }).runWorkspaceExecutions(
        "run_unbounded",
        {
          proposer: { providerModel: "antigravity/gemini-4-hydrogen" },
          critic: { providerModel: "antigravity/gemini-4-hydrogen" },
          synthesizer: { providerModel: "antigravity/gemini-4-hydrogen" },
          executor: { providerModel: "antigravity/gemini-4-hydrogen" },
          reviewer: { providerModel: "antigravity/gemini-4-hydrogen" },
        },
        { enabled: false, hindsightEnabled: false, hindsightUrl: "", graphifyEnabled: false, graphifyUrl: "", scope: "all_roles" },
        undefined,
        new AbortController().signal,
      );

      expect(maxObservedInFlight).toBe(4);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("never executes in a docs_only target even if a tasksPlan entry references it", async () => {
    const tmpDir = await makeTmpDir();
    const docsDir = path.join(tmpDir, "docs-only");
    const execDir = path.join(tmpDir, "exec-full");
    await mkdir(docsDir, { recursive: true });
    await mkdir(execDir, { recursive: true });

    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    const usedWorkspaceIds: string[] = [];
    const basePaseo = makeFakePaseo(execDir);
    const wrappedPaseo = {
      ...basePaseo,
      workspaces: {
        ref(id: string) {
          usedWorkspaceIds.push(id);
          return basePaseo.workspaces.ref(id);
        },
      },
    };

    const run = makeBaseRun({
      id: "run_docs_only_exec_guard",
      status: "executing",
      targets: [
        {
          workspaceId: "wks_docs_only",
          cwd: docsDir,
          name: "docs",
          projectName: "docs",
          isGit: false,
          targetRole: "docs_only",
        },
        {
          workspaceId: "wks_exec_full",
          cwd: execDir,
          name: "app",
          projectName: "app",
          isGit: false,
          targetRole: "full",
        },
      ],
      config: {
        ...makeBaseRun().config,
        maxReviewCycles: 0,
      },
      tasksPlan: [
        {
          id: "t1",
          title: "Accidental docs_only task",
          description: "Must fall back to execution-eligible target",
          targetCwd: docsDir,
          targetWorkspaceId: "wks_docs_only",
          useWorktree: false,
          acceptanceCriteria: ["OK"],
          dependsOn: [],
        },
      ],
      executions: [],
    });
    store.upsert(run);

    const engine = new AdeDebateEngine({
      paseo: wrappedPaseo as never,
      store,
      settings: makeSettingsPlugin(),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      await (engine as unknown as {
        runWorkspaceExecutions: (...args: unknown[]) => Promise<void>;
      }).runWorkspaceExecutions(
        "run_docs_only_exec_guard",
        {
          proposer: { providerModel: "antigravity/gemini-4-hydrogen" },
          critic: { providerModel: "antigravity/gemini-4-hydrogen" },
          synthesizer: { providerModel: "antigravity/gemini-4-hydrogen" },
          executor: { providerModel: "antigravity/gemini-4-hydrogen" },
          reviewer: { providerModel: "antigravity/gemini-4-hydrogen" },
        },
        { enabled: false, hindsightEnabled: false, hindsightUrl: "", graphifyEnabled: false, graphifyUrl: "", scope: "all_roles" },
        undefined,
        new AbortController().signal,
      );

      expect(usedWorkspaceIds).toEqual(["wks_exec_full"]);
      const after = store.get("run_docs_only_exec_guard")!;
      expect(after.executions[0]?.status).toBe("completed");
      expect(after.executions[0]?.sourceWorkspaceId).toBe("wks_exec_full");
      expect(after.executions[0]?.targetCwd).toBe(execDir);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("enforces atomic terminal status check in updateRun, deep-merges config.memory, and preserves execution outputs", async () => {
    const tmpDir = await makeTmpDir();
    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    const activeRun = makeBaseRun({ id: "run_active", status: "debating" });
    const gateRun = makeBaseRun({ id: "run_gate", status: "awaiting_plan_approval" });
    const doneRun = makeBaseRun({
      id: "run_done",
      status: "completed",
      error: "prior-warning",
      config: {
        ...makeBaseRun().config,
        memory: {
          enabled: true,
          hindsightEnabled: true,
          scope: "all_roles",
        },
      },
    });
    store.upsert(activeRun);
    store.upsert(gateRun);
    store.upsert(doneRun);

    const engine = new AdeDebateEngine({
      paseo: makeFakePaseo(tmpDir) as never,
      store,
      settings: makeSettingsPlugin({ knowledgePaths: ["/global/kb"] }),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      await expect(engine.updateRun({ runId: "run_active", goal: "Mutate" })).rejects.toThrow(/debating/i);
      await expect(engine.updateRun({ runId: "run_gate", goal: "Mutate" })).rejects.toThrow(/awaiting_plan_approval/i);

      const updated = await engine.updateRun({
        runId: "run_done",
        title: "Edited Title",
        goal: "Edited Goal",
        knowledgePaths: ["/custom/kb"],
        referenceUrls: ["https://example.com/updated"],
        spec: {
          id: "spec_u",
          title: "Updated Spec",
          markdown: "# New Spec",
          status: "ready",
          version: 1,
          updatedAt: "2026-12-18T02:00:00.000Z",
          source: "user",
        },
        configOverrides: {
          maxConcurrentTasks: 5,
          specMode: "off",
          agentPermissionMode: "guarded",
          memory: {
            scope: "execution_only",
          },
        },
      });

      expect(updated.title).toBe("Edited Title");
      expect(updated.goal).toBe("Edited Goal");
      expect(updated.knowledgePaths).toEqual(["/custom/kb"]);
      expect(updated.inputsUpdatedAt).toBeTruthy();
      expect(updated.spec?.title).toBe("Updated Spec");
      expect(updated.config.maxConcurrentTasks).toBe(5);
      expect(updated.config.specMode).toBe("off");
      expect(updated.config.agentPermissionMode).toBe("guarded");
      // Deep merge preserved existing memory fields
      expect(updated.config.memory).toEqual({
        enabled: true,
        hindsightEnabled: true,
        scope: "execution_only",
      });
      // Never mutated historical outputs
      expect(updated.docs).toEqual(doneRun.docs);
      expect(updated.debateMessages).toEqual(doneRun.debateMessages);
      expect(updated.tasksPlan).toEqual(doneRun.tasksPlan);
      expect(updated.executions).toEqual(doneRun.executions);
      expect(updated.error).toBe("prior-warning");
      expect(updated.logs.length).toBeGreaterThan(doneRun.logs.length);
    } finally {
      engine.dispose();
      await store.flush();
    }
  });

  it("wires updateRunRpc and scanDocsRpc doc-limit overrides in index.server.ts", async () => {
    const tmpDir = await makeTmpDir();
    const wsDir = path.join(tmpDir, "ws");
    await mkdir(wsDir, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      await writeFile(path.join(wsDir, `doc${i}.md`), `# Doc ${i}\n${"x".repeat(400)}`, "utf8");
    }

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer = {
      registerSettings() {
        return makeSettingsPlugin({ docMaxFiles: 25, docMaxCharsPerFile: 12000, docTotalMaxChars: 60000 });
      },
      addHook() {
        return () => {};
      },
      handle(rpc: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) {
        handlers.set(rpc.name, handler);
      },
      notifications: { async send() { return { status: "sent" as const }; } },
    };

    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tmpDir;
    const stop = contribute(fakeServer as never);

    try {
      const scanHandler = handlers.get(scanDocsRpc.name)!;
      expect(scanHandler).toBeDefined();
      const scanRes = (await scanHandler(
        scanDocsRpc.input.parse({
          targets: [
            {
              workspaceId: "wks_1",
              cwd: wsDir,
              name: "main",
              projectName: "proj",
              isGit: false,
            },
          ],
          knowledgePaths: [],
          referenceUrls: [],
          docMaxFiles: 5,
          docMaxCharsPerFile: 1000,
          docTotalMaxChars: 5000,
        }),
        { paseo: makeFakePaseo(wsDir) },
      )) as { docs: unknown[]; totalChars: number };
      expect(scanRes.docs).toHaveLength(5);

      const createHandler = handlers.get(createRunRpc.name)!;
      const updateHandler = handlers.get(updateRunRpc.name)!;
      expect(updateHandler).toBeDefined();

      const created = (await createHandler(
        createRunRpc.input.parse({
          goal: "Check RPC wiring",
          targets: [
            {
              workspaceId: "wks_1",
              cwd: wsDir,
              name: "main",
              projectName: "proj",
              isGit: false,
            },
          ],
          configOverrides: {
            requirePlanApproval: false,
            requireFinalApproval: false,
            maxReviewCycles: 0,
          },
        }),
        { paseo: makeFakePaseo(wsDir) },
      )) as { run: AdeRun };

      // Active run should reject updateRunRpc
      await expect(
        updateHandler(
          updateRunRpc.input.parse({
            runId: created.run.id,
            goal: "Updated while active",
          }),
          { paseo: makeFakePaseo(wsDir) },
        ),
      ).rejects.toThrow();

      // Wait a moment for the fake run to finish
      await new Promise((r) => setTimeout(r, 100));
      const updated = (await updateHandler(
        updateRunRpc.input.parse({
          runId: created.run.id,
          goal: "Updated after completion",
        }),
        { paseo: makeFakePaseo(wsDir) },
      )) as { run: AdeRun };
      expect(updated.run.goal).toBe("Updated after completion");
      expect(updated.run.inputsUpdatedAt).toBeTruthy();
    } finally {
      await stop();
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
    }
  });
});
