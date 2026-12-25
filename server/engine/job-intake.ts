import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  type AdeRun,
  type IntakeSource,
  type JobFileFormat,
  type ProjectTargetInput,
  RUN_PRIORITY_DEFAULT,
  type RunIntake,
  type SubmitJobInput,
} from "../../shared/contracts";
import type { adeSettingsSchema } from "../../shared/settings";
import {
  mergeProjectTemplateJobConfig,
  projectPrefsGatePolicy,
  projectPrefsToRunConfig,
  resolveDocStrings,
  resolveEffectiveGatePolicy,
} from "../config-resolver";
import { resolveUserPath } from "../docs-reader";
import { type JobDependencyItem, resolveJobDependencies } from "../job-deps";
import { detectJobFormat, MAX_JOB_FILE_BYTES, parseJobFile } from "../jobs/job-import";
import type { JobTemplateStore } from "../jobs/job-templates";
import type { ProjectPrefsStore } from "../project-prefs";
import { gatePolicyConfig } from "../scheduler";
import type { AdeRunStore } from "../store";
import type { StartRunInput } from "./run-config";

/** A job as the intake channels hand it to the engine. */
export type JobSubmission = SubmitJobInput & { source: IntakeSource; inboxFile?: string; externalUrl?: string };

/** The dependency-resolution view of one submitted job. */
function jobDependencyItem(input: JobSubmission, label: string): JobDependencyItem {
  return {
    ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
    ...(input.externalUrl ? { externalId: input.externalUrl } : {}),
    ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    label,
  };
}

/**
 * Creation order for a batch: every row comes after the rows it depends on (in-batch edges only;
 * cycles were already rejected by resolveJobDependencies).
 */
function dependencyCreateOrder(rowDeps: readonly number[][]): number[] {
  const order: number[] = [];
  const state = new Array<number>(rowDeps.length).fill(0); // 0 unvisited, 1 done
  const visit = (i: number) => {
    if (state[i] === 1) return;
    state[i] = 1;
    for (const j of rowDeps[i] ?? []) visit(j);
    order.push(i);
  };
  for (let i = 0; i < rowDeps.length; i++) visit(i);
  return order;
}

/** A job list to import: a file path on this host, or its content. */
export interface ImportJobsInput {
  path?: string;
  content?: string;
  format?: JobFileFormat;
  projectId?: string;
  projectPath?: string;
  submittedBy?: string;
  sequential?: boolean;
}

/** Turns submitted jobs (UI, agent tool, inbox folder, file import) into queued runs. */
export class JobIntake {
  private readonly paseo: PaseoApi;
  private readonly store: AdeRunStore;
  private readonly settings: PluginSettings<typeof adeSettingsSchema>;
  private readonly projectPrefs: ProjectPrefsStore | null;
  private readonly jobTemplates: JobTemplateStore | null;
  private readonly startRun: (input: StartRunInput) => Promise<AdeRun>;

  constructor(deps: {
    paseo: PaseoApi;
    store: AdeRunStore;
    settings: PluginSettings<typeof adeSettingsSchema>;
    projectPrefs: ProjectPrefsStore | null;
    jobTemplates: JobTemplateStore | null;
    startRun: (input: StartRunInput) => Promise<AdeRun>;
  }) {
    this.paseo = deps.paseo;
    this.store = deps.store;
    this.settings = deps.settings;
    this.projectPrefs = deps.projectPrefs;
    this.jobTemplates = deps.jobTemplates;
    this.startRun = deps.startRun;
  }

  /**
   * Accept a job into the queue: resolve its Paseo project, apply the gate policy, and create a
   * queued run. The run's worktree workspace is created when it gets a scheduler slot.
   */
  async submitJob(input: JobSubmission): Promise<{
    run: AdeRun;
    deduplicated: boolean;
  }> {
    const prepared = await this.prepareJob(input);
    if (prepared.existing) return { run: prepared.existing, deduplicated: true };
    const deps = await resolveJobDependencies([jobDependencyItem(input, "job")], this.store);
    return { run: await prepared.create(deps[0]!.runIds), deduplicated: false };
  }

