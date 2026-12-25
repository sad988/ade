import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotifications, PluginSettings } from "@getpaseo/plugin/server";
import type { AdeRun } from "../../shared/contracts";
import type { adeSettingsSchema } from "../../shared/settings";
import { resolveUserPath } from "../docs-reader";
import { inboxDestination, listInboxFiles, moveInboxFileTo, readInboxJobs } from "../jobs/inbox";
import type { ProjectPrefsStore } from "../project-prefs";
import type { AdeRunStore } from "../store";
import type { JobIntake } from "./job-intake";
import { readSettingsValues } from "./run-config";

/** Watches the `.ade/inbox/` folder of every known project and queues the job files it finds. */
export class InboxPoller {
  private readonly paseo: PaseoApi;
  private readonly store: AdeRunStore;
  private readonly settings: PluginSettings<typeof adeSettingsSchema>;
  private readonly notifications: PluginNotifications;
  private readonly projectPrefs: ProjectPrefsStore | null;
  private readonly intake: JobIntake;
  private inboxPolling = false;
  private stopped = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollWake: (() => void) | null = null;

  constructor(deps: {
    paseo: PaseoApi;
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    notifications: PluginNotifications;
    projectPrefs: ProjectPrefsStore | null;
    intake: JobIntake;
  }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
    this.settings = deps.settings;
    this.notifications = deps.notifications;
    this.projectPrefs = deps.projectPrefs;
    this.intake = deps.intake;
  }

  /** Stop polling; a poll in progress ends before its next file. */
  dispose(): void {
    this.stopped = true;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pollWake?.();
    this.pollWake = null;
  }

  /** Poll inbox folders until the engine stops. */
  async pollInboxLoop(): Promise<void> {
    while (!this.stopped) {
      const values = await readSettingsValues(this.settings).catch(() => null);
      if (values?.inboxFolderEnabled !== false) {
        await this.pollInboxOnce().catch((err) => console.error("[ADE] Inbox poll error:", err));
      }
      const seconds = values?.inboxPollSeconds ?? 30;
      await new Promise<void>((resolve) => {
        this.pollTimer = setTimeout(() => {
          this.pollTimer = null;
          this.pollWake = null;
          resolve();
        }, seconds * 1000);
        this.pollWake = resolve;
      });
    }
  }

  /** Pick up every ready file in `<project>/.ade/inbox/` of each Paseo project (and extra roots). */
  async pollInboxOnce(): Promise<{ queued: string[]; failed: string[] }> {
    const queued: string[] = [];
    const failed: string[] = [];
    if (this.inboxPolling) return { queued, failed };
    this.inboxPolling = true;
    try {
      const values = await readSettingsValues(this.settings);
      const roots = new Set<string>(values?.inboxProjectRoots.map((r) => resolveUserPath(r)) ?? []);
      for (const pref of this.projectPrefs?.list() ?? []) roots.add(pref.rootPath);
      try {
        const res = await this.paseo.projects.list();
        for (const p of res.projects) roots.add(p.projectRootPath);
      } catch {
        // Paseo unavailable: poll the roots we know.
      }
      const entries = await listInboxFiles(Array.from(roots));
      for (const entry of entries) {
        if (this.stopped) break;
        let queuedRuns: AdeRun[];
        let deduplicated: number;
        // Where the file will live once picked up; recorded on the runs before the move so a
        // fast-failing run still finds it for its result file.
        const dest = inboxDestination(entry.file, "processed");
        try {
          const jobs = await readInboxJobs(entry);
          ({ runs: queuedRuns, deduplicated } = await this.intake.submitJobs(
            jobs.map((job) => ({
              label: `row ${job.row}`,
              ...(job.title ? { title: job.title } : {}),
              goal: job.goal,
              projectPath: job.projectPath,
              ...(job.priority !== undefined ? { priority: job.priority } : {}),
              ...(job.commitType ? { commitType: job.commitType } : {}),
              ...(job.template ? { template: job.template } : {}),
              ...(job.integrationTests !== undefined ? { configOverrides: { integrationTests: job.integrationTests } } : {}),
              knowledgePaths: [],
              submittedBy: job.submittedBy ?? "inbox folder",
              dedupeKey: job.dedupeKey,
              ...(job.ref ? { externalUrl: job.ref } : {}),
              ...(job.dependsOn?.length ? { dependsOn: job.dependsOn } : {}),
              source: "inbox_folder" as const,
              inboxFile: dest,
            })),
          ));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failed.push(entry.file);
          await moveInboxFileTo(entry.file, inboxDestination(entry.file, "failed"), `not queued: ${message}`).catch(() => {});
          void this.notifications
            .send({ title: "ADE: file inbox bị từ chối", body: `${entry.file}: ${message}`.slice(0, 200), key: `ade-inbox-${entry.file}` })
            .catch(() => {});
          continue;
        }
        // The job must be on disk before its file leaves the inbox (a crash in between would lose it).
        await this.store.flush();
        queued.push(...queuedRuns.map((r) => r.id));
        try {
          await moveInboxFileTo(
            entry.file,
            dest,
            `queued ${queuedRuns.length} job(s): ${queuedRuns.map((r) => r.id).join(", ")}${deduplicated ? ` (${deduplicated} already queued)` : ""}`,
          );
        } catch (error) {
          // Queued, but the file stayed in the inbox: the next poll dedupes it while the runs are unfinished.
          for (const r of queuedRuns) {
            this.store.appendLog(
              r.id,
              "warn",
              `Queued from ${entry.file} but could not move the file to processed/: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
    } finally {
      this.inboxPolling = false;
    }
    return { queued, failed };
  }
}
