import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDigest,
  commitMessage,
  deliverRun,
  deliveryCwds,
  type ExecFn,
  findFileConflicts,
  formatConflicts,
  pathsFromStatusLines,
} from "../server/continuous-extras";
import { AdeDebateEngine } from "../server/debate-engine";
import { fetchGithubIssues, fetchLinearIssues, hintsFromLabels, parseTeamProjects } from "../server/external-intake";
import { inboxJobFromText } from "../server/inbox";
import { BUILT_IN_TEMPLATES, JobTemplateStore, mergeTemplateConfig } from "../server/job-templates";
import { AdeRunStore } from "../server/store";
import type { AdeRun } from "../shared/contracts";
import { adeSettingsSchema, type AdeSettings } from "../shared/settings";

const execFileP = promisify(execFile);
const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), "ade-extras-"));
  tmpDirs.push(d);
  return d;
}
const trackedStores: AdeRunStore[] = [];
function trackStore(store: AdeRunStore): AdeRunStore {
  trackedStores.push(store);
  return store;
}

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  await new Promise((r) => setTimeout(r, 20));
  // Debounced store writes would re-create the folders after they are removed.
  await Promise.all(trackedStores.splice(0).map((st) => st.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function run(overrides: Partial<AdeRun> = {}): AdeRun {
  const now = "2026-12-20T00:00:00.000Z";
  return {
    id: "run_a",
    title: "Run A",
    goal: "Goal A\nmore",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    targets: [{ workspaceId: "wks_1", cwd: "/w/a", name: "a", projectName: "repo", isGit: true, targetRole: "full" }],
    knowledgePaths: [],
    referenceUrls: [],
    config: {
      maxDebateRounds: 1,
      maxReviewCycles: 1,
      requirePlanApproval: false,
      requireFinalApproval: true,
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
    currentRound: 1,
    consensusReached: true,
    debateMessages: [],
    agreedPlanSummary: "Plan",
    tasksPlan: [],
    executions: [],
    pendingGate: null,
    gateHistory: [],
    logs: [],
    forum: { threads: [], posts: [] },
    ...overrides,
  };
}

const exec = (title: string, diffFiles: string[], extra: Partial<AdeRun["executions"][number]> = {}) => ({
  taskId: title,
  title,
  description: title,
  targetCwd: "/w/a",
  isWorktree: false,
  status: "completed" as const,
  reviewCycles: 1,
  diffFiles,
  updatedAt: "2026-12-20T00:00:00.000Z",
  ...extra,
});

describe("file conflicts", () => {
  it("parses git status lines and finds overlapping files on the same project", () => {
    expect(pathsFromStatusLines([" M src/a.ts", "?? new.md", "R  old.ts -> src/renamed.ts", "x"])).toEqual([
      "src/a.ts",
      "new.md",
      "src/renamed.ts",
    ]);
    // ADE stores status lines trimmed (collectGitDiff): "M math.js" must not lose its first letter.
    expect(pathsFromStatusLines(["M math.js", "MM Makefile", "A  docs/a.md", "?? x.md"])).toEqual([
      "math.js",
      "Makefile",
      "docs/a.md",
      "x.md",
    ]);
    const mine = run({ executions: [exec("t1", [" M src/a.ts", " M src/b.ts"])] });
    const other = run({ id: "run_b", title: "Run B", status: "awaiting_final_approval", executions: [exec("t1", [" M src/b.ts", " M c.ts"])] });
    const otherProject = run({
      id: "run_c",
      targets: [{ workspaceId: "w", cwd: "/x", name: "x", projectName: "other", isGit: true, targetRole: "full" }],
      executions: [exec("t1", [" M src/a.ts"])],
    });
    const old = run({ id: "run_d", updatedAt: "2026-01-01T00:00:00.000Z", executions: [exec("t1", [" M src/a.ts"])] });
    const failed = run({ id: "run_e", status: "failed", executions: [exec("t1", [" M src/a.ts"])] });
    const conflicts = findFileConflicts(mine, [mine, other, otherProject, old, failed], Date.parse("2026-12-21T00:00:00.000Z"));
    expect(conflicts).toEqual([{ runId: "run_b", title: "Run B", status: "awaiting_final_approval", files: ["src/b.ts"] }]);
    expect(formatConflicts(conflicts)).toContain("Run B (run_b, awaiting_final_approval): src/b.ts");
  });
});

describe("delivery", () => {
  function fakeExec(branch: string, dirty: boolean, uniqueCommits = 1) {
    const calls: string[] = [];
    const fn: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git" && args[0] === "rev-list") return { stdout: `${dirty ? uniqueCommits + 1 : uniqueCommits}\n`, stderr: "" };
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: `${branch}\n`, stderr: "" };
      if (cmd === "git" && args[0] === "status") return { stdout: dirty ? " M a.ts\n" : "", stderr: "" };
      if (cmd === "git" && args[0] === "log") throw new Error("no upstream");
      if (cmd === "git" && args[0] === "rev-parse") return { stdout: "abc1234\n", stderr: "" };
      if (cmd === "gh") return { stdout: "https://github.com/o/r/pull/7\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    return { fn, calls };
  }

  it("only delivers ADE-created worktrees", () => {
    const r = run({
      createdWorkspaceIds: ["wks_1"],
      executions: [exec("t1", [], { isWorktree: true, executionCwd: "/w/task" }), exec("t2", [], { executionCwd: "/w/a" })],
    });
    expect(deliveryCwds(r).sort()).toEqual(["/w/a", "/w/task"]);
    expect(deliveryCwds(run())).toEqual([]);
  });

  it("commits, pushes and opens a PR on ade/* branches; skips other branches", async () => {
    const r = run({ createdWorkspaceIds: ["wks_1"], executions: [exec("Add thing", [])] });
    expect(await deliverRun(r, "branch")).toEqual([]);

    const commit = fakeExec("ade/abc-repo", true);
    const [c] = await deliverRun(r, "commit", commit.fn);
    expect(c).toMatchObject({ cwd: "/w/a", branch: "ade/abc-repo", commit: "abc1234" });
    expect(commit.calls).toContain("git add -A");
    expect(commit.calls.some((x) => x.startsWith("git commit -m ADE: Run A"))).toBe(true);
    expect(commit.calls.some((x) => x.startsWith("git push"))).toBe(false);

    const pr = fakeExec("ade/abc-repo", true);
    const [p] = await deliverRun(r, "pull_request", pr.fn);
    expect(p).toMatchObject({ pushed: true, prUrl: "https://github.com/o/r/pull/7" });
    expect(pr.calls).toContain("git push -u origin ade/abc-repo");

    // Clean worktree whose branch has no commits of its own: nothing delivered, nothing pushed.
    const clean = fakeExec("ade/abc-repo", false, 0);
    const [n] = await deliverRun(r, "pull_request", clean.fn);
    expect(n).toMatchObject({ skipped: "nothing to commit" });
    expect(clean.calls.some((x) => x.startsWith("git push") || x.startsWith("gh "))).toBe(false);

    const main = fakeExec("main", true);
    const [m] = await deliverRun(r, "pull_request", main.fn);
    expect(m!.skipped).toMatch(/not an ADE branch/);
    expect(main.calls.some((x) => x.startsWith("git commit"))).toBe(false);
    expect(commitMessage(r)).toContain("ADE run: run_a");
  });
});

describe("digest", () => {
  it("summarizes the last 24h and returns null when idle", () => {
    const now = Date.parse("2026-12-20T18:00:00.000Z");
    expect(buildDigest([], now)).toBeNull();
    const d = buildDigest(
      [
        run({ id: "1", status: "completed", updatedAt: "2026-12-20T10:00:00.000Z" }),
        run({ id: "2", status: "failed", title: "Broken", updatedAt: "2026-12-20T11:00:00.000Z" }),
        run({ id: "3", status: "queued" }),
        run({ id: "4", status: "awaiting_plan_approval", title: "Needs you", pendingGate: { kind: "plan", requestedAt: "x", summary: "" } }),
      ],
      now,
    );
    expect(d?.body).toContain("1 completed, 1 failed, 0 working, 1 queued, 1 waiting for you");
    expect(d?.body).toContain("⏳ Needs you");
    expect(d?.body).toContain("✗ Broken");
  });
});

describe("templates", () => {
  it("offers built-ins plus global and per-project templates, resolves by id or name", async () => {
    const dir = await tmp();
    const store = new JobTemplateStore(path.join(dir, "t.json"));
    await store.init();
    const global = store.save({ name: "Docs pass", description: "", instructions: "Docs only", knowledgePaths: [], referenceUrls: [], configOverrides: {} });
    store.save({ name: "Repo special", description: "", projectId: "prj_1", instructions: "", knowledgePaths: [], referenceUrls: [], configOverrides: {} });
    expect(store.list("prj_2").map((t) => t.name)).toEqual([...BUILT_IN_TEMPLATES.map((t) => t.name), "Docs pass"]);
    expect(store.list("prj_1").map((t) => t.name)).toContain("Repo special");
    expect(store.resolve("quick fix")?.id).toBe("builtin-quick-fix");
    expect(store.resolve(global.id)?.name).toBe("Docs pass");
    expect(store.resolve("Repo special", "prj_2")).toBeNull();
    expect(() => store.save({ id: "builtin-chore", name: "x", description: "", instructions: "", knowledgePaths: [], referenceUrls: [], configOverrides: {} })).toThrow(/Built-in/);
    await store.flush();
    const reloaded = new JobTemplateStore(path.join(dir, "t.json"));
    await reloaded.init();
    expect(reloaded.resolve("Docs pass")?.instructions).toBe("Docs only");
    expect(mergeTemplateConfig({ maxReviewCycles: 1, verification: { mode: "antt" } }, { maxReviewCycles: 3 })).toEqual({
      maxReviewCycles: 3,
      verification: { mode: "antt" },
    });
  });

  it("inbox files can name a template", () => {
    expect(inboxJobFromText("---\ntemplate: Quick fix\n---\nDo", "/r/a.md", "/r", 1).template).toBe("Quick fix");
  });
});

describe("external intake", () => {
  it("reads labeled GitHub issues through gh and maps label hints", async () => {
    expect(hintsFromLabels(["bug", "ade:p8", "ade:full_auto", "ade:nope"])).toEqual({ priority: 8, gatePolicy: "full_auto" });
    const errors: string[] = [];
    const jobs = await fetchGithubIssues({
      roots: ["/r1", "/r2"],
      label: "ade",
      exec: async (_cmd, args, opts) => {
        expect(args).toContain("--label");
        if (opts.cwd === "/r2") throw new Error("gh: not logged in");
        return {
          stdout: JSON.stringify([
            { number: 12, title: "Fix login", body: "Steps…", url: "https://github.com/o/r/issues/12", labels: [{ name: "ade" }, { name: "ade:p7" }], author: { login: "al" } },
          ]),
          stderr: "",
        };
      },
      onError: (root, m) => errors.push(`${root}: ${m}`),
    });
    expect(jobs).toEqual([
      expect.objectContaining({ key: "github:https://github.com/o/r/issues/12", title: "#12 Fix login", projectPath: "/r1", priority: 7, submittedBy: "github @al" }),
    ]);
    expect(jobs[0]!.goal).toContain("GitHub issue: https://github.com/o/r/issues/12");
    expect(errors).toEqual(["/r2: gh: not logged in"]);
  });

  it("reads labeled Linear issues and maps teams to projects", async () => {
    const teams = parseTeamProjects(["eng=/repo/eng", "bad", "OPS = /repo/ops "]);
    expect(Array.from(teams.entries())).toEqual([["ENG", "/repo/eng"], ["OPS", "/repo/ops"]]);
    const errors: string[] = [];
    let auth = "";
    const jobs = await fetchLinearIssues({
      apiKey: "lin_api_x",
      label: "ade",
      teamProjects: teams,
      fetch: async (_url, init) => {
        auth = init.headers.Authorization!;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              data: {
                issues: {
                  nodes: [
                    { identifier: "ENG-1", title: "Speed up", description: "Slow page", url: "https://linear.app/x/ENG-1", team: { key: "ENG" }, labels: { nodes: [{ name: "ade:auto_if_green" }] } },
                    { identifier: "MKT-2", title: "Nope", url: "https://linear.app/x/MKT-2", team: { key: "MKT" } },
                  ],
                },
              },
            };
          },
        };
      },
      onError: (m) => errors.push(m),
    });
    expect(auth).toBe("lin_api_x");
    expect(jobs).toEqual([expect.objectContaining({ key: "linear:ENG-1", projectPath: "/repo/eng", gatePolicy: "auto_if_green" })]);
    expect(errors[0]).toMatch(/MKT has no project mapping/);
  });
});

