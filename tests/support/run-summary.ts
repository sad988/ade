import type { AdeRunSummary } from "../../shared/contracts";

export const summary = (
  id: string,
  status: AdeRunSummary["status"],
  extra: Partial<AdeRunSummary> = {},
): AdeRunSummary => ({
  id,
  title: `title-${id}`,
  goal: `goal-${id}`,
  status,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
  targetCount: 1,
  targetNames: ["Demo/ws"],
  currentRound: 0,
  consensusReached: false,
  taskCount: 0,
  completedTaskCount: 0,
  hasPendingGate: false,
  ...extra,
});
