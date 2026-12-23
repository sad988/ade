import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdeDebateEngine } from "../server/debate-engine";
import { scanDocumentation } from "../server/docs-reader";
import { resolveProjectMemoryContext } from "../server/memory-registry";
import { ProjectPrefsStore } from "../server/project-prefs";
import { AdeRunStore } from "../server/store";
import { WorkspaceProfileStore } from "../server/workspace-profiles";
import type { AdeRun, WorkspaceTargetInput } from "../shared/contracts";
import { adeSettingsSchema } from "../shared/settings";
import type { ExecFn } from "../server/continuous-extras";

/**
 * MEM-1 part 2: project-root resolution for memory wiring — the per-project
 * Hindsight bank slug and the Graphify graph must come from the Paseo project
 * root, never from a worktree directory name.
 */

const tmpDirs: string[] = [];
const engines: AdeDebateEngine[] = [];
const stores: AdeRunStore[] = [];

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-mem-proj-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const e of engines.splice(0)) e.dispose();
  await Promise.all(stores.splice(0).map((s) => s.flush().catch(() => undefined)));
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function settingsWith(overrides: Record<string, unknown> = {}) {
  const values = adeSettingsSchema.parse({ memoryEnabled: false, inboxFolderEnabled: false, ...overrides });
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

interface EngineOpts {
  projects?: { projectId: string; projectRootPath: string }[];
  prefs?: ProjectPrefsStore | null;
  exec?: ExecFn;
}

async function makeEngine(opts: EngineOpts = {}) {
  const dir = await makeTmpDir();
  const store = new AdeRunStore(path.join(dir, "runs.json"));
  stores.push(store);
  await store.init();
  const paseo = {
    projects: {
      async list() {
        return {
          requestId: "r1",
          projects: (opts.projects ?? []).map((p) => ({
            ...p,
            projectDisplayName: p.projectId,
            projectKind: "git" as const,
          })),
        };
      },
    },
  };
  const engine = new AdeDebateEngine({
    paseo: paseo as never,
    store,
    settings: settingsWith() as never,
    notifications: notifications as never,
    projectPrefs: opts.prefs ?? null,
    ...(opts.exec ? { exec: opts.exec } : {}),
  });
  engines.push(engine);
  return { engine, store, dir };
}

function target(cwd: string, over: Partial<WorkspaceTargetInput> = {}): WorkspaceTargetInput {
  return {
    workspaceId: "wks_t",
    cwd,
    name: "wt",
    projectName: "proj",
    isGit: true,
    targetRole: "full",
    ...over,
  };
}

function runWith(targets: WorkspaceTargetInput[], over: Partial<AdeRun> = {}): AdeRun {
  return {
    id: "ade-test",
    targets,
    primaryWorkspaceId: targets[0]?.workspaceId,
    ...over,
  } as AdeRun;
}

describe("resolveMemoryProject", () => {
  it("uses the deferred project target rootPath (Paseo project root) first", async () => {
    const { engine } = await makeEngine({ projects: [] });
    const run = runWith([target("/tmp/wt")], {
      deferredProjects: {
        primaryProjectId: "prj_a",
        projectTargets: [
          { projectId: "prj_a", projectName: "A", rootPath: "/x/projects/TCI_CLM", isGit: true },
        ],
      },
    });
    const res = await engine.resolveMemoryProject(run);
    expect(res.projectId).toBe("prj_a");
    expect(res.projectRootPath).toBe("/x/projects/TCI_CLM");
  });

  it("matches paseo.projects.list by project id, then by deepest root containing the worktree cwd", async () => {
    const { engine } = await makeEngine({
      projects: [
        { projectId: "prj_outer", projectRootPath: "/x/projects" },
        { projectId: "prj_tci", projectRootPath: "/x/projects/TCI_CLM" },
      ],
    });
    const wt = "/x/projects/TCI_CLM/.ade-wt/run1";
    // No projectId anywhere: containment picks the deepest root, not the worktree.
    const byPath = await engine.resolveMemoryProject(runWith([target(wt)]));
    expect(byPath.projectRootPath).toBe("/x/projects/TCI_CLM");

    // projectId via proj: workspace id picks the project even outside its root.
    const byId = await engine.resolveMemoryProject(
      runWith([target("/elsewhere/wt", { workspaceId: "proj:prj_outer" })]),
    );
    expect(byId.projectId).toBe("prj_outer");
    expect(byId.projectRootPath).toBe("/x/projects");
  });

  it("falls back to project prefs rootPath, then git --git-common-dir parent", async () => {
    const dir = await makeTmpDir();
    const prefRoot = path.join(dir, "prefs-proj");
    const prefs = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await prefs.init();
    prefs.save({ projectId: "prj_p", projectName: "P", rootPath: prefRoot });

    const { engine } = await makeEngine({ projects: [], prefs });
    const viaPrefs = await engine.resolveMemoryProject(
      runWith([target(path.join(prefRoot, ".ade-wt"))], {
        deferredProjects: {
          primaryProjectId: "prj_p",
          projectTargets: [],
        },
      }),
    );
    expect(viaPrefs.projectRootPath).toBe(prefRoot);

    // No paseo project, no pref: git common dir of the worktree → main repo root.
    const gitCalls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      gitCalls.push(args);
      return { stdout: `${path.join(dir, "repo", ".git")}\n`, stderr: "" };
    };
    const { engine: engineGit } = await makeEngine({ projects: [], exec });
    const wt = path.join(dir, "repo", ".git", "worktrees", "wt1");
    const viaGit = await engineGit.resolveMemoryProject(runWith([target(wt)]));
    expect(viaGit.projectRootPath).toBe(path.join(dir, "repo"));
    expect(gitCalls[0]).toContain("--git-common-dir");
  });

  it("returns no projectRootPath when nothing identifies the project", async () => {
    const { engine } = await makeEngine({ projects: [] });
    const res = await engine.resolveMemoryProject(
      runWith([target("/tmp/random-wt", { isGit: false })]),
    );
    expect(res.projectId).toBeNull();
    expect(res.projectRootPath).toBeUndefined();
  });
});

