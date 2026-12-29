/** The numbers of a finished job, and whether a lesson made them better. No agent takes part in either. */
import type { AdeRun, ProjectPrefs } from "../../shared/contracts";
import type { FlowState } from "../../shared/flows";
import { IMPROVE_METRIC_LABELS, type ImproveMetric, type JobMeasure, type Lesson, projectCode } from "../../shared/improve";

const CONTRACT_REASONS = new Set(["Contract không làm được như đã viết", "Contract trái với luồng khác"]);
const FINAL_REASONS = new Set(["Test cuối lỗi", "Unit test sớm lỗi"]);
/** After these the flow waits for the person or for the rest of the job. */
const IDLE_EVENTS = ["Cần bạn trả lời", "Đợi test cuối"];
/** No single step of an agent takes longer, so a longer gap is a stop of the job or the machine. */
const LONGEST_STEP_MS = 60 * 60_000;

/** Minutes somebody worked on the flow, from its history. */
function workedMinutes({ history }: FlowState): number {
  let ms = 0;
  for (const [index, event] of history.entries()) {
    const next = history[index + 1];
    if (!next || IDLE_EVENTS.some((text) => event.text.includes(text))) continue;
    const gap = Date.parse(next.at) - Date.parse(event.at);
    if (gap > 0) ms += Math.min(gap, LONGEST_STEP_MS);
  }
  return ms / 60_000;
}

/** Undefined for a job that never locked a contract: there is nothing to compare. */
export function measureJob(run: AdeRun, project: string): JobMeasure | undefined {
  const flows = (run.flows?.flows ?? []).filter((flow) => flow.version > 0);
  if (flows.length === 0) return undefined;
  const returns = flows.flatMap((flow) => flow.sendBacks.filter(({ counts }) => counts).map(({ why }) => why));
  return {
    runId: run.id,
    title: run.title,
    project,
    at: run.updatedAt,
    flows: flows.length,
    sums: {
      minutes: Math.round(flows.reduce((sum, flow) => sum + workedMinutes(flow), 0) * 10) / 10,
      weak_tests: flows.filter(({ weakCaught }) => weakCaught > 0).length,
      contract_returns: returns.filter((why) => CONTRACT_REASONS.has(why)).length,
      final_failures: returns.filter((why) => FINAL_REASONS.has(why)).length,
    },
    returns: returns.length,
    lessons: (run.lessons ?? []).map(({ id }) => id),
  };
}

/** The code of the project a job ran on: the one the person gave it, else one made from the name. */
export function projectOf(run: AdeRun, prefs: readonly Pick<ProjectPrefs, "projectName" | "code">[]): string {
  const name = (run.targets[0] ?? run.deferredProjects?.projectTargets[0])?.projectName ?? "";
  return prefs.find((pref) => pref.projectName === name)?.code ?? projectCode(name);
}

export interface Pooled {
  value: number;
  jobs: number;
  flows: number;
}

/** One metric over several jobs; a job counts by the number of its flows. */
export function pooled(measures: readonly JobMeasure[], metric: ImproveMetric): Pooled {
  const flows = measures.reduce((sum, measure) => sum + measure.flows, 0);
  const total = measures.reduce((sum, measure) => sum + measure.sums[metric], 0);
  return { value: flows > 0 ? total / flows : 0, jobs: measures.length, flows };
}

export const RULES = {
  /** Lessons in use at the same time; more would only make the prompts long. */
  maxLessons: 10,
  /** Jobs a new lesson is compared with. */
  baselineJobs: 5,
  /** Fewer flows before the lesson are no basis for a comparison. */
  baselineFlows: 10,
  /** A lesson is judged once this many jobs and flows ran with it. */
  trialJobs: 3,
  trialFlows: 20,
  /** Kept when the metric falls to this part of what it was. */
  better: 0.9,
  /** Removed before the trial ends when it rises to this. */
  muchWorse: 1.5,
  muchWorseFlows: 10,
  /** Final failures may rise by this much per flow: less work must not cost accuracy. */
  finalFailureSlack: 0.05,
} as const;

/** What becomes of a lesson on trial, given the jobs that ran with it. */
export function judgeLesson(lesson: Lesson, measures: readonly JobMeasure[]): Pick<Lesson, "status" | "after" | "reason"> {
  const jobs = measures.filter(({ lessons }) => lessons.includes(lesson.id));
  if (jobs.length === 0) return { status: lesson.status };
  const after = pooled(jobs, lesson.metric);
  const name = IMPROVE_METRIC_LABELS[lesson.metric].toLowerCase();
  const { baseline } = lesson;
  if (after.flows >= RULES.muchWorseFlows) {
    if (after.value > baseline.value * RULES.muchWorse) return { status: "removed", after, reason: `Gỡ sớm vì ${name} tăng mạnh.` };
    if (pooled(jobs, "final_failures").value > baseline.finalFailures * RULES.muchWorse + RULES.finalFailureSlack) {
      return { status: "removed", after, reason: "Gỡ vì test cuối lỗi nhiều hơn trước." };
    }
  }
  if (after.jobs < RULES.trialJobs || after.flows < RULES.trialFlows) return { status: "trial", after };
  return after.value <= baseline.value * RULES.better
    ? { status: "kept", after, reason: `Giữ lại vì ${name} đã giảm.` }
    : { status: "removed", after, reason: `Gỡ vì ${name} không giảm đủ.` };
}
