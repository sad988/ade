import type { ImproveView } from "../../shared/contracts";
import { IMPROVE_METRIC_LABELS, type ImproveMetric, type JobReview, type Lesson, type LessonRole } from "../../shared/improve";

const number = (value: number, digits: number): string => value.toFixed(digits).replace(".", ",");

export const metricText = (metric: ImproveMetric, value: number): string =>
  metric === "weak_tests" ? `${Math.round(value * 100)}%` : number(value, metric === "minutes" ? 0 : 2);

/** The share a number changed by. Lower is better for every metric. */
export function changeText(now: number, before: number | null): { text: string; better: boolean | null } {
  if (before === null) return { text: "chưa có job trước để so", better: null };
  if (before === 0) return now === 0 ? { text: "không đổi", better: null } : { text: "trước đó là 0", better: false };
  const percent = Math.round(((now - before) / before) * 100);
  if (percent === 0) return { text: "không đổi", better: null };
  return { text: `${percent < 0 ? "giảm" : "tăng"} ${Math.abs(percent)}%`, better: percent < 0 };
}

const ROLE_LABELS: Record<LessonRole, string> = { proposer: "Đề xuất", coder: "Viết code" };
const LESSON_STATUS: Record<Lesson["status"], string> = { trial: "đang thử", kept: "giữ lại", removed: "đã gỡ" };

export function lessonText({ id, role, project, status, metric, baseline, after, reason }: Lesson): string {
  const effect = after
    ? `${metricText(metric, baseline.value)} → ${metricText(metric, after.value)} sau ${after.jobs} job`
    : `đang là ${metricText(metric, baseline.value)}, chưa có job nào chạy xong với bài học này`;
  return [`${id} · ${ROLE_LABELS[role]} · từ ${project} · ${LESSON_STATUS[status]}`, `${IMPROVE_METRIC_LABELS[metric]}: ${effect}`, reason].filter(Boolean).join("\n");
}

const JOB_STATUS: Partial<Record<NonNullable<ImproveView["changes"][number]["jobStatus"]>, string>> = {
  completed: "đã xong, chờ bạn gộp nhánh nếu chưa gộp",
  failed: "job bị lỗi",
  canceled: "job đã hủy",
  queued: "job đang chờ",
};

export function adeChangeText({ evidence, jobId, jobStatus }: ImproveView["changes"][number]): string {
  if (!jobId) return evidence.length < 2 ? "Mới thấy ở 1 job, chờ gặp lại rồi mới sửa" : `Thấy ở ${evidence.length} job, chờ đến lượt sửa`;
  if (!jobStatus) return "Job sửa không còn trong danh sách";
  return `Thấy ở ${evidence.length} job, ${JOB_STATUS[jobStatus] ?? "job đang chạy"}`;
}

export const REVIEW_STATUS: Record<JobReview["status"], string> = {
  waiting: "Chờ đọc",
  reading: "Đang đọc",
  done: "Đã đọc",
  skipped: "Bỏ qua",
  failed: "Không đọc được",
};
