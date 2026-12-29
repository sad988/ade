import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { type AdeRun, type ImproveView, type ProjectPrefs, RUN_PRIORITY_MIN } from "../../shared/contracts";
import { type AdeChange, ImproveMetricSchema, type JobReview, type RunLesson } from "../../shared/improve";
import type { adeSettingsSchema } from "../../shared/settings";
import type { ExecFn } from "../continuous-extras";
import { runTurnWithPermissionWait } from "../engine/agent-turn";
import type { JobSubmission } from "../engine/job-intake";
import { readSettingsValues } from "../engine/run-config";
import { resolveRoleLaunches } from "../provider-selector";
import { type AdeRunStore, TERMINAL_RUN_STATUSES } from "../store";
import { judgeLesson, measureJob, pooled, projectOf, RULES } from "./measure";
import { type Finding, followUpPrompt, lessonProblem, readFinding, readingPrompt } from "./reading";
import type { ImproveStore } from "./store";

/** Marks the agent that reads jobs, so the permission hook keeps it to reading. */
export const ROLE_KEY = "ade.role";
export const READER_ROLE = "improver";

const MAX_TRIES = 3;
/** How often an agent whose turn ended without an answer is told to go on. */
const MAX_FOLLOW_UPS = 4;
/** Jobs that must show a weakness before ADE changes its own code for it. */
const MIN_EVIDENCE = 2;
/** Finished changes the person has not merged yet; with this many ADE starts no other. */
const MAX_UNMERGED = 3;
/** A smooth job is read all the same when its flows took this much longer than before. */
const SLOW = 1.5;

export interface ImproverDeps {
  paseo: PaseoApi;
  runs: AdeRunStore;
  store: ImproveStore;
  settings: PluginSettings<typeof adeSettingsSchema>;
  exec: ExecFn;
  projects: () => ProjectPrefs[];
  submitJob: (input: JobSubmission) => Promise<{ run: AdeRun }>;
  isExhausted: (providerModel: string) => boolean;
}

const isOwnJob = (run: AdeRun): boolean => run.intake?.source === "self_improvement";
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the job on ADE's own code is told. */
const changeGoal = (change: AdeChange): string =>
  [
    change.goal,
    `## Why\n${change.problem}\nSeen in the ADE jobs ${change.evidence.join(", ")}.`,
    [
      "## Limits",
      "- The aim: ADE finishes jobs faster, wastes less work and makes fewer mistakes, in every project. Name no project in the code or the prompts.",
      "- Make no check, test or proof weaker, and leave server/improve as it is.",
      "- Cover the change with unit tests, and update docs/ and CHANGELOG.md where they describe what changes.",
      "- Do not push, merge or reload the plugin. The person does that after reading the result.",
    ].join("\n"),
  ].join("\n\n");

/** After each job: counts it, judges the lessons on trial, has an agent read it, and puts to use what the agent found. */
export class Improver {
  private readonly stopped = new AbortController();
  /** One job is read at a time. */
  private reading = false;

  constructor(private readonly deps: ImproverDeps) {}

  /** Counts stored jobs that are not counted yet and goes on with what a stop cut off. */
  async start(): Promise<void> {
    const { runs, store } = this.deps;
    const known = new Set(store.get().measures.map(({ runId }) => runId));
    const older = runs
      .listRuns()
      .filter((run) => TERMINAL_RUN_STATUSES.has(run.status) && !known.has(run.id))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    store.mutate((state) => {
      state.measures.push(...older.flatMap((run) => measureJob(run, this.projectOf(run)) ?? []));
      state.measures.sort((a, b) => a.at.localeCompare(b.at));
      for (const review of state.reviews) if (review.status === "reading") review.status = "waiting";
    });
    await this.work();
  }

  stop(): void {
    this.stopped.abort();
  }

  /** What the agents of a job that starts now are told. */
  async lessonsForNewJob(): Promise<RunLesson[]> {
    if (!(await this.enabled())) return [];
    return this.deps.store
      .get()
      .lessons.filter(({ status }) => status !== "removed")
      .map(({ id, role, text }) => ({ id, role, text }));
  }

  async jobFinished(runId: string): Promise<void> {
    const run = this.deps.runs.get(runId);
    if (!run || !TERMINAL_RUN_STATUSES.has(run.status)) return;
    const project = this.projectOf(run);
    const measure = measureJob(run, project);
    if (measure) {
      const enabled = await this.enabled();
      this.deps.store.mutate((state) => {
        const before = pooled(state.measures.filter((other) => other.runId !== runId).slice(-RULES.baselineJobs), "minutes");
        state.measures = [...state.measures.filter((other) => other.runId !== runId), measure];
        const now = new Date().toISOString();
        for (const lesson of state.lessons) {
          if (lesson.status !== "trial") continue;
          Object.assign(lesson, judgeLesson(lesson, state.measures));
          if ((lesson.status as string) !== "trial") lesson.endedAt = now;
        }
        if (!enabled || state.reviews.some((review) => review.runId === runId)) return;
        const smooth = measure.returns === 0 && measure.sums.weak_tests === 0 && (before.flows === 0 || measure.sums.minutes / measure.flows <= before.value * SLOW);
        const skipped = isOwnJob(run) ? "Job này sửa chính ADE nên không đọc." : smooth ? "Job chạy trơn, không có gì phải làm lại." : "";
        state.reviews.push({ runId, title: run.title, project, at: now, status: skipped ? "skipped" : "waiting", tries: 0, text: skipped });
      });
    }
    await this.work();
  }

