/** The engine with one project directory, faked agents and faked test commands. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecFn } from "../../server/continuous-extras";
import { AdeDebateEngine } from "../../server/debate-engine";
import type { ImproveStore } from "../../server/improve/store";
import { AdeRunStore } from "../../server/store";
import type { AdeRun, RunConfig } from "../../shared/contracts";
import { type AdeSettings, adeSettingsSchema } from "../../shared/settings";
import { fakeCommands, type FakeJobOptions, fakeJobReply, type JobStep, stepOf } from "./fake-job";

export interface Turn {
  title: string;
  prompt: string;
  step: JobStep;
}

export interface JobEngineOptions extends Omit<FakeJobOptions, "onStep"> {
  settings?: Partial<AdeSettings>;
  /** Like `onStep` of the fake job, but also told where the code lives. */
  onStep?: (turn: Turn, appDir: string) => string | undefined | Promise<string | undefined>;
  onCommand?: (argv: readonly string[]) => string | undefined;
  /** Runs the engine's git commands (default: the real ones). */
  exec?: ExecFn;
  /** What ADE learned; without it the engine learns nothing. */
  improvements?: ImproveStore;
}

const MODES = [{ id: "plan", label: "Plan" }, { id: "auto", label: "Auto", isUnattended: true }];
const PROVIDER = { provider: "fake", enabled: true, status: "ready", label: "Fake", models: [{ provider: "fake", id: "m", label: "M", isDefault: true }], modes: MODES };

function fakePaseo(directory: string, answer: (title: string, prompt: string) => Promise<string>) {
  let created = 0;
  const agent = (title: string) => {
    created += 1;
    return {
      id: `agt_${created}`,
      run: async (prompt: string) => ({ status: "idle" as const, final: null, error: null, lastMessage: await answer(title, prompt) }),
      waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "" }),
      subscribe: () => () => {},
      refresh: async () => null,
      archive: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    };
  };
  const workspace = (id: string) => ({ id, directory, agents: { create: async ({ title }: { title?: string }) => agent(title ?? "agent") } });
  return {
    providers: {
      waitForReady: async () => ({ entries: [PROVIDER] }),
      snapshot: async () => ({ entries: [] }),
      listModels: async () => ({ models: [] }),
    },
    agents: { ref: (id: string) => agent(id), create: async ({ title }: { title?: string }) => agent(title ?? "agent") },
    projects: { list: async () => ({ projects: [{ projectId: "prj_app", projectRootPath: directory }] }) },
    workspaces: { ref: workspace, open: async () => workspace("wks_app") },
  };
}

export async function waitUntil<T>(read: () => T | null | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function jobEngine(options: JobEngineOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ade-job-"));
  const appDir = path.join(dir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "README.md"), "# App", "utf8");
  const store = new AdeRunStore(path.join(dir, "runs.json"));
  await store.init();
  const turns: Turn[] = [];
  const reply = fakeJobReply({ ...options, onStep: () => options.onStep?.(turns.at(-1)!, appDir) });
  const values = adeSettingsSchema.parse({ inboxFolderEnabled: false, ...options.settings });
  const commands = fakeCommands(options.onCommand);
  const engine = new AdeDebateEngine({
    job: commands,
    flowCacheRoot: path.join(dir, "flow-cache"),
    paseo: fakePaseo(appDir, (title, prompt) => {
      turns.push({ title, prompt, step: stepOf(prompt, title) });
      return reply(title, prompt);
    }) as never,
    store,
    settings: { read: async () => ({ status: "ready" as const, revision: "1", values }), subscribe: () => () => {} } as never,
    notifications: { send: async () => ({ status: "sent" as const }) } as never,
    ...(options.exec ? { exec: options.exec } : {}),
    improvements: options.improvements ?? null,
  });
  const target = { workspaceId: "wks_app", cwd: appDir, name: "main", projectName: "app", isGit: false, targetRole: "full" as const };
  return {
    dir,
    appDir,
    store,
    engine,
    commands,
    turns,
    target,
    start: async (config: Partial<RunConfig> = {}) =>
      (
        await engine.startRun({
          title: "Job",
          goal: "Goal",
          targets: [target],
          knowledgePaths: [],
          configOverrides: config,
        })
      ).id,
    waitFor: (id: string, accept: (run: AdeRun) => boolean, what: string) =>
      waitUntil(() => {
        const run = store.get(id);
        return run && accept(run) ? run : null;
      }, what),
    settled: (id: string, timeoutMs?: number) =>
      waitUntil(
        () => {
          const run = store.get(id);
          return run && ["completed", "failed", "canceled"].includes(run.status) ? run : null;
        },
        `the end of ${id}`,
        timeoutMs,
      ),
    close: async () => {
      engine.dispose();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.flush();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export type JobEngine = Awaited<ReturnType<typeof jobEngine>>;
