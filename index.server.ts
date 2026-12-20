import { rm } from "node:fs/promises";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  adeEventsSub,
  approveRunRpc,
  cancelRunRpc,
  cleanupWorktreesRpc,
  createRunRpc,
  deleteRunRpc,
  forumPostRpc,
  getRunRpc,
  listProjectPrefsRpc,
  listProvidersRpc,
  listRunsRpc,
  listWorkspaceProfilesRpc,
  saveProjectPrefsRpc,
  scanDocsRpc,
  updateRunRpc,
} from "./shared/contracts";
import { adeSettings } from "./shared/settings";
import { AdeDebateEngine } from "./server/debate-engine";
import { mergeUniqueStrings, scanDocumentation } from "./server/docs-reader";
import { anttCacheDirForRun } from "./server/formal";
import { registerAdeHooks } from "./server/hooks";
import { ProjectPrefsStore } from "./server/project-prefs";
import { discoverAvailableProviders, suggestRoleModels } from "./server/provider-selector";
import { AdeRunStore } from "./server/store";
import { WorkspaceProfileStore } from "./server/workspace-profiles";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(adeSettings);
  const store = new AdeRunStore();
  const workspaceProfiles = new WorkspaceProfileStore();
  const projectPrefs = new ProjectPrefsStore();
  let engine: AdeDebateEngine | null = null;

  const initPromise = Promise.all([
    store.init(),
    workspaceProfiles.init(),
    projectPrefs.init(),
  ]).catch((err) => {
    console.error("[ADE] Store init error:", err);
  });

  const ensureEngine = (paseo: PaseoApi): AdeDebateEngine => {
    if (!engine) {
      engine = new AdeDebateEngine({
        paseo,
        store,
        settings,
        notifications: server.notifications,
        workspaceProfiles,
        projectPrefs,
      });
    }
    return engine;
  };

  const stopHooks = registerAdeHooks(server, { store, settings });

  server.handle(listProvidersRpc, async (_input, { paseo }) => {
    const providers = await discoverAvailableProviders(paseo);
    const suggestions = suggestRoleModels(providers);
    return { providers, suggestions };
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
      referenceUrls: input.referenceUrls,
      maxFiles: input.docMaxFiles ?? s?.docMaxFiles ?? 25,
      maxCharsPerFile: input.docMaxCharsPerFile ?? s?.docMaxCharsPerFile ?? 12000,
      totalMaxChars: input.docTotalMaxChars ?? s?.docTotalMaxChars ?? 60000,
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

  server.handle(listRunsRpc, async () => {
    await initPromise;
    return { runs: store.listSummaries() };
  });

  server.handle(getRunRpc, async ({ runId }) => {
    await initPromise;
    return { run: store.get(runId) };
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

  server.handle(cancelRunRpc, async ({ runId }, { paseo }) => {
    await initPromise;
    const run = ensureEngine(paseo).cancelRun(runId);
    return { run };
  });

  server.handle(deleteRunRpc, async ({ runId }) => {
    await initPromise;
    engine?.cancelRun(runId);
    const deleted = store.delete(runId);
    if (deleted) {
      // The run's private AnTT cache is useless (and must not be reused) once the run is gone.
      await rm(anttCacheDirForRun(runId), { recursive: true, force: true }).catch(() => {});
    }
    return { deleted };
  });

  server.handle(cleanupWorktreesRpc, async ({ runId, force }, { paseo }) => {
    await initPromise;
    return ensureEngine(paseo).cleanupWorktrees(runId, force);
  });

  server.handle(forumPostRpc, async (input, { paseo }) => {
    await initPromise;
    const post = ensureEngine(paseo).postHumanReply(input);
    return { post };
  });

  server.handle(adeEventsSub, async (input, { push, signal }) => {
    await initPromise;
    if (signal.aborted) return () => {};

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
      void push(event).catch(() => {});
    });

    return () => {
      unsub();
    };
  });

  return async () => {
    stopHooks();
    engine?.dispose();
    engine = null;
    await store.flush();
    await workspaceProfiles.flush();
    await projectPrefs.flush();
  };
}
