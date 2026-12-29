import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { AdeDebateEngine } from "../server/debate-engine";
import { formatContextBrief } from "../server/docs-reader";
import { registerAdeHooks } from "../server/hooks";
import {
  discoverAvailableProviders,
  pickModeForRole,
  resolveRoleLaunches,
  suggestRoleModels,
} from "../server/provider-selector";
import { AdeRunStore, toRunSummary } from "../server/store";
import {
  AdeRunSchema,
  cancelRunRpc,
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
import { fakeCommands, fakeJobReply } from "./support/fake-job";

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
  const values = adeSettingsSchema.parse({ ...overrides });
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
  entries?: {
    provider: string;
    label: string;
    enabled: boolean;
    status: string;
    models: { id: string; label: string }[];
  }[];
}) {
  const reply = fakeJobReply({});
  const modes = options?.modes ?? [
    { id: "plan", label: "Plan" },
    { id: "accept-edits", label: "Accept Edits" },
  ];
  return {
    providers: {
      async waitForReady() {
        return {
          entries: options?.entries ?? [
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
                async run(prompt: string) {
                  return { status: "idle" as const, final: null, error: null, lastMessage: await reply(title, prompt) };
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
    config: {
      proposerProvider: "auto",
      criticProvider: "auto",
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
    };

    const migrated = adeSettingsSchema.parse(adeSettings.migrate!(v2Stored, 2));
    expect(migrated.knowledgePaths).toEqual(["/kb/global"]);
    expect(migrated).toEqual({ ...adeSettingsSchema.parse({}), knowledgePaths: ["/kb/global"] });
    expect(adeSettingsSchema.parse(adeSettings.migrate!(null, 2))).toEqual(adeSettingsSchema.parse({}));
  });

  it("keeps the models of a stored run config and drops what older versions let people set", () => {
    const providers = { proposerProvider: "auto", criticProvider: "p/m", executorProvider: "auto", reviewerProvider: "auto" };
    expect(RunConfigSchema.parse({ ...providers, maxConcurrentTasks: 3, gatePolicy: "manual", docMaxFiles: 50 })).toEqual(providers);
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
      config: {
        proposerProvider: "auto",
        criticProvider: "auto",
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

  it("excludes primaryWorkspaceId from scanDocsRpc", () => {
    const parsedScan = scanDocsRpc.input.parse({
      targets: [],
      knowledgePaths: [],
      primaryWorkspaceId: "wks_ignored",
    });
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

    expect(pickModeForRole("proposer", modesWithUnattended)).toBe("plan");
    expect(pickModeForRole("critic", modesWithUnattended)).toBe("plan");
    expect(pickModeForRole("reviewer", modesWithoutPlan)).toBe("yolo");
    expect(pickModeForRole("proposer", modesLegacyExecutor)).toBeUndefined();

    expect(pickModeForRole("executor", modesWithUnattended)).toBe("yolo");
    expect(pickModeForRole("executor", modesLegacyExecutor)).toBe("accept-edits");


    const paseo = makeFakePaseo("/tmp/ws", { modes: modesWithUnattended });
    const launches = await resolveRoleLaunches(
      paseo as never,
      {
        proposer: "auto",
        critic: "auto",
        executor: "auto",
        reviewer: "auto",
      },
    );
    expect(launches.proposer.modeId).toBe("plan");
    expect(launches.executor.modeId).toBe("yolo");
  });
});

describe("provider-selector debate pair", () => {
  const O = "claude/opus-5";
  const G = "opencode/glm-5.4";
  const X = "codex/gpt-6";
  const PROVIDERS = ["claude", "opencode", "codex"];
  const roleEntries = [
    { provider: "claude", label: "Claude", enabled: true, status: "ready", models: [{ id: "opus-5", label: "Opus 5" }] },
    { provider: "opencode", label: "OpenCode", enabled: true, status: "ready", models: [{ id: "glm-5.4", label: "GLM 5.4" }] },
    { provider: "codex", label: "Codex", enabled: true, status: "ready", models: [{ id: "gpt-6", label: "GPT 6" }] },
  ];
  // Raw choices the spec allows: an id, or a provider name (its default model, or the first one).
  const manualIds: Record<string, string> = { [O]: O, [G]: G, [X]: X, claude: O, opencode: G, codex: X };
  const providerOf = (providerModel: string) => providerModel.split("/")[0]!;
  const usableManual = (requested: string, usable: readonly string[]) => {
    const id = manualIds[requested];
    return id && usable.includes(providerOf(id)) ? id : undefined;
  };

  async function resolveWith(
    requested: { proposer: string; critic: string },
    usable: readonly string[] = PROVIDERS,
  ) {
    const onFallback = vi.fn();
    const paseo = makeFakePaseo("/tmp/ws", { entries: roleEntries });
    const launches = await resolveRoleLaunches(
      paseo as never,
      { ...requested, executor: "auto", reviewer: "auto" },
      { onFallback, isExhausted: (providerModel) => !usable.includes(providerOf(providerModel)) },
    );
    return { launches, fallbacks: onFallback.mock.calls.map(([role, value]) => [role, value]) };
  }

  it.each([
    { name: "manual proposer, automatic critic", requested: { proposer: G, critic: "auto" }, usable: PROVIDERS, pair: [G, O], fallbacks: [] },
    { name: "automatic proposer, manual critic", requested: { proposer: "auto", critic: O }, usable: PROVIDERS, pair: [G, O], fallbacks: [] },
    { name: "both automatic", requested: { proposer: "auto", critic: "auto" }, usable: PROVIDERS, pair: [O, G], fallbacks: [] },
    { name: "both manual on the same model", requested: { proposer: O, critic: O }, usable: PROVIDERS, pair: [O, O], fallbacks: [] },
    { name: "unknown manual proposer counts as automatic", requested: { proposer: "ghost/x", critic: O }, usable: PROVIDERS, pair: [G, O], fallbacks: [["proposer", "ghost/x"]] },
    { name: "manual proposer on quota counts as automatic", requested: { proposer: O, critic: G }, usable: ["opencode", "codex"], pair: [X, G], fallbacks: [["proposer", O]] },
    { name: "only one provider left", requested: { proposer: O, critic: "auto" }, usable: ["claude"], pair: [O, O], fallbacks: [] },
  ])("resolves the pair: $name", async ({ requested, usable, pair, fallbacks: expectedFallbacks }) => {
    const { launches, fallbacks } = await resolveWith(requested, usable);
    expect([launches.proposer.providerModel, launches.critic.providerModel]).toEqual(pair);
    expect(fallbacks).toEqual(expectedFallbacks);
  });

  it("automatic critic avoids the provider of a manually chosen proposer", async () => {
    const { launches } = await resolveWith({ proposer: G, critic: "auto" });
    expect(launches.critic.providerModel).toBe(O);
  });

  it("holds for every choice of proposer and critic on every set of usable providers", async () => {
    const choices = ["auto", "", "ghost/x", O, G, X, "claude", "opencode", "codex"];
    const usableSets: string[][] = [];
    for (let mask = 1; mask < 1 << PROVIDERS.length; mask++) {
      usableSets.push(PROVIDERS.filter((_, i) => (mask >> i) & 1));
    }

    for (const usable of usableSets) {
      const available = (
        await discoverAvailableProviders(makeFakePaseo("/tmp/ws", { entries: roleEntries }) as never)
      ).filter((o) => usable.includes(o.provider));
      const suggested = suggestRoleModels(available);
      const suggestedFor = (role: string) => suggested.find((s) => s.role === role)?.providerId;

      for (const proposer of choices) {
        for (const critic of choices) {
          const { launches, fallbacks } = await resolveWith({ proposer, critic }, usable);
          const manualP = usableManual(proposer, usable);
          const manualC = usableManual(critic, usable);
          const providerP = providerOf(launches.proposer.providerModel);
          const providerC = providerOf(launches.critic.providerModel);

          if (manualP) expect(launches.proposer.providerModel).toBe(manualP);
          if (manualC) expect(launches.critic.providerModel).toBe(manualC);
          if (manualP && !manualC && usable.some((p) => p !== providerOf(manualP))) {
            expect(providerC).not.toBe(providerOf(manualP));
          }
          if (!manualP && manualC && usable.some((p) => p !== providerOf(manualC))) {
            expect(providerP).not.toBe(providerOf(manualC));
          }
          if (!manualP && !manualC) {
            expect(launches.proposer.providerModel).toBe(suggestedFor("proposer"));
            expect(launches.critic.providerModel).toBe(suggestedFor("critic"));
          }

          expect(launches.executor.providerModel).toBe(suggestedFor("executor"));
          expect(launches.reviewer.providerModel).toBe(suggestedFor("reviewer"));
          const expectedFallbacks = [
            ["proposer", proposer],
            ["critic", critic],
          ].filter(([, value]) => value !== "" && value !== "auto" && !usableManual(value, usable));
          expect(fallbacks).toEqual(expectedFallbacks);
        }
      }
    }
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
      async firePermission(agentId: string, agentCwd: string, request: Record<string, unknown>, metadata: Record<string, unknown> = {}) {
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
              metadata,
            },
            request,
          },
          fakeCtx,
        );
      },
    };
  }

  it("keeps the agent that reads finished jobs to reading", async () => {
    const harness = setupHooksHarness(makeBaseRun());
    const reader = { "ade.role": "improver" };
    await harness.firePermission("agt_reader", "/ade", { id: "r1", name: "Read", kind: "tool", detail: { type: "read", filePath: "/ade/a.ts" } }, reader);
    await harness.firePermission("agt_reader", "/ade", { id: "r2", name: "Bash", kind: "tool", detail: { type: "shell", command: "npm test", cwd: "/ade" } }, reader);
    await harness.firePermission("agt_reader", "/ade", { id: "r3", name: "ExitPlanMode", kind: "plan" }, reader);
    expect(harness.responses.map(({ requestId, response }) => [requestId, (response as { behavior: string }).behavior])).toEqual([["r1", "allow"], ["r2", "deny"], ["r3", "deny"]]);
  });

  it("denies destructive patterns from both request.input and request.detail (shell + worktree_setup)", async () => {
    const run = makeBaseRun();
    const harness = setupHooksHarness(run, { });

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

    // Caches in a worktree made for the job may go; the same folder in the person's checkout may not.
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "cache_in_worktree",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -rf node_modules && npm ci", cwd: "/tmp/worktrees/task-1" },
    });
    await harness.firePermission("agt_exec_1", "/tmp/repo-a", {
      id: "cache_in_checkout",
      name: "Bash",
      kind: "tool",
      detail: { type: "shell", command: "rm -rf node_modules", cwd: "/tmp/repo-a" },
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
      ["cache_in_worktree", "allow"],
      ["cache_in_checkout", "deny"],
    ]);
  });
});

describe("debate-engine validation, knowledgePaths, and updateRun", () => {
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
      job: fakeCommands(),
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
        }),
      ).rejects.toThrow(/goal/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget],
          knowledgePaths: [],
        }),
      ).rejects.toThrow(/execution-eligible/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget, fullTarget],
          primaryWorkspaceId: "wks_missing",
          knowledgePaths: [],
        }),
      ).rejects.toThrow(/primaryWorkspaceId/i);

      await expect(
        engine.startRun({
          goal: "Valid goal",
          targets: [docsOnlyTarget, fullTarget],
          primaryWorkspaceId: "wks_docs",
          knowledgePaths: [],
        }),
      ).rejects.toThrow(/full/i);

      // Whitespace specSeed must NOT initialize run.spec
      const runWithoutSpec = await engine.startRun({
        goal: "No spec run",
        targets: [docsOnlyTarget, fullTarget],
        knowledgePaths: [kbRun],
        sourceRunId: "run_origin_1",
        specSeed: { title: "Ignored", markdown: "   \n  " },
        configOverrides: {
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
        specSeed: { title: "API Spec", markdown: "# Endpoints\n- GET /health" },
        configOverrides: {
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

  it("enforces atomic terminal status check in updateRun, keeps config fields a change leaves out, and preserves execution outputs", async () => {
    const tmpDir = await makeTmpDir();
    const store = new AdeRunStore(path.join(tmpDir, "runs.json"));
    await store.init();

    const activeRun = makeBaseRun({ id: "run_active", status: "debating" });
    const gateRun = makeBaseRun({ id: "run_gate", status: "awaiting_final_approval" });
    const doneRun = makeBaseRun({
      id: "run_done",
      status: "completed",
      error: "prior-warning",
      config: {
        ...makeBaseRun().config,
        criticProvider: "claude/opus",
      },
    });
    store.upsert(activeRun);
    store.upsert(gateRun);
    store.upsert(doneRun);

    const engine = new AdeDebateEngine({
      job: fakeCommands(),
      paseo: makeFakePaseo(tmpDir) as never,
      store,
      settings: makeSettingsPlugin({ knowledgePaths: ["/global/kb"] }),
      notifications: { async send() { return { status: "sent" as const }; } } as never,
    });

    try {
      await expect(engine.updateRun({ runId: "run_active", goal: "Mutate" })).rejects.toThrow(/debating/i);
      await expect(engine.updateRun({ runId: "run_gate", goal: "Mutate" })).rejects.toThrow(/awaiting_final_approval/i);

      const updated = await engine.updateRun({
        runId: "run_done",
        title: "Edited Title",
        goal: "Edited Goal",
        knowledgePaths: ["/custom/kb"],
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
          executorProvider: "devin/swe-2",
        },
      });

      expect(updated.title).toBe("Edited Title");
      expect(updated.goal).toBe("Edited Goal");
      expect(updated.knowledgePaths).toEqual(["/custom/kb"]);
      expect(updated.inputsUpdatedAt).toBeTruthy();
      expect(updated.spec?.title).toBe("Updated Spec");
      expect(updated.config.executorProvider).toBe("devin/swe-2");
      expect(updated.config.criticProvider).toBe("claude/opus");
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

  it("wires updateRunRpc and scanDocsRpc in index.server.ts", async () => {
    const tmpDir = await makeTmpDir();
    const wsDir = path.join(tmpDir, "ws");
    await mkdir(wsDir, { recursive: true });
    for (let i = 1; i <= 6; i++) {
      await writeFile(path.join(wsDir, `doc${i}.md`), `# Doc ${i}\n${"x".repeat(400)}`, "utf8");
    }

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const fakeServer = {
      registerSettings() {
        return makeSettingsPlugin({ });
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
        }),
        { paseo: makeFakePaseo(wsDir) },
      )) as { docs: unknown[]; totalChars: number };
      expect(scanRes.docs).toHaveLength(6);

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

      await handlers.get(cancelRunRpc.name)!({ runId: created.run.id }, { paseo: makeFakePaseo(wsDir) });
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