  removeLesson(id: string): void {
    this.deps.store.mutate((state) => {
      const lesson = state.lessons.find((other) => other.id === id);
      if (!lesson || lesson.status === "removed") return;
      Object.assign(lesson, { status: "removed", endedAt: new Date().toISOString(), reason: "Bạn đã gỡ." });
    });
  }

  view(): ImproveView {
    const { runs, store } = this.deps;
    const { measures, lessons, changes, reviews } = store.get();
    const last = measures.slice(-RULES.baselineJobs);
    const earlier = measures.slice(-2 * RULES.baselineJobs, -RULES.baselineJobs);
    return {
      jobs: last.length,
      numbers: ImproveMetricSchema.options.map((metric) => ({
        metric,
        now: pooled(last, metric).value,
        before: earlier.length > 0 ? pooled(earlier, metric).value : null,
      })),
      lessons: lessons.reverse(),
      changes: changes.reverse().map((change) => {
        const jobStatus = change.jobId ? runs.get(change.jobId)?.status : undefined;
        return { ...change, ...(jobStatus ? { jobStatus } : {}) };
      }),
      reviews: reviews.reverse(),
    };
  }

  private projectOf(run: AdeRun): string {
    return projectOf(run, this.deps.projects());
  }

  private async enabled(): Promise<boolean> {
    return (await readSettingsValues(this.deps.settings))?.autoImprove === true;
  }

