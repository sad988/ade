import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDigest,
  changedPathsFromStatusZ,
  commitMessage,
  commitSubject,
  deliverRun,
  deliveryCwds,
  type ExecFn,
  findFileConflicts,
  formatConflicts,
  inferCommitType,
  isSecretPath,
  MAX_COMMIT_FILE_BYTES,
  pathsFromStatusLines,
  splitCommitPrefix,
  stagedRemovalsFromStatusZ,
} from "../server/continuous-extras";
import { AdeDebateEngine, isRunGreen } from "../server/debate-engine";
import { capGatePolicy, gatePolicyConfig, withoutGateFields } from "../server/scheduler";
import { inboxJobFromText } from "../server/jobs/inbox";
import { BUILT_IN_TEMPLATES, JobTemplateStore, mergeTemplateConfig } from "../server/jobs/job-templates";
import { AdeRunStore } from "../server/store";
import { type AdeRun, submitJobRpc } from "../shared/contracts";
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
      if (cmd === "git" && args[0] === "status") return { stdout: dirty ? " M a.ts\0" : "", stderr: "" };
      if (cmd === "git" && args[0] === "log") throw new Error("no upstream");
      if (cmd === "git" && args[0] === "rev-parse") return { stdout: "abc1234\n", stderr: "" };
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

  it("commits locally on ade/* branches with a Conventional Commits message, never pushes", async () => {
    const r = run({ createdWorkspaceIds: ["wks_1"], executions: [exec("Add thing", [])] });
    expect(await deliverRun(r, "branch")).toEqual([]);

    const commit = fakeExec("ade/abc-repo", true);
    const [c] = await deliverRun(r, "commit", commit.fn);
    expect(c).toMatchObject({ cwd: "/w/a", branch: "ade/abc-repo", commit: "abc1234", message: "feat: Run A" });
    expect(commit.calls).toContain("git add -A -- a.ts");
    expect(commit.calls.some((x) => x.startsWith("git commit -m feat: Run A"))).toBe(true);
    expect(commit.calls.some((x) => x.includes("push") || x.startsWith("gh "))).toBe(false);

    // Clean worktree whose branch has no commits of its own: nothing to commit.
    const clean = fakeExec("ade/abc-repo", false, 0);
    const [n] = await deliverRun(r, "commit", clean.fn);
    expect(n).toMatchObject({ skipped: "nothing to commit" });
    expect(clean.calls.some((x) => x.startsWith("git commit"))).toBe(false);

    // Clean, but an agent already committed on the branch: report that commit, add none.
    const own = fakeExec("ade/abc-repo", false, 2);
    const [o] = await deliverRun(r, "commit", own.fn);
    expect(o).toMatchObject({ commit: "abc1234" });
    expect(o!.skipped).toBeUndefined();
    expect(own.calls.some((x) => x.startsWith("git commit"))).toBe(false);

    const main = fakeExec("main", true);
    const [m] = await deliverRun(r, "commit", main.fn);
    expect(m!.skipped).toMatch(/not an ADE branch/);
    expect(main.calls.some((x) => x.startsWith("git commit"))).toBe(false);
    expect(commitMessage(r)).toContain("ADE run: run_a");
  });

  it("picks the commit type: job type, then a title prefix, then inferred from the text", () => {
    expect(commitSubject(run({ title: "Login crash", intake: { source: "ui", priority: 5, queuedAt: "x", commitType: "fix" } }))).toBe("fix: Login crash");
    expect(commitSubject(run({ title: "bug: Login crash." }))).toBe("fix: Login crash");
    expect(commitSubject(run({ title: "docs(readme): Usage section" }))).toBe("docs: Usage section");
    expect(commitSubject(run({ title: "Fix flaky login test" }))).toBe("fix: Fix flaky login test");
    expect(commitSubject(run({ title: "Sửa lỗi đăng nhập" }))).toBe("fix: Sửa lỗi đăng nhập");
    expect(commitSubject(run({ title: "Update README", goal: "Document usage" }))).toBe("docs: Update README");
    expect(commitSubject(run({ title: "Add a .gitignore", goal: "ignore node_modules" }))).toBe("chore: Add a .gitignore");
    expect(commitSubject(run({ title: "Add dark mode", goal: "New toggle" }))).toBe("feat: Add dark mode");
    expect(commitSubject(run({ title: "x".repeat(100) })).length).toBeLessThanOrEqual(72);
    expect(inferCommitType("Refactor the parser")).toBe("refactor");
    expect(splitCommitPrefix("feat!: Drop v1")).toEqual({ type: "feat", rest: "Drop v1" });
    expect(splitCommitPrefix("Feature flags")).toEqual({ type: null, rest: "Feature flags" });
  });

  it("strips every accepted alias as a title prefix (AnTT C4)", () => {
    expect(commitSubject(run({ title: "doc: fix typo in README" }))).toBe("docs: fix typo in README");
    expect(commitSubject(run({ title: "tests: add parser coverage" }))).toBe("test: add parser coverage");
    expect(commitSubject(run({ title: "features: dark mode" }))).toBe("feat: dark mode");
    expect(commitSubject(run({ title: "Bugfix(api)!: empty body" }))).toBe("fix: empty body");
    expect(splitCommitPrefix("testing: something")).toEqual({ type: null, rest: "testing: something" });
  });
});