describe("graph detection under the project root", () => {
  it("docs-reader surfaces the project-root graph once with the base-branch caveat", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "TCI_CLM");
    const worktree = path.join(projectRoot, ".ade-wt");
    await mkdir(path.join(projectRoot, "graphify-out"), { recursive: true });
    await writeFile(path.join(projectRoot, "graphify-out", "graph.json"), "{}", "utf8");
    await mkdir(worktree, { recursive: true });
    await writeFile(path.join(worktree, "README.md"), "# wt", "utf8");

    const res = await scanDocumentation({
      targets: [target(worktree)],
      projectRootPath: projectRoot,
      knowledgePaths: [],
      referenceUrls: [],
      maxFiles: 10,
      maxCharsPerFile: 2000,
      totalMaxChars: 10000,
    });
    const graphDocs = res.docs.filter((d) => d.label.includes("graphify knowledge graph"));
    expect(graphDocs).toHaveLength(1);
    expect(graphDocs[0]!.label).toContain("project root");
    expect(graphDocs[0]!.excerpt).toContain("base branch");
    expect(graphDocs[0]!.excerpt).toContain("worktree");
  });

  it("workspace profile counts the project-root graph when the worktree has none", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "TCI_CLM");
    const worktree = path.join(projectRoot, ".ade-wt");
    const graphPath = path.join(projectRoot, "graphify-out", "graph.json");
    await mkdir(path.dirname(graphPath), { recursive: true });
    await writeFile(graphPath, "{}", "utf8");
    await mkdir(worktree, { recursive: true });

    const profiles = new WorkspaceProfileStore(path.join(dir, "profiles.json"));
    await profiles.init();
    const profile = await profiles.recordRun(target(worktree), null, "run-1", projectRoot);
    await profiles.flush();
    expect(profile.hasGraphifyGraph).toBe(true);
    expect(profile.graphifyGraphPath).toBe(graphPath);
  });

  it("memory-registry probes the project root before other roots", async () => {
    const dir = await makeTmpDir();
    const projectRoot = path.join(dir, "TCI_CLM");
    const worktree = path.join(projectRoot, ".ade-wt");
    await mkdir(path.join(projectRoot, "graphify-out"), { recursive: true });
    await writeFile(path.join(projectRoot, "graphify-out", "manifest.json"), "{}", "utf8");
    await mkdir(worktree, { recursive: true });

    const prefs = new ProjectPrefsStore(path.join(dir, "prefs.json"));
    await prefs.init();
    const ctx = resolveProjectMemoryContext(
      prefs,
      {
        memoryEnabled: true,
        hindsightEnabled: true,
        hindsightUrl: "http://localhost:8888/mcp/memory/",
        graphifyEnabled: true,
        graphifyUrl: "http://localhost:8889/mcp",
        memoryScope: "all_roles",
      },
      { projectId: "prj_tci", rootPath: projectRoot },
    );
    expect("error" in ctx).toBe(false);
    if ("error" in ctx) return;
    expect(ctx.memory.projectRootPath).toBe(projectRoot);
    expect(ctx.rootDirs[0]).toBe(projectRoot);
  });
});