  /** Reads the waiting jobs, then starts a change of ADE when one is due. */
  private async work(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const tried = new Set<string>();
      while (!this.stopped.signal.aborted && (await this.enabled())) {
        const next = this.deps.store.get().reviews.find(({ status, runId }) => status === "waiting" && !tried.has(runId));
        if (!next) break;
        tried.add(next.runId);
        await this.read(next);
      }
      if (!this.stopped.signal.aborted && (await this.enabled())) await this.startChange();
    } catch (error) {
      console.error("[ADE] Improving ADE failed:", error);
    } finally {
      this.reading = false;
    }
  }

  private setReview(runId: string, change: Partial<JobReview>): void {
    this.deps.store.mutate((state) => {
      const review = state.reviews.find((other) => other.runId === runId);
      if (review) Object.assign(review, change);
    });
  }

  private async read({ runId, tries }: JobReview): Promise<void> {
    const { runs } = this.deps;
    const run = runs.get(runId);
    if (!run) return this.setReview(runId, { status: "skipped", text: "Job đã bị xóa trước khi đọc." });
    this.setReview(runId, { status: "reading", tries: tries + 1 });
    try {
      const reply = await this.ask(run);
      const finding = readFinding(reply);
      const refused = this.use(run, finding);
      this.setReview(runId, { status: "done", text: refused ? `${finding.summary} Không dùng bài học: ${refused}.` : finding.summary });
    } catch (error) {
      // A stopped plugin reads the job again when it starts.
      if (this.stopped.signal.aborted) return;
      console.error(`[ADE] Reading job ${runId} failed:`, error);
      // Tried again after the next job, for example when a model has quota again.
      this.setReview(runId, { status: tries + 1 < MAX_TRIES ? "waiting" : "failed", text: message(error) });
    }
  }

  private async ask(run: AdeRun): Promise<string> {
    const { paseo, runs, store, settings, isExhausted } = this.deps;
    const root = await this.adeRoot();
    if (!root) throw new Error("Không tìm thấy dự án ADE trong Paseo.");
    const values = await readSettingsValues(settings);
    const launches = await resolveRoleLaunches(
      paseo,
      {
        proposer: values?.proposerProvider ?? "auto",
        critic: values?.criticProvider ?? "auto",
        executor: values?.executorProvider ?? "auto",
        reviewer: values?.reviewerProvider ?? "auto",
      },
      { isExhausted },
    );
    // The agent works in the folder ADE itself runs from, so only a mode that cannot write will do.
    const launch = [launches.reviewer, launches.critic, launches.proposer].find(({ modeId }) => modeId === "plan");
    if (!launch) throw new Error("Không có model nào chạy được ở chế độ chỉ đọc.");
    await runs.flush();
    const agent = await paseo.agents.create({
      config: { provider: launch.providerModel, modeId: "plan" },
      cwd: root,
      title: `[ADE] Đọc job để cải tiến ADE: ${run.title}`.slice(0, 120),
      background: true,
      labels: { "ade/tools": "true", "ade/role": READER_ROLE },
      metadata: { [ROLE_KEY]: READER_ROLE },
    });
    try {
      const prompt = readingPrompt({ run, runFile: runs.runFilePath(run.id), state: store.get() });
      const turn = async (text: string) => (await runTurnWithPermissionWait(agent, text, this.stopped.signal, () => {})).text;
      let reply = await turn(prompt);
      for (let asked = 0; asked < MAX_FOLLOW_UPS; asked += 1) {
        const more = followUpPrompt(reply);
        if (!more) break;
        reply = await turn(more);
      }
      return reply;
    } finally {
      await Promise.resolve(agent.archive()).catch(() => {});
    }
  }

  /** Puts the finding to use at once; returns why the lesson was refused. */
  private use(run: AdeRun, { lesson, change }: Finding): string | null {
    let refused: string | null = null;
    const at = new Date().toISOString();
    const project = this.projectOf(run);
    const names = [...new Set(this.deps.runs.listRuns().flatMap(({ targets }) => targets.map(({ projectName }) => projectName)))];
    this.deps.store.mutate((state) => {
      if (lesson) {
        refused = lessonProblem(lesson, state, names);
        if (!refused) {
          const before = state.measures.slice(-RULES.baselineJobs);
          state.lessons.push({
            ...lesson,
            id: nextId("B", state.lessons),
            runId: run.id,
            project,
            at,
            baseline: { ...pooled(before, lesson.metric), finalFailures: pooled(before, "final_failures").value },
            status: "trial",
          });
        }
      }
      if (!change) return;
      const { same, evidence: named, ...rest } = change;
      const known = new Set(state.measures.map(({ runId }) => runId));
      const evidence = [run.id, ...named.filter((id) => known.has(id))];
      const earlier = same ? state.changes.find(({ id }) => id === same) : undefined;
      if (earlier?.jobId) return;
      if (earlier) Object.assign(earlier, rest, { evidence: [...new Set([...earlier.evidence, ...evidence])] });
      else state.changes.push({ ...rest, id: nextId("C", state.changes), evidence: [...new Set(evidence)], at });
    });
    return refused;
  }

  /** One job on ADE's own code at a time. It ends as a local branch; merging it stays with the person. */
  private async startChange(): Promise<void> {
    const { runs, store, submitJob } = this.deps;
    const due = store
      .get()
      .changes.filter(({ jobId, evidence }) => !jobId && evidence.length >= MIN_EVIDENCE)
      .sort((a, b) => b.evidence.length - a.evidence.length)[0];
    if (!due) return;
    const own = runs.listRuns().filter(isOwnJob);
    if (own.some(({ status }) => !TERMINAL_RUN_STATUSES.has(status))) return;
    const root = await this.adeRoot();
    if (!root || (await this.unmerged(own, root)) >= MAX_UNMERGED) return;
    const { run } = await submitJob({
      projectPath: root,
      title: due.title.slice(0, 120),
      goal: changeGoal(due),
      knowledgePaths: [],
      priority: RUN_PRIORITY_MIN,
      source: "self_improvement",
      submittedBy: "ADE",
      dedupeKey: `ade-improve-${due.id}`,
    });
    store.mutate((state) => {
      const change = state.changes.find(({ id }) => id === due.id);
      if (change) change.jobId = run.id;
    });
  }

  /** Results on a branch that the checkout of ADE does not hold yet. A branch the person deleted no longer counts. */
  private async unmerged(own: readonly AdeRun[], root: string): Promise<number> {
    let count = 0;
    for (const run of own) {
      const sha = run.status === "completed" ? run.delivery?.find(({ commitSha }) => commitSha)?.commitSha : undefined;
      if (!sha) continue;
      const git = (...args: string[]) => this.deps.exec("git", args, { cwd: root, timeoutMs: 15_000 }).then(({ stdout }) => stdout.trim(), () => null);
      const branches = await git("for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads");
      const merged = (await git("merge-base", "--is-ancestor", sha, "HEAD")) !== null;
      if (branches && !merged) count += 1;
    }
    return count;
  }

  /** The folder ADE is installed from, when Paseo has it as a project. */
  private async adeRoot(): Promise<string | null> {
    const { projects } = await this.deps.paseo.projects.list();
    for (const { projectRootPath } of projects) {
      const manifest = await readFile(path.join(projectRootPath, "paseo-plugin.json"), "utf8").catch(() => "");
      if (/"id"\s*:\s*"ade"/.test(manifest)) return projectRootPath;
    }
    return null;
  }
}

/** Ids keep rising when old entries are dropped. */
function nextId(prefix: string, items: readonly { id: string }[]): string {
  return `${prefix}${Math.max(0, ...items.map(({ id }) => Number(id.slice(prefix.length)) || 0)) + 1}`;
}