describe("delivery safety", () => {
  it("recognises secret files and parses NUL-separated git status (renames list both paths)", () => {
    for (const f of [".env", "app/.env.local", "id_rsa", "keys/id_ed25519_work", "certs/server.pem", "a/b.key", "infra/terraform.tfstate", ".npmrc"]) {
      expect(isSecretPath(f)).toBe(true);
    }
    for (const f of [".env.example", "src/env.ts", "id_rsa.pub", "README.md", "keyboard.ts"]) expect(isSecretPath(f)).toBe(false);
    expect(changedPathsFromStatusZ(" M a.ts\0?? new file.txt\0R  b.ts\0old b.ts\0 D gone.ts\0")).toEqual([
      "a.ts",
      "new file.txt",
      "b.ts",
      "old b.ts",
      "gone.ts",
    ]);
  });

  it("commits only completed tasks' worktrees", () => {
    const r = run({
      createdWorkspaceIds: ["wks_1"],
      executions: [
        exec("ok", [], { isWorktree: true, executionCwd: "/w/ok" }),
        exec("bad", [], { isWorktree: true, executionCwd: "/w/bad", status: "failed" }),
      ],
    });
    // The task ran in its own worktree, but the run's own ADE worktree is committed too: run
    // ade-mxyhkt7x-mnegy edited it by absolute path and its work was never committed.
    expect(deliveryCwds(r)).toEqual(["/w/a", "/w/ok"]);
    // A target ADE did not create (the user's checkout) is never committed.
    expect(deliveryCwds({ ...r, createdWorkspaceIds: [] })).toEqual(["/w/ok"]);
    const onlyFailed = run({ createdWorkspaceIds: ["wks_1"], executions: [exec("bad", [], { status: "failed" })] });
    expect(deliveryCwds(onlyFailed)).toEqual([]);
  });

  it("does not git-add removals that are already staged (rename source, git rm)", async () => {
    // Worktree renames (intent-to-add files) also carry a source path.
    expect(changedPathsFromStatusZ(" R new.ts\0old.ts\0 M a.ts\0")).toEqual(["new.ts", "old.ts", "a.ts"]);
    const status =
      "R  server/jobs/inbox.ts\0server/inbox.ts\0D  gone.ts\0D  back.ts\0?? back.ts\0 D wt.ts\0C  copy.ts\0src.ts\0 R ita.ts\0itb.ts\0M  a.ts\0";
    expect([...stagedRemovalsFromStatusZ(status)].sort()).toEqual(["gone.ts", "server/inbox.ts"]);

    const fake = (statusOut: string) => {
      const calls: string[] = [];
      const fn: ExecFn = async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/x-repo\n", stderr: "" };
        if (args[0] === "status") return { stdout: statusOut, stderr: "" };
        if (args[0] === "rev-parse") return { stdout: "abc1234\n", stderr: "" };
        return { stdout: "", stderr: "" };
      };
      return { fn, calls };
    };
    const r = run({ createdWorkspaceIds: ["wks_1"], executions: [exec("t", [])] });

    // Run ade-mxyo3lkr-0vwjr: moved files into server/jobs/, and `git add` of the old path failed.
    const renamed = fake("R  server/jobs/inbox.ts\0server/inbox.ts\0 M a.ts\0");
    const [c] = await deliverRun(r, "commit", renamed.fn);
    expect(c).toMatchObject({ commit: "abc1234" });
    expect(c!.error).toBeUndefined();
    expect(renamed.calls).toContain("git add -A -- server/jobs/inbox.ts a.ts");
    expect(renamed.calls.some((x) => x.startsWith("git add") && x.includes("server/inbox.ts"))).toBe(false);

    // Only a staged deletion: nothing to add, the commit still records it.
    const removed = fake("D  gone.ts\0");
    const [d] = await deliverRun(r, "commit", removed.fn);
    expect(d).toMatchObject({ commit: "abc1234" });
    expect(removed.calls.some((x) => x.startsWith("git add"))).toBe(false);
    expect(removed.calls.some((x) => x.startsWith("git commit"))).toBe(true);
  });

  it("commits a staged rename and a git rm with real git", async () => {
    const cwd = await tmp();
    const git = (...args: string[]) => execFileP("git", args, { cwd });
    await git("init", "-q", "-b", "ade/x-repo");
    await git("config", "user.email", "ade-test@example.invalid");
    await git("config", "user.name", "ADE test");
    await mkdir(path.join(cwd, "server"), { recursive: true });
    await writeFile(path.join(cwd, "server", "inbox.ts"), "export const inbox = 1;\n");
    await writeFile(path.join(cwd, "gone.ts"), "export const gone = 1;\n");
    await writeFile(path.join(cwd, "a.ts"), "export const a = 1;\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "base");
    await mkdir(path.join(cwd, "server", "jobs"));
    await git("mv", "server/inbox.ts", "server/jobs/inbox.ts");
    await git("rm", "-q", "gone.ts");
    await writeFile(path.join(cwd, "a.ts"), "export const a = 2;\n");
    const r = run({
      createdWorkspaceIds: ["wks_1"],
      targets: [{ workspaceId: "wks_1", cwd, name: "a", projectName: "repo", isGit: true, targetRole: "full" }],
      executions: [exec("t", [], { targetCwd: cwd })],
    });
    const [entry] = await deliverRun(r, "commit");
    expect(entry!.error).toBeUndefined();
    expect(entry!.commit).toBeTruthy();
    const { stdout } = await git("show", "--name-status", "--format=", "HEAD");
    expect(stdout).toMatch(/^R\d*\tserver\/inbox\.ts\tserver\/jobs\/inbox\.ts$/m);
    expect(stdout).toMatch(/^D\tgone\.ts$/m);
    expect(stdout).toMatch(/^M\ta\.ts$/m);
    expect((await git("status", "--porcelain")).stdout).toBe("");
  });

  it("leaves secrets and oversized files out of the commit", async () => {
    const cwd = await tmp();
    await writeFile(path.join(cwd, "big.bin"), Buffer.alloc(MAX_COMMIT_FILE_BYTES + 1));
    const calls: string[] = [];
    const fn: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/x-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M src/a.ts\0?? .env\0?? big.bin\0?? .env.example\0", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "abc1234\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const r = run({ createdWorkspaceIds: ["wks_1"], targets: [{ workspaceId: "wks_1", cwd, name: "a", projectName: "repo", isGit: true, targetRole: "full" }], executions: [exec("t", [], { targetCwd: cwd })] });
    const [entry] = await deliverRun(r, "commit", fn);
    expect(entry).toMatchObject({ commit: "abc1234", excluded: [".env", "big.bin"] });
    expect(calls).toContain("git add -A -- src/a.ts .env.example");
    expect(calls.some((c) => c === "git add -A")).toBe(false);

    const onlySecrets: ExecFn = async (cmd, args) => {
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/x-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: "?? .env\0", stderr: "" };
      if (args[0] === "rev-list") return { stdout: "0\n", stderr: "" };
      if (cmd === "git" && args[0] === "commit") throw new Error("must not commit");
      return { stdout: "", stderr: "" };
    };
    const [skipped] = await deliverRun(r, "commit", onlySecrets);
    expect(skipped).toMatchObject({ skipped: "only excluded files changed", excluded: [".env"] });
  });
});