  /**
   * Queue several jobs at once (a job file). Every job is validated first; if any is invalid
   * nothing is queued and the error names each failing job.
   */
  async submitJobs(
    inputs: readonly (JobSubmission & { label?: string })[],
    opts: { sequential?: boolean } = {},
  ): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    if (inputs.length === 0) throw new Error("No jobs to queue.");
    const prepared: Awaited<ReturnType<JobIntake["prepareJob"]>>[] = [];
    const errors: string[] = [];
    for (const [i, input] of inputs.entries()) {
      try {
        prepared.push(await this.prepareJob(input));
      } catch (error) {
        errors.push(`${input.label ?? `job ${i + 1}`}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.slice(0, 10).join("; ") + (errors.length > 10 ? ` (+${errors.length - 10} more)` : ""));
    }
    // Ordered linked jobs: every dependsOn reference is resolved before anything is queued;
    // one bad reference rejects the whole batch.
    const resolved = await resolveJobDependencies(
      inputs.map((input, i) => jobDependencyItem(input, input.label ?? `job ${i + 1}`)),
      this.store,
      { sequential: opts.sequential === true },
    );
    // Create in dependency order so a row's in-batch predecessors already have run ids
    // (deduplicated rows resolve to the existing run).
    const order = dependencyCreateOrder(resolved.map((r) => r.rowDeps));
    const runIdByRow = new Array<string | undefined>(inputs.length);
    const runsByRow = new Array<AdeRun | undefined>(inputs.length);
    let deduplicated = 0;
    for (const i of order) {
      const p = prepared[i]!;
      let run: AdeRun;
      if (p.existing) {
        deduplicated += 1;
        run = p.existing;
      } else {
        const depRunIds = [
          ...resolved[i]!.runIds,
          ...resolved[i]!.rowDeps.map((j) => runIdByRow[j]!),
        ].filter((id, k, all) => all.indexOf(id) === k);
        run = await p.create(depRunIds.length > 0 ? depRunIds : undefined);
      }
      runIdByRow[i] = run.id;
      runsByRow[i] = run;
    }
    return { runs: runsByRow.map((r) => r!), deduplicated };
  }

  /**
   * ade.jobs.import: queue every job of a JSON / CSV / Markdown job list, given as a file path on
   * this host or as content. Rows without their own `project` go to `projectId` / `projectPath`, or
   * to the project that contains the file.
   */
  async importJobs(input: ImportJobsInput): Promise<{ runs: AdeRun[]; deduplicated: number }> {
    let content = input.content ?? "";
    let filePath: string | undefined;
    if (input.path?.trim()) {
      filePath = path.resolve(resolveUserPath(input.path.trim()));
      const st = await stat(filePath).catch(() => null);
      if (!st?.isFile()) throw new Error(`Job file not found: ${filePath}`);
      if (st.size > MAX_JOB_FILE_BYTES) throw new Error(`Job file is larger than ${MAX_JOB_FILE_BYTES} bytes.`);
      content = await readFile(filePath, "utf8");
    }
    const format = input.format ?? detectJobFormat(filePath, content);
    const parsed = parseJobFile(content, format);
    if (parsed.errors.length > 0) {
      throw new Error(`Not imported (${format}): ${parsed.errors.slice(0, 10).join("; ")}`);
    }
    const base = input.projectPath?.trim() || (filePath ? path.dirname(filePath) : undefined);
    if (!input.projectId && !base && parsed.jobs.some((j) => !j.project)) {
      throw new Error("Choose a project for the imported jobs (projectId or projectPath).");
    }
    const project = input.projectId ? await this.resolveProject({ projectId: input.projectId }) : null;
    const baseDir = project?.rootPath ?? (base ? resolveUserPath(base) : undefined);
    const sourceKey = filePath ?? project?.rootPath ?? baseDir ?? "content";
    return this.submitJobs(
      parsed.jobs.map((job) => {
        const projectPath = job.project ? path.resolve(baseDir ?? process.cwd(), resolveUserPath(job.project)) : undefined;
        return {
          label: `row ${job.row}`,
          ...(job.title ? { title: job.title } : {}),
          goal: job.goal,
          ...(projectPath ? { projectPath } : project ? { projectId: project.projectId } : { projectPath: baseDir! }),
          ...(job.priority !== undefined ? { priority: job.priority } : {}),
          ...(job.gatePolicy ? { gatePolicy: job.gatePolicy } : {}),
          ...(job.commitType ? { commitType: job.commitType } : {}),
          ...(job.template ? { template: job.template } : {}),
          ...(job.speedMode ? { configOverrides: { speedMode: job.speedMode } } : {}),
          knowledgePaths: [],
          referenceUrls: job.referenceUrls,
          submittedBy: job.submittedBy ?? input.submittedBy ?? (filePath ? path.basename(filePath) : "file import"),
          ...(job.id ? { dedupeKey: `job:${sourceKey}:${job.id}`, externalUrl: job.id } : {}),
          ...(job.dependsOn?.length ? { dependsOn: job.dependsOn } : {}),
          source: "file_import" as const,
        };
      }),
      { sequential: input.sequential === true },
    );
  }

  /** Validate a job and resolve everything it needs; `create()` then queues it. */
  private async prepareJob(input: JobSubmission): Promise<
    { existing: AdeRun; create?: undefined } | { existing?: undefined; create: (dependsOnRunIds?: string[]) => Promise<AdeRun> }
  > {
    const goal = input.goal.trim();
    if (!goal) throw new Error("Job goal must not be empty.");
    if (input.dedupeKey) {
      const existing = this.store
        .listUnfinished()
        .find((r) => r.intake?.dedupeKey === input.dedupeKey);
      if (existing) return { existing };
    }

    const project = await this.resolveProject({
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
    });

    const settingsState = await this.settings.read();
    const s = settingsState.status === "ready" ? settingsState.values : null;
    const template = input.template ? (this.jobTemplates?.resolve(input.template, project.projectId) ?? null) : null;
    if (input.template && !template) {
      throw new Error(`Job template "${input.template}" not found for project ${project.projectName}.`);
    }
    // Project prefs resolve by projectId first, then by rootPath (same fallback
    // as resolveProjectMemoryContext) so jobs against path-only projects still
    // inherit saved config.
    const saved =
      this.projectPrefs?.get(project.projectId) ??
      this.projectPrefs?.findByRootPath(project.rootPath) ??
      null;
    // Five-layer resolution (proofs/src/Gate.antt jobConfigProj / pickPolicy / cap-rank):
    // requested policy = job ?? template ?? project ?? intake default; every non-UI
    // source is clamped to intakeMaxGatePolicy.
    const gate = resolveEffectiveGatePolicy({
      source: input.source,
      job: input.gatePolicy ?? null,
      template: template?.gatePolicy ?? null,
      project: projectPrefsGatePolicy(saved) ?? null,
      globalDefault: s?.intakeDefaultGatePolicy ?? null,
      cap: s?.intakeMaxGatePolicy ?? null,
    });
    const requestedPolicy = gate.requested;
    const gatePolicy = gate.effective;
    const projectConfig = projectPrefsToRunConfig(saved);
    const commitType = input.commitType ?? template?.commitType;

    return {
      create: async (dependsOnRunIds?: string[]) => {
        const intake: RunIntake = {
          source: input.source,
          ...(input.submittedBy ? { submittedBy: input.submittedBy } : {}),
          priority: input.priority ?? template?.priority ?? RUN_PRIORITY_DEFAULT,
          gatePolicy,
          ...(template ? { templateId: template.id, templateName: template.name } : {}),
          ...(input.externalUrl ? { externalUrl: input.externalUrl } : {}),
          ...(commitType ? { commitType } : {}),
          queuedAt: new Date().toISOString(),
          ...(input.inboxFile ? { inboxFile: input.inboxFile } : {}),
          ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
          ...(dependsOnRunIds && dependsOnRunIds.length > 0 ? { dependsOnRunIds } : {}),
        };
        const fullGoal = template?.instructions.trim()
          ? `${goal}\n\n## Standing instructions (template "${template.name}")\n${template.instructions.trim()}`
          : goal;
        const run = await this.startRun({
          ...(input.title ? { title: input.title } : {}),
          goal: fullGoal,
          targets: [],
          projectTargets: [{ ...project, targetRole: "full" }],
          primaryProjectId: project.projectId,
          knowledgePaths: resolveDocStrings({
            project: saved?.knowledgePaths ?? [],
            template: template?.knowledgePaths ?? [],
            job: input.knowledgePaths,
          }),
          referenceUrls: resolveDocStrings({
            project: saved?.referenceUrls ?? [],
            template: template?.referenceUrls ?? [],
            job: input.referenceUrls,
          }),
          // Only the project layer is remembered on the project; template/job
          // doc strings are per-run and must not leak into saved prefs.
          persistDocStrings: {
            knowledgePaths: saved?.knowledgePaths,
            referenceUrls: saved?.referenceUrls,
          },
          ...(input.specSeed ? { specSeed: input.specSeed } : {}),
          // The gate policy owns the gate fields: project, template or job overrides
          // cannot turn a "manual" job into one without gates (or add timeouts that
          // auto-approve). Non-gate fields resolve job > template > project > global.
          configOverrides: {
            ...mergeProjectTemplateJobConfig({
              job: input.configOverrides,
              template: template?.configOverrides,
              project: projectConfig,
            }),
            ...gatePolicyConfig(gatePolicy),
          },
          intake,
          deferWorkspaces: true,
        });
        if (gatePolicy !== requestedPolicy) {
          this.store.appendLog(
            run.id,
            "warn",
            `Gate policy lowered from ${requestedPolicy} to ${gatePolicy}: jobs from ${input.source.replace(/_/g, " ")} are limited by the "most automatic gate policy for agent/file jobs" setting.`,
          );
        }
        return run;
      },
    };
  }