// ---------------------------------------------------------------------------
// Engine integration
// ---------------------------------------------------------------------------

function settingsWith(overrides: Partial<AdeSettings> = {}) {
  const values = adeSettingsSchema.parse({ memoryEnabled: false, inboxFolderEnabled: false, ...overrides });
  return { async read() { return { status: "ready" as const, revision: "1", values }; }, subscribe() { return () => {}; } };
}

function fakePaseo(wsDir: string, projectRoot: string, opts: { files?: string[] } = {}) {
  const turns: string[] = [];
  const agent = (title: string) => ({
    id: `agt_${Math.random().toString(36).slice(2, 8)}`,
    async run(prompt: string) {
      turns.push(`${title}\n${prompt}`);
      const text = title.includes("Proposer")
        ? `<ade_proposal>${JSON.stringify({ summary: "Plan OK", tasks: [{ id: "t1", title: "Step", description: "Do", targetCwd: wsDir, useWorktree: false, acceptanceCriteria: ["ok"], dependsOn: [] }] })}</ade_proposal>`
        : title.includes("Critic")
          ? `<ade_critic>{"verdict":"CONSENSUS","summary":"ok","concerns":[],"suggestions":[]}</ade_critic>`
          : title.includes("Review")
            ? `<ade_review>{"verdict":"APPROVED","summary":"ok","issues":[]}</ade_review>`
            : "done";
      return { status: "idle" as const, final: null, error: null, lastMessage: text };
    },
    async waitForFinish() { return { status: "idle" as const, final: null, error: null, lastMessage: "" }; },
    subscribe() { return () => {}; },
    async refresh() { return null; },
    timeline: { async refetch() { return { entries: [] }; } },
  });
  const ws = (id: string) => ({ id, name: id, directory: wsDir, agents: { async create(o: { title?: string }) { return agent(o.title ?? "a"); } } });
  return {
    turns,
    paseo: {
      providers: {
        async waitForReady() {
          return { entries: [{ provider: "antigravity", enabled: true, status: "ready", label: "A", models: [{ provider: "antigravity", id: "m", label: "M", isDefault: true }], modes: [{ id: "plan", label: "Plan" }] }] };
        },
        async snapshot() { return { entries: [] }; },
        async listModels() { return { models: [] }; },
      },
      workspaces: { ref: ws, async create() { return ws("wks_created"); }, async open() { return ws("wks_open"); } },
      agents: { ref: (id: string) => agent(`[ADE Exec] ${id}`) },
      projects: { async list() { return { requestId: "r", projects: [{ projectId: "prj", projectDisplayName: "repo", projectRootPath: projectRoot, projectKind: "git" as const }] }; } },
    },
  };
}