describe("gate policy", () => {
  it("caps the automation of a policy and strips gate fields from overrides", () => {
    expect(capGatePolicy("full_auto", "review_plan")).toBe("review_plan");
    expect(capGatePolicy("auto_if_green", "review_plan")).toBe("review_plan");
    expect(capGatePolicy("manual", "review_plan")).toBe("manual");
    expect(capGatePolicy("full_auto", "full_auto")).toBe("full_auto");
    expect(capGatePolicy("yolo" as never, "review_plan")).toBe("review_plan");
    // An RPC call that does not name its source is capped like other non-UI jobs (AnTT G11).
    expect(submitJobRpc.input.parse({ goal: "g", projectPath: "/p" }).source).toBe("rpc");
    expect(
      withoutGateFields({ requirePlanApproval: false, requireFinalApproval: false, approvalTimeoutMinutes: 5, onPlanTimeout: "auto_approve" as const, maxDebateRounds: 2 }),
    ).toEqual({ maxDebateRounds: 2 });
  });

  it("is not green without an approved review, even with reviews turned off (AnTT cex-green-without-review)", () => {
    const base = run({ executions: [exec("t", [], { lastReviewVerdict: "APPROVED" })] });
    expect(isRunGreen(base)).toBe(true);
    const noReview = run({ config: { ...base.config, maxReviewCycles: 0 }, executions: [exec("t", [])] });
    expect(isRunGreen(noReview)).toBe(false);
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
    expect(d?.body).toContain("1 hoàn thành, 1 thất bại, 0 đang chạy, 1 đang chờ, 1 chờ bạn duyệt");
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
    const { run: r } = await engine.submitJob({ goal: "Fix typo", projectPath: projectRoot, template: "Quick fix", knowledgePaths: [], referenceUrls: [], source: "ui" });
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
    const { run: r } = await engine.submitJob({ goal: "Touch readme", projectPath: projectRoot, gatePolicy: "auto_if_green", knowledgePaths: [], referenceUrls: [], source: "ui" });
    const held = await waitFor(() => (store.get(r.id)?.pendingGate ? store.get(r.id) : null), 6000);
    expect(held.status).toBe("awaiting_final_approval");
    expect(held.pendingGate?.summary).toContain("Có thể xung đột với lượt chạy ADE khác");
    expect(held.pendingGate?.summary).toContain("README.md");
    expect(held.forum.posts.some((p) => p.summary.includes("Có thể xung đột"))).toBe(true);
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
    expect(sent.filter((n) => n.title === "ADE: tóm tắt hằng ngày")).toHaveLength(1);
    engine.cancelRun("q1");
  });

  it("imports a CSV job list: types, priorities, all-or-nothing, re-import by id is a no-op", async () => {
    const { engine, store, projectRoot } = await setup({ maxActiveRuns: 1 });
    engine.setQueuePaused(true);
    const csv = ["id,title,type,priority,gate,goal", 'T-1,Login crash,bug,8,manual,"Crash on empty password, see log"', "T-2,Dark mode,feature,low,,Add a toggle"].join("\n");
    const first = await engine.importJobs({ content: csv, projectPath: projectRoot });
    expect(first.deduplicated).toBe(0);
    expect(first.runs.map((r) => [r.title, r.intake?.commitType, r.intake?.priority, r.intake?.gatePolicy, r.intake?.source])).toEqual([
      ["Login crash", "fix", 8, "manual", "file_import"],
      ["Dark mode", "feat", 2, "review_plan", "file_import"],
    ]);
    expect(first.runs[0]!.goal).toBe("Crash on empty password, see log");
    expect(first.runs[0]!.intake?.externalUrl).toBe("T-1");

    const again = await engine.importJobs({ content: csv, projectPath: projectRoot });
    expect(again.deduplicated).toBe(2);
    expect(again.runs.map((r) => r.id)).toEqual(first.runs.map((r) => r.id));

    const before = store.listSummaries().length;
    await expect(engine.importJobs({ content: "title,priority\nOk,5\nBad,42", projectPath: projectRoot })).rejects.toThrow(/row 3: priority/);
    await expect(engine.importJobs({ content: "title,template\nOk,\nBad,No such template", projectPath: projectRoot })).rejects.toThrow(
      /row 3: Job template "No such template" not found/,
    );
    expect(store.listSummaries().length).toBe(before);
    for (const r of first.runs) engine.cancelRun(r.id);
  });

  it("imports a JSON or Markdown job file by path", async () => {
    const { engine, projectRoot } = await setup({ maxActiveRuns: 1 });
    const jsonFile = path.join(projectRoot, "backlog.json");
    await writeFile(jsonFile, JSON.stringify({ jobs: [{ title: "chore: Bump deps", description: "Update all" }, { name: "Speed up", body: "Faster page", labels: ["perf", "p7"] }] }), "utf8");
    const fromJson = await engine.importJobs({ path: jsonFile });
    expect(fromJson.runs.map((r) => [r.title, r.intake?.commitType, r.intake?.priority, r.intake?.submittedBy])).toEqual([
      ["Bump deps", "chore", 5, "backlog.json"],
      ["Speed up", "perf", 7, "backlog.json"],
    ]);
    const mdFile = path.join(projectRoot, "todo.md");
    await writeFile(mdFile, "# Backlog\n\n## fix: Broken link\npriority: 6\n\nThe footer link 404s.\n\n## Add FAQ page\ntype: docs\nWrite an FAQ.\n", "utf8");
    const fromMd = await engine.importJobs({ path: mdFile });
    expect(fromMd.runs.map((r) => [r.title, r.intake?.commitType, r.intake?.priority, r.goal])).toEqual([
      ["Broken link", "fix", 6, "The footer link 404s."],
      ["Add FAQ page", "docs", 5, "Write an FAQ."],
    ]);
    await expect(engine.importJobs({ path: path.join(projectRoot, "missing.csv") })).rejects.toThrow(/not found/);
    for (const r of [...fromJson.runs, ...fromMd.runs]) engine.cancelRun(r.id);
  });

  it("lets the gate policy win over template overrides (AnTT cex-manual-no-gates)", async () => {
    const { engine, templates, projectRoot } = await setup();
    templates.save({
      name: "No gates",
      description: "",
      instructions: "",
      knowledgePaths: [],
      referenceUrls: [],
      configOverrides: { requirePlanApproval: false, requireFinalApproval: false, approvalTimeoutMinutes: 5, onPlanTimeout: "auto_approve", maxDebateRounds: 1 },
    });
    const { run: r } = await engine.submitJob({ goal: "x", projectPath: projectRoot, template: "No gates", gatePolicy: "manual", knowledgePaths: [], referenceUrls: [], source: "ui" });
    expect(r.config).toMatchObject({ ...gatePolicyConfig("manual"), maxDebateRounds: 1 });
  });

  it("lowers the gate policy of agent, file and inbox jobs to the configured cap", async () => {
    const { engine, store, projectRoot } = await setup({ maxActiveRuns: 1 });
    engine.setQueuePaused(true);
    const agent = await engine.submitJob({ goal: "a", projectPath: projectRoot, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "agent_tool" });
    expect(agent.run.intake?.gatePolicy).toBe("review_plan");
    expect(agent.run.config).toMatchObject(gatePolicyConfig("review_plan"));
    expect(store.get(agent.run.id)!.logs.some((l) => l.message.includes("Gate policy lowered from full_auto to review_plan"))).toBe(true);
    const tpl = await engine.submitJob({ goal: "b", projectPath: projectRoot, template: "Quick fix", knowledgePaths: [], referenceUrls: [], source: "file_import" });
    expect(tpl.run.intake?.gatePolicy).toBe("review_plan");
    const manual = await engine.submitJob({ goal: "c", projectPath: projectRoot, gatePolicy: "manual", knowledgePaths: [], referenceUrls: [], source: "inbox_folder" });
    expect(manual.run.intake?.gatePolicy).toBe("manual");
    const ui = await engine.submitJob({ goal: "d", projectPath: projectRoot, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "ui" });
    expect(ui.run.intake?.gatePolicy).toBe("full_auto");

    const { engine: open, projectRoot: root2 } = await setup({ intakeMaxGatePolicy: "full_auto" });
    open.setQueuePaused(true);
    const allowed = await open.submitJob({ goal: "e", projectPath: root2, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "agent_tool" });
    expect(allowed.run.intake?.gatePolicy).toBe("full_auto");
  });

  it("delivers a completed run with deliveryMode commit", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/xyz-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M a\0", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "def5678\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store, projectRoot } = await setup({ deliveryMode: "commit" }, execFake);
    const { run: r } = await engine.submitJob({ goal: "Ship", projectPath: projectRoot, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "ui" });
    const done = await waitFor(() => {
      const x = store.get(r.id);
      return x?.deliverySettledAt ? x : null;
    }, 6000);
    expect(done.status).toBe("completed");
    expect(done.delivery).toEqual([
      expect.objectContaining({ branch: "ade/xyz-repo", commit: "def5678", commitSha: "def5678", message: "feat: Ship" }),
    ]);
    expect(calls.some((c) => c.startsWith("git commit -m feat: Ship"))).toBe(true);
    expect(calls.some((c) => c.includes("push"))).toBe(false);
    expect(done.logs.some((l) => l.message.includes('Local commit "feat: Ship"') && l.message.includes("Not pushed."))).toBe(true);
  });

  it("settles delivery for every deliveryMode: commit commits, other modes only stamp deliverySettledAt", async () => {
    const gitCalls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      gitCalls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/xyz-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M a\0", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "def5678\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store, projectRoot } = await setup({ deliveryMode: "branch" }, execFake);
    const { run: r } = await engine.submitJob({ goal: "Ship", projectPath: projectRoot, gatePolicy: "full_auto", knowledgePaths: [], referenceUrls: [], source: "ui" });
    const done = await waitFor(() => {
      const x = store.get(r.id);
      return x?.status === "completed" && x.deliverySettledAt ? x : null;
    }, 6000);
    expect(done.delivery).toBeUndefined();
    expect(done.deliverySettledAt).toBeTruthy();
    expect(gitCalls.filter((c) => c.startsWith("git "))).toHaveLength(0);
  });

  it("settleDelivery is single-flight and idempotent; non-completed runs never settle", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "commit") await gate;
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/xyz-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M a\0", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "def5678\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({ deliveryMode: "commit" }, execFake);
    store.upsert(
      run({
        id: "run_old",
        status: "completed",
        createdWorkspaceIds: ["wks_1"],
        executions: [exec("t", [], { targetCwd: "/w/a" })],
      }),
    );
    store.upsert(run({ id: "run_failed", status: "failed", error: "boom" }));

    const p1 = engine.settleDelivery("run_old");
    const p2 = engine.settleDelivery("run_old");
    const p3 = engine.settleDelivery("run_failed");
    release();
    await Promise.all([p1, p2, p3]);

    expect(calls.filter((c) => c.startsWith("git commit"))).toHaveLength(1);
    const settled = store.get("run_old")!;
    expect(settled.deliverySettledAt).toBeTruthy();
    expect(settled.delivery).toEqual([expect.objectContaining({ commitSha: "def5678" })]);
    expect(store.get("run_failed")!.deliverySettledAt).toBeUndefined();

    // A later call is a no-op: same stamp, still one commit.
    await engine.settleDelivery("run_old");
    expect(store.get("run_old")!.deliverySettledAt).toBe(settled.deliverySettledAt);
    expect(calls.filter((c) => c.startsWith("git commit"))).toHaveLength(1);
  });

  it("settles delivery for runs completed before the signal existed: delivers when owed, stamps only when already delivered", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/x-repo\n", stderr: "" };
      if (args[0] === "status") return { stdout: " M a.ts\0", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--short") return { stdout: "abc1234\n", stderr: "" };
      if (args[0] === "rev-parse") return { stdout: "abc1234ffffffffffffffffffffffffffffffffff\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({ deliveryMode: "commit" }, execFake);
    // Crash-recovery case: completed, never delivered, no stamp → the settle at boot must run
    // the real delivery step (commit + commitSha + stamp).
    store.upsert(
      run({
        id: "run_legacy",
        status: "completed",
        createdWorkspaceIds: ["wks_1"],
        executions: [exec("t", [], { targetCwd: "/w/a" })],
      }),
    );
    // Already delivered before the signal existed → stamp only, never commit again.
    store.upsert(
      run({
        id: "run_legacy_delivered",
        status: "completed",
        createdWorkspaceIds: ["wks_1"],
        executions: [exec("t", [], { targetCwd: "/w/a" })],
        delivery: [{ cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: "abc1234ffffffffffffffffffffffffffffffffff" }],
      }),
    );
    store.upsert(run({ id: "run_failed", status: "failed", error: "boom" }));

    await engine.start();
    await waitFor(() => (store.get("run_legacy")?.deliverySettledAt ? store.get("run_legacy") : null), 4000);
    await waitFor(() => (store.get("run_legacy_delivered")?.deliverySettledAt ? store.get("run_legacy_delivered") : null), 4000);

    const legacy = store.get("run_legacy")!;
    expect(legacy.delivery).toEqual([
      expect.objectContaining({ cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: "abc1234ffffffffffffffffffffffffffffffffff" }),
    ]);
    expect(calls.filter((c) => c.startsWith("git commit"))).toHaveLength(1);
    // The already-delivered run kept its entries and was not committed again.
    expect(store.get("run_legacy_delivered")!.delivery).toEqual([
      { cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: "abc1234ffffffffffffffffffffffffffffffffff" },
    ]);
    expect(store.get("run_failed")!.deliverySettledAt).toBeUndefined();
  });

  it("merges each settled predecessor's delivered commitSha into the dependent's git workspaces", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/run-x-repo\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({}, execFake);
    const sha = "f".repeat(40);
    store.upsert(
      run({
        id: "run_pred",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        delivery: [{ cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: sha }],
      }),
    );
    store.upsert(
      run({
        id: "run_dep",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    expect(engine.resumeRun("run_dep")).toBe(true);
    await waitFor(() => (store.get("run_dep")!.logs.some((l) => l.message.includes("Merged predecessor")) ? true : null), 5000);
    expect(calls).toContain(`git merge --no-edit ${sha}`);
    engine.cancelRun("run_dep");
  });

  it("aborts and warns when a predecessor merge fails; the dependent keeps going", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/run-x-repo\n", stderr: "" };
      if (args[0] === "merge" && args[1] !== "--abort") throw new Error("merge conflict in src/a.ts");
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({}, execFake);
    const sha = "e".repeat(40);
    store.upsert(
      run({
        id: "run_pred",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        delivery: [{ cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: sha }],
      }),
    );
    store.upsert(
      run({
        id: "run_dep",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    expect(engine.resumeRun("run_dep")).toBe(true);
    const warned = await waitFor(
      () => (store.get("run_dep")!.logs.some((l) => l.level === "warn" && l.message.includes("Could not merge predecessor")) ? store.get("run_dep") : null),
      5000,
    );
    expect(warned.logs.find((l) => l.message.includes("Could not merge predecessor"))!.message).toContain("merge conflict");
    expect(calls).toContain(`git merge --no-edit ${sha}`);
    expect(calls).toContain("git merge --abort");
    // The conflict is also posted to the run forum.
    expect(warned.forum.posts.some((p) => p.kind === "status" && p.body.includes("Could not merge predecessor"))).toBe(true);
    // The run was not failed by the merge: it proceeded into its lifecycle.
    expect(["queued", "reading_docs", "debating", "executing", "awaiting_plan_approval", "awaiting_final_approval"]).toContain(
      store.get("run_dep")!.status,
    );
    engine.cancelRun("run_dep");
  });

  it("still merges by sha when the predecessor's worktree was archived, and skips entries without commitSha", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/run-x-repo\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({}, execFake);
    const sha = "d".repeat(40);
    // The predecessor's worktree is gone (archived): only its target/delivery records remain.
    // The merge uses the commit sha, which lives in the shared object store — the path is irrelevant.
    store.upsert(
      run({
        id: "run_pred",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        targets: [{ workspaceId: "wks_gone", cwd: "/gone/worktree", name: "gone", projectName: "repo", isGit: true, targetRole: "full" }],
        delivery: [
          { cwd: "/gone/worktree", branch: "ade/x-repo", commit: "abc1234", commitSha: sha },
          { cwd: "/gone/worktree", branch: "ade/x-repo", skipped: "only excluded files changed" },
        ],
      }),
    );
    store.upsert(
      run({
        id: "run_dep",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    expect(engine.resumeRun("run_dep")).toBe(true);
    await waitFor(() => (store.get("run_dep")!.logs.some((l) => l.message.includes("Merged predecessor")) ? true : null), 5000);
    expect(calls.filter((c) => c.startsWith("git merge --no-edit"))).toEqual([`git merge --no-edit ${sha}`]);
    engine.cancelRun("run_dep");
  });

  it("never merges into a non-ADE worktree (project root / user branch); warns and posts instead", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      // The dependent's target is the user's own checkout on their branch (directory fallback).
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "main\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({}, execFake);
    const sha = "c".repeat(40);
    store.upsert(
      run({
        id: "run_pred",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        delivery: [{ cwd: "/w/a", branch: "ade/x-repo", commit: "abc1234", commitSha: sha }],
      }),
    );
    store.upsert(
      run({
        id: "run_dep",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred"] },
      }),
    );
    expect(engine.resumeRun("run_dep")).toBe(true);
    const warned = await waitFor(
      () => (store.get("run_dep")!.logs.some((l) => l.level === "warn" && l.message.includes("not an ADE worktree")) ? store.get("run_dep") : null),
      5000,
    );
    expect(calls.filter((c) => c.startsWith("git merge"))).toEqual([]);
    expect(warned.forum.posts.some((p) => p.kind === "status" && p.body.includes("not an ADE worktree"))).toBe(true);
    engine.cancelRun("run_dep");
  });

  it("warns and posts when a predecessor has no commitSha to merge (branch mode, skipped delivery, unmapped project)", async () => {
    const calls: string[] = [];
    const execFake: ExecFn = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: "ade/run-x-repo\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const { engine, store } = await setup({}, execFake);
    const sha = "b".repeat(40);
    // deliveryMode branch: the run delivered a branch but no local commit → no commitSha.
    store.upsert(
      run({
        id: "run_pred_branch",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        delivery: [{ cwd: "/w/a", branch: "ade/x-feature" }],
      }),
    );
    // A commitSha whose cwd maps to no known project is not merged anywhere.
    store.upsert(
      run({
        id: "run_pred_unmapped",
        status: "completed",
        deliverySettledAt: "2026-12-20T01:00:00.000Z",
        targets: [{ workspaceId: "wks_1", cwd: "/w/a", name: "a", projectName: "repo", isGit: true, targetRole: "full" }],
        delivery: [{ cwd: "/elsewhere", branch: "ade/x-other", commit: "def5678", commitSha: sha }],
      }),
    );
    store.upsert(
      run({
        id: "run_dep",
        status: "queued",
        intake: { source: "rpc", priority: 5, queuedAt: "x", dependsOnRunIds: ["run_pred_branch", "run_pred_unmapped"] },
      }),
    );
    expect(engine.resumeRun("run_dep")).toBe(true);
    const warned = await waitFor(
      () =>
        store.get("run_dep")!.logs.some((l) => l.level === "warn" && l.message.includes("no delivered commit to merge"))
          ? store.get("run_dep")
          : null,
      5000,
    );
    expect(calls.filter((c) => c.startsWith("git merge --no-edit"))).toEqual([]);
    const post = warned.forum.posts.find((p) => p.kind === "status" && p.summary.includes("Dependency merge incomplete"));
    expect(post).toBeTruthy();
    expect(post!.body).toContain("no delivered commit to merge");
    expect(post!.body).toContain("maps to no known project");
    engine.cancelRun("run_dep");
  });
});
