import { rm } from "node:fs/promises";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  adeEventsSub,
  approveRunRpc,
  archiveRunRpc,
  cancelRunRpc,
  cleanupWorktreesRpc,
  createRunRpc,
  deleteProjectPrefsRpc,
  deleteRunRpc,
  continueRunRpc,
  directRunRpc,
  forumPostRpc,
  deleteJobTemplateRpc,
  gatesPreflightRpc,
  gatesSessionsListRpc,
  gatesSetupApplyRpc,
  gatesSetupRpc,
  getProjectConfigRpc,
  getQueueRpc,
  getRunRpc,
  listJobTemplatesRpc,
  saveJobTemplateRpc,
  listProjectPrefsRpc,
  listProvidersRpc,
  listRunsRpc,
  listWorkspaceProfilesRpc,
  loopPingRpc,
  improveViewRpc,
  modelStatsRpc,
  removeLessonRpc,
  projectMemoryEnsureRpc,
  projectMemoryStatusRpc,
  saveProjectPrefsRpc,
  reorderQueueRpc,
  scanDocsRpc,
  setQueuePausedRpc,
  setRunPriorityRpc,
  submitJobRpc,
  importJobsRpc,
  updateRunRpc,
} from "./shared/contracts";
import { adeSettings } from "./shared/settings";
import { AdeDebateEngine } from "./server/debate-engine";
import { mergeUniqueStrings, scanDocumentation } from "./server/docs-reader";
import { anttCacheDirForRun } from "./server/formal";
import { removeGateCacheForRun } from "./server/gates/quality-gates";
import { applySetupReport, runGatesPreflight, startGateSetup } from "./server/gates/gate-setup";
import { registerAdeHooks } from "./server/hooks";
import { ImproveStore } from "./server/improve/store";
import { JobTemplateStore } from "./server/jobs/job-templates";
import {
  ensureProjectMemory,
  memoryConfigEcho,
  resolveProjectMemoryContext,
} from "./server/memory-registry";
import { ProjectMemoryStatusStore } from "./server/memory-status-store";
import { flowStats, modelStats, pairStats, type FlowStat } from "./server/model-stats";
import { ProjectPrefsStore } from "./server/project-prefs";
import { discoverAvailableProviders, suggestRoleModels } from "./server/provider-selector";
import { AdeRunStore } from "./server/store";
import { WorkspaceProfileStore } from "./server/workspace-profiles";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(adeSettings);
  const store = new AdeRunStore();
  const workspaceProfiles = new WorkspaceProfileStore();
  const projectPrefs = new ProjectPrefsStore();
  const projectMemoryStatus = new ProjectMemoryStatusStore();
  const jobTemplates = new JobTemplateStore();
  const improvements = new ImproveStore();
  let engine: AdeDebateEngine | null = null;

  const initPromise = Promise.all([
    store.init(),
    workspaceProfiles.init(),
    projectPrefs.init(),
    projectMemoryStatus.init(),
    jobTemplates.init(),
    improvements.init(),
  ]).catch((err) => {
    console.error("[ADE] Store init error:", err);
  });

  let stopped = false;

  /**
   * The engine needs a Paseo connection, which plugins get from RPC and hook contexts. The first
   * one creates it; start() then resumes runs interrupted by a restart and starts the queue.
   */
  const ensureEngine = (paseo: PaseoApi): AdeDebateEngine => {
    if (!engine) {
      engine = new AdeDebateEngine({
        paseo,
        store,
        settings,
        notifications: server.notifications,
        workspaceProfiles,
        projectPrefs,
        jobTemplates,
        improvements,
        memoryStatus: projectMemoryStatus,
        machine: {},
      });
      const created = engine;
      void initPromise
        .then(() => (stopped ? undefined : created.start()))
        .catch((err) => console.error("[ADE] Engine start error:", err));
    }
    return engine;
  };

  const stopHooks = registerAdeHooks(server, {
    store,
    settings,
    notifications: server.notifications,
    intake: {
      onPaseo: (paseo) => {
        if (!stopped) ensureEngine(paseo);
      },
      submitJob: async (input, paseo) => {
        await initPromise;
        return ensureEngine(paseo).submitJob(input);
      },
      importJobs: async (input, paseo) => {
        await initPromise;
        return ensureEngine(paseo).importJobs(input);
      },
      queueState: () => engine?.getQueueState() ?? null,
    },
  });

  server.handle(listProvidersRpc, async (_input, { paseo }) => {
    const providers = await discoverAvailableProviders(paseo);
    const suggestions = suggestRoleModels(providers);
    const exhausted = engine?.exhaustedOf(providers.map((provider) => provider.id)) ?? [];
    return { providers, suggestions, exhausted };
  });

  server.handle(modelStatsRpc, async () => {
    await initPromise;
    // Only the jobs still held in memory: older ones sit in the archive and are not counted.
    const stats: FlowStat[] = [];
    store.forEachRun((run) => {
      for (const stat of flowStats(run)) stats.push(stat);
    });
    return { rows: modelStats(stats), pairs: pairStats(stats) };
  });

  server.handle(improveViewRpc, async (_input, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).improver!.view();
  });

  server.handle(removeLessonRpc, async ({ id }, { paseo }) => {
    await initPromise;
    const { improver } = ensureEngine(paseo);
    improver!.removeLesson(id);
    return improver!.view();
  });

  server.handle(listProjectPrefsRpc, async () => {
    await initPromise;
    return { prefs: projectPrefs.list() };
  });

  server.handle(saveProjectPrefsRpc, async (input) => {
    await initPromise;
    const pref = projectPrefs.save(input);
    return { pref };
  });

  server.handle(deleteProjectPrefsRpc, async ({ projectId }) => {
    await initPromise;
    return { deleted: projectPrefs.delete(projectId) };
  });

  server.handle(getProjectConfigRpc, async (input) => {
    await initPromise;
    const config = input.projectId
      ? projectPrefs.get(input.projectId)
      : projectPrefs.findByRootPath(input.rootPath!);
    return { config };
  });

  const readAdeSettings = async () => {
    const state = await settings.read();
    return state.status === "ready" ? state.values : null;
  };

  server.handle(projectMemoryStatusRpc, async (input) => {
    await initPromise;
    const s = await readAdeSettings();
    const ctx = resolveProjectMemoryContext(projectPrefs, s, input);
    if ("error" in ctx) throw new Error(ctx.error);
    return {
      status: projectMemoryStatus.get(ctx.projectId),
      memory: memoryConfigEcho(ctx.memory),
    };
  });

  server.handle(projectMemoryEnsureRpc, async (input) => {
    await initPromise;
    const s = await readAdeSettings();
    const result = await ensureProjectMemory(
      { prefs: projectPrefs, statusStore: projectMemoryStatus },
      s,
      input,
    );
    if ("error" in result) throw new Error(result.error);
    return result;
  });

  server.handle(scanDocsRpc, async (input) => {
    const state = await settings.read();
    const s = state.status === "ready" ? state.values : null;
    const knowledgePaths = mergeUniqueStrings(
      s?.knowledgePaths ?? [],
      input.knowledgePaths,
    );
    const res = await scanDocumentation({
      targets: input.targets,
      knowledgePaths,
    });
    return {
      docs: res.docs,
      totalChars: res.totalChars,
    };
  });

  server.handle(listWorkspaceProfilesRpc, async () => {
    await initPromise;
    return { profiles: workspaceProfiles.list() };
  });

  server.handle(listRunsRpc, async (_input, { paseo }) => {
    await initPromise;
    ensureEngine(paseo);
    return { runs: store.listSummaries() };
  });

  server.handle(getRunRpc, async ({ runId }, { paseo }) => {
    await initPromise;
    ensureEngine(paseo);
    // Runs past the live-history limit are read from the archive folder (lineage links).
    return { run: store.get(runId) ?? (await store.getArchived(runId)) };
  });

  server.handle(getQueueRpc, async (_input, { paseo }) => {
    await initPromise;
    return { queue: ensureEngine(paseo).getQueueState() };
  });

  // Lightweight liveness probe for the UI header and local scripts; bootstraps
  // the engine like every other run RPC (the 24/7 wake uses ade_job_status).
  server.handle(loopPingRpc, async (_input, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).loopPing();
  });

  server.handle(setQueuePausedRpc, async ({ paused, reason }, { paseo }) => {
    await initPromise;
    return { queue: ensureEngine(paseo).setQueuePaused(paused, reason) };
  });

  server.handle(setRunPriorityRpc, async ({ runId, priority }, { paseo }) => {
    await initPromise;
    return { run: ensureEngine(paseo).setRunPriority(runId, priority) };
  });

  server.handle(reorderQueueRpc, async ({ runId, targetRunId, position }, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).reorderQueue(runId, targetRunId, position);
  });

  server.handle(listJobTemplatesRpc, async ({ projectId }) => {
    await initPromise;
    return { templates: jobTemplates.list(projectId) };
  });

  server.handle(saveJobTemplateRpc, async (input) => {
    await initPromise;
    return { template: jobTemplates.save(input) };
  });

  server.handle(deleteJobTemplateRpc, async ({ id }) => {
    await initPromise;
    return { deleted: jobTemplates.delete(id) };
  });

  server.handle(submitJobRpc, async (input, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).submitJob(input);
  });

  server.handle(importJobsRpc, async (input, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).importJobs(input);
  });

  server.handle(createRunRpc, async (input, { paseo }) => {
    await initPromise;
    const run = await ensureEngine(paseo).startRun(input);
    return { run };
  });

  server.handle(updateRunRpc, async (input, { paseo }) => {
    await initPromise;
    const run = await ensureEngine(paseo).updateRun(input);
    return { run };
  });

  server.handle(approveRunRpc, async (input, { paseo }) => {
    await initPromise;
    const run = ensureEngine(paseo).resolveApproval(input);
    return { run };
  });

  server.handle(cancelRunRpc, async ({ runId, expectedStatus }, { paseo }) => {
    await initPromise;
    const run = ensureEngine(paseo).cancelRun(runId, expectedStatus);
    return { run };
  });

  server.handle(deleteRunRpc, async ({ runId }) => {
    await initPromise;
    engine?.cancelRun(runId);
    const deleted = store.delete(runId);
    if (deleted) {
      // The run's private AnTT and gate caches are useless (and must not be reused) once the run is gone.
      await rm(anttCacheDirForRun(runId), { recursive: true, force: true }).catch(() => {});
      await removeGateCacheForRun(runId).catch(() => {});
    }
    return { deleted };
  });

  server.handle(archiveRunRpc, async ({ runId, archived }) => {
    await initPromise;
    return { run: store.setPutAway(runId, archived) };
  });

  server.handle(cleanupWorktreesRpc, async ({ runId, force }, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).cleanupWorktrees(runId, force);
  });

  server.handle(gatesPreflightRpc, async () => {
    await initPromise;
    const state = await settings.read();
    const s = state.status === "ready" ? state.values : null;
    return runGatesPreflight({ settings: s });
  });

  server.handle(gatesSessionsListRpc, async () => {
    await initPromise;
    return { sessions: store.listSetupSessions() };
  });

  server.handle(gatesSetupRpc, async (input, { paseo }) => {
    await initPromise;
    const state = await settings.read();
    const values = state.status === "ready" ? state.values : null;
    const session = await startGateSetup(
      { paseo, store, settingsValues: values, notifications: server.notifications },
      input,
    );
    return { session };
  });

  server.handle(gatesSetupApplyRpc, async ({ sessionId }) => {
    await initPromise;
    const state = await settings.read();
    const values = state.status === "ready" ? state.values : null;
    if (!values) {
      const session = store.getSetupSession(sessionId);
      if (!session) throw new Error(`Unknown setup session ${sessionId}`);
      return { session, applied: false, reason: "ade-config settings are unavailable" };
    }
    const res = await applySetupReport({
      store,
      sessionId,
      confirmed: true,
      settingsValues: values,
    });
    return {
      session: res.session,
      applied: res.applied,
      ...(res.reason ? { reason: res.reason } : {}),
    };
  });

  server.handle(directRunRpc, async (input, { paseo }) => {
    await initPromise;
    return { run: ensureEngine(paseo).directRun(input) };
  });

  server.handle(continueRunRpc, async ({ runId }, { paseo }) => {
    await initPromise;
    return { run: ensureEngine(paseo).continueRun(runId) };
  });

  server.handle(forumPostRpc, async (input, { paseo }) => {
    await initPromise;
    const post = ensureEngine(paseo).postHumanReply(input);
    return { post };
  });

  server.handle(adeEventsSub, async (input, { push, signal }) => {
    await initPromise;
    if (signal.aborted) return () => {};
    if (!input.runId && engine) {
      await push({ type: "queue_updated", queue: engine.getQueueState() });
    }

    if (input.runId) {
      const current = store.get(input.runId);
      if (current) {
        await push({ type: "run_updated", run: current });
      }
    } else {
      await push({ type: "runs_updated", runs: store.listSummaries() });
    }

    const unsub = store.subscribe((event) => {
      if (signal.aborted) return;
      if (input.runId && event.type === "run_updated" && event.run.id !== input.runId) {
        return;
      }
      if (input.runId && event.type === "queue_updated") return;
      void push(event).catch(() => {});
    });

    return () => {
      unsub();
    };
  });

  return async () => {
    stopped = true;
    stopHooks();
    engine?.dispose();
    engine = null;
    await store.flush();
    await workspaceProfiles.flush();
    await projectPrefs.flush();
    await projectMemoryStatus.flush();
    await jobTemplates.flush();
    await improvements.flush();
  };
}