  /** Find the Paseo project by id, or the one whose root contains the given path (deepest root wins). */
  private async resolveProject(input: { projectId?: string; projectPath?: string }): Promise<ProjectTargetInput> {
    if (!input.projectId && !input.projectPath) {
      throw new Error("A job needs projectId or projectPath.");
    }
    const res = await this.paseo.projects.list();
    const projects = res.projects;
    let match: (typeof projects)[number] | undefined;
    if (input.projectId) {
      match = projects.find((p) => p.projectId === input.projectId);
    } else if (input.projectPath) {
      const target = path.resolve(resolveUserPath(input.projectPath));
      match = projects
        .filter((p) => {
          const root = path.resolve(p.projectRootPath);
          return target === root || target.startsWith(`${root}${path.sep}`);
        })
        .sort((a, b) => b.projectRootPath.length - a.projectRootPath.length)[0];
    }
    if (!match) {
      throw new Error(
        input.projectId
          ? `Paseo project ${input.projectId} not found.`
          : `No Paseo project contains ${input.projectPath}. Add the project in Paseo first.`,
      );
    }
    return {
      projectId: match.projectId,
      projectName: match.projectCustomName || match.projectDisplayName,
      rootPath: match.projectRootPath,
      isGit: match.projectKind === "git",
    };
  }
}
