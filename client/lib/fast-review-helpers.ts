import type { AdeRun, FastReviewState } from "../../shared/contracts";
import { isTerminalRunStatus } from "./ade-helpers";

export interface FastReviewSummary {
  /** One line, e.g. "Review chung: đang sửa 3 vấn đề". */
  text: string;
  tone: "accent" | "success" | "warning";
  /** Listed under the line; only the problems left after the last confirmation. */
  issues: string[];
}

/** True while the whole-job review still has to give its verdict. */
export function isFastReviewOpen(review: Pick<FastReviewState, "status"> | undefined): boolean {
  return review?.status !== "approved" && review?.status !== "changes_requested";
}

/** What the run view says about the one review of a fast run; null before it starts. */
export function fastReviewSummary(run: Pick<AdeRun, "status" | "fastReview">): FastReviewSummary | null {
  const review = run.fastReview;
  if (!review) return null;
  const count = review.issues.length;
  const line = (text: string, tone: FastReviewSummary["tone"], issues: string[] = []) => ({
    text: `Review chung: ${text}`,
    tone,
    issues,
  });
  // A canceled or failed run keeps the last state, which nobody is working on any more.
  if (isTerminalRunStatus(run.status) && isFastReviewOpen(review)) return line("dừng khi chưa xong", "warning");
  switch (review.status) {
    case "reviewing":
      return line("đang review", "accent");
    case "fixing":
      return line(count > 0 ? `đang sửa ${count} vấn đề` : "đang sửa theo góp ý", "accent");
    case "confirming":
      return line("đang xác nhận", "accent");
    case "approved":
      return line("đã duyệt", "success");
    case "changes_requested":
      return line(count > 0 ? `còn ${count} vấn đề` : "chưa được duyệt", "warning", review.issues);
  }
}