async function waitFor<T>(fn: () => T | null | undefined | false, ms = 4000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("engine: templates, conflicts, delivery, digest, external", () => {
  async function setup(settings: Partial<AdeSettings> = {}, exec?: ExecFn) {
    const dir = await tmp();
    const wsDir = path.join(dir, "ws");
    const projectRoot = path.join(dir, "repo");
    await mkdir(wsDir, { recursive: true });
    await mkdir(projectRoot, { recursive: true });
    await writeFile(path.join(wsDir, "README.md"), "# x", "utf8");
    const store = trackStore(new AdeRunStore(path.join(dir, "runs.json")));
    await store.init();
    const templates = new JobTemplateStore(path.join(dir, "tpl.json"));
    await templates.init();
    const fake = fakePaseo(wsDir, projectRoot);
    const sent: { title: string; body: string }[] = [];
    const engine = new AdeDebateEngine({
      paseo: fake.paseo as never,
      store,
      settings: settingsWith(settings) as never,
      notifications: { async send(n: { title: string; body: string }) { sent.push(n); return { status: "sent" as const }; } } as never,
      jobTemplates: templates,
      ...(exec ? { exec } : {}),
    });
    engines.push(engine);
    return { engine, store, templates, sent, projectRoot, wsDir, turns: fake.turns };
  }

  it("applies a template's gate policy, config and standing instructions", async () => {
    const { engine, projectRoot } = await setup();
    const { run: r } = await engine.submitJob({ goal: "Fix typo", projectPath: projectRoot, template: "Quick fix", knowledgePaths: [], referenceUrls: [], source: "rpc" });
    expect(r.intake).toMatchObject({ templateId: "builtin-quick-fix", templateName: "Quick fix", gatePolicy: "auto_if_green" });
    expect(r.config).toMatchObject({ maxDebateRounds: 1, maxReviewCycles: 1, requirePlanApproval: false, finalAutoApproveIfGreen: true });
    expect(r.goal).toContain('Standing instructions (template "Quick fix")');
    expect(r.logs.some((l) => l.message.includes('template "Quick fix"'))).toBe(true);
    await expect(
      engine.submitJob({ goal: "x", projectPath: projectRoot, template: "Nope", knowledgePaths: [], referenceUrls: [], source: "rpc" }),
    ).rejects.toThrow(/template "Nope" not found/);
    engine.cancelRun(r.id);
  });

  it("holds a green final gate when another run changed the same files", async () => {
    const { engine, store, projectRoot, wsDir } = await setup();
    // The workspace is a git repo with an untracked README.md, so the task's diff lists it.
    await execFileP("git", ["init", "-q"], { cwd: wsDir });
    store.upsert(
      run({
        id: "run_other",
        title: "Other",
        status: "awaiting_final_approval",
        targets: [{ workspaceId: "w", cwd: "/w", name: "w", projectName: "repo", isGit: true, targetRole: "full" }],
        executions: [exec("x", ["?? README.md"])],
      }),
    );
    const { run: r } = await engine.submitJob({ goal: "Touch readme", projectPath: projectRoot, gatePolicy: "auto_if_green", knowledgePaths: [], referenceUrls: [], source: "rpc" });
    const held = await waitFor(() => (store.get(r.id)?.pendingGate ? store.get(r.id) : null), 6000);
    expect(held.status).toBe("awaiting_final_approval");
    expect(held.pendingGate?.summary).toContain("Possible conflicts with other ADE runs");
    expect(held.pendingGate?.summary).toContain("README.md");
    expect(held.forum.posts.some((p) => p.summary.includes("Possible conflicts"))).toBe(true);
    engine.cancelRun(r.id);
  });

  it("sends one daily digest per day after the configured hour", async () => {
    const { engine, store, sent } = await setup({ dailyDigestHour: 9 });
    store.upsert(run({ id: "q1", status: "queued" }));
    const morning = new Date(2026, 11, 20, 8, 0).getTime();
    const later = new Date(2026, 11, 20, 10, 0).getTime();
    expect(await engine.maybeSendDigest(morning)).toBe(false);
    expect(await engine.maybeSendDigest(later)).toBe(true);
    expect(await engine.maybeSendDigest(later + 3600_000)).toBe(false);
    expect(sent.filter((n) => n.title === "ADE daily digest")).toHaveLength(1);
    engine.cancelRun("q1");
  });

  it("queues each labeled GitHub issue once", async () => {
    const execFake: ExecFn = async (cmd) => {
      if (cmd !== "gh") return { stdout: "", stderr: "" };
      return { stdout: JSON.stringify([{ number: 3, title: "Bug", body: "b", url: "https://github.com/o/r/issues/3", labels: [] }]), stderr: "" };
    };
    const { engine, store } = await setup({ githubIssueLabel: "ade", maxActiveRuns: 1 }, execFake);
    const first = await engine.pollExternalOnce();
    expect(first.queued).toHaveLength(1);
    const queuedRun = store.get(first.queued[0]!)!;
    expect(queuedRun.intake).toMatchObject({ source: "github", externalUrl: "https://github.com/o/r/issues/3" });
    expect((await engine.pollExternalOnce()).queued).toHaveLength(0);
    expect(store.getQueueMeta().externalSeen).toEqual(["github:https://github.com/o/r/issues/3"]);
    engine.cancelRun(queuedRun.id);
  });

  it("delivers a completed run with deliveryMode commit", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/xyz-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M a\n", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "def5678\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store, projectRoot } = await setup({ deliveryMode: "commit" }, execFake);
    const { run: r } = await engine.submitJob({ goal: "Ship", projectPath: projectRoot, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "rpc" });
    const done = await waitFor(() => (store.get(r.id)?.delivery ? store.get(r.id) : null), 6000);
    expect(done.status).toBe("completed");
    expect(done.delivery).toEqual([expect.objectContaining({ branch: "ade/xyz-repo", commit: "def5678" })]);
    expect(calls.some((c) => c.startsWith("git commit"))).toBe(true);
  });
});
