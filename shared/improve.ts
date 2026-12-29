/** ADE improving itself after each job: what is measured, what was learned and what became of it. */
import { z } from "zod";

/** What ADE tries to lower. Every number is per flow, so jobs of any size compare. */
export const ImproveMetricSchema = z.enum(["minutes", "weak_tests", "contract_returns", "final_failures"]);
export type ImproveMetric = z.infer<typeof ImproveMetricSchema>;

export const IMPROVE_METRIC_LABELS: Record<ImproveMetric, string> = {
  minutes: "Phút làm việc mỗi luồng",
  weak_tests: "Tỷ lệ luồng có test yếu",
  contract_returns: "Lần trả về vì contract, mỗi luồng",
  final_failures: "Lần trả về từ test cuối, mỗi luồng",
};

/** Numbers of one finished job, computed from what it recorded, never by an agent. */
export const JobMeasureSchema = z.object({
  runId: z.string(),
  title: z.string(),
  project: z.string(),
  at: z.string(),
  flows: z.number().int().positive(),
  /** Sums over the flows; divided by `flows` they are the metrics. */
  sums: z.record(ImproveMetricSchema, z.number().nonnegative()),
  /** Every counted send-back, for whether anything went wrong at all. */
  returns: z.number().int().nonnegative(),
  /** Lessons the agents of this job were told. */
  lessons: z.array(z.string()).default([]),
});
export type JobMeasure = z.infer<typeof JobMeasureSchema>;

export const LessonRoleSchema = z.enum(["proposer", "coder"]);
export type LessonRole = z.infer<typeof LessonRoleSchema>;

export const LessonSchema = z.object({
  id: z.string(),
  role: LessonRoleSchema,
  metric: ImproveMetricSchema,
  /** What the agents are told, in English like the rest of their prompts. */
  text: z.string(),
  /** The same for the person. */
  note: z.string(),
  runId: z.string(),
  project: z.string(),
  at: z.string(),
  /** The metric over the jobs before the lesson. */
  baseline: z.object({ value: z.number(), jobs: z.number().int(), flows: z.number().int(), finalFailures: z.number() }),
  status: z.enum(["trial", "kept", "removed"]),
  /** The metric over the jobs with the lesson, at the last look. */
  after: z.object({ value: z.number(), jobs: z.number().int(), flows: z.number().int() }).optional(),
  endedAt: z.string().optional(),
  reason: z.string().optional(),
});
export type Lesson = z.infer<typeof LessonSchema>;

/** A weakness only a change of ADE's code can remove. */
export const AdeChangeSchema = z.object({
  id: z.string(),
  title: z.string(),
  problem: z.string(),
  goal: z.string(),
  /** Jobs that showed it. ADE acts from MIN_EVIDENCE jobs on. */
  evidence: z.array(z.string()),
  at: z.string(),
  /** The job that changes ADE, once it was created. */
  jobId: z.string().optional(),
});
export type AdeChange = z.infer<typeof AdeChangeSchema>;

export const JobReviewSchema = z.object({
  runId: z.string(),
  title: z.string(),
  project: z.string(),
  at: z.string(),
  status: z.enum(["waiting", "reading", "done", "skipped", "failed"]),
  tries: z.number().int().nonnegative().default(0),
  /** What the agent found, or why it did not read the job. */
  text: z.string().default(""),
});
export type JobReview = z.infer<typeof JobReviewSchema>;

export const ImproveStateSchema = z.object({
  measures: z.array(JobMeasureSchema).default([]),
  lessons: z.array(LessonSchema).default([]),
  changes: z.array(AdeChangeSchema).default([]),
  reviews: z.array(JobReviewSchema).default([]),
});
export type ImproveState = z.infer<typeof ImproveStateSchema>;

/** The lessons a job was given when it started; they stay the same for all of it. */
export const RunLessonSchema = LessonSchema.pick({ id: true, role: true, text: true });
export type RunLesson = z.infer<typeof RunLessonSchema>;

export const PROJECT_CODE_MAX = 10;

/** The short name of a project, from its name: `Kho hàng` is `KHOHANG`. */
export function projectCode(name: string): string {
  const plain = name.normalize("NFD").replace(/\p{M}/gu, "").replace(/[đĐ]/g, "D").toUpperCase();
  return plain.replace(/[^A-Z0-9_-]/g, "").slice(0, PROJECT_CODE_MAX) || "DUAN";
}
