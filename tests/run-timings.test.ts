import { describe, expect, it } from "vitest";
import {
  addDebateTurn,
  markDebate,
  markFirstCode,
  markPlanGate,
  markProof,
} from "../server/engine/run-timings";
import type { AdeRun } from "../shared/contracts";

const at = (time: string): string => `2026-12-25T${time}.000Z`;

// The helpers only read these fields, so a full run fixture would add noise.
const makeRun = (extra: Partial<AdeRun> = {}): AdeRun => ({ createdAt: at("09:00:00"), ...extra }) as AdeRun;

describe("timing windows", () => {
  it.each([
    ["debateMs", (r: AdeRun, open: boolean, now: string) => markDebate(r, open ? "started" : "finished", now)],
    ["planGateWaitMs", (r: AdeRun, open: boolean, now: string) => markPlanGate(r, open ? "requested" : "resolved", now)],
    ["proofWaitMs", (r: AdeRun, open: boolean, now: string) => markProof(r, open ? "started" : "finished", now)],
  ] as const)("%s accumulates and tolerates restarts, strays and bad input", (key, mark) => {
    const run = makeRun();
    mark(run, false, at("10:00:00"));
    mark(run, true, "not a date");
    expect(run.timings?.[key]).toBeUndefined();

    mark(run, true, at("10:00:00"));
    mark(run, false, "not a date");
    mark(run, false, at("10:01:00"));
    mark(run, false, at("10:09:00"));
    expect(run.timings?.[key]).toBe(60_000);

    mark(run, true, at("11:00:00"));
    mark(run, true, at("11:10:00"));
    mark(run, false, at("11:12:00"));
    expect(run.timings?.[key]).toBe(180_000);

    mark(run, true, at("12:00:00"));
    mark(run, false, at("11:00:00"));
    expect(run.timings?.[key]).toBe(180_000);
  });

  it("adds turns per role, never negative", () => {
    const run = makeRun();
    addDebateTurn(run, "proposer", at("10:00:00"), at("10:02:00"));
    addDebateTurn(run, "proposer", at("10:05:00"), at("10:06:00"));
    addDebateTurn(run, "critic", at("10:03:00"), at("10:02:00"));
    addDebateTurn(run, "synthesizer", "bad", at("10:02:00"));
    expect(run.timings).toEqual({ proposerMs: 180_000, criticMs: 0 });
  });
});

describe("markFirstCode", () => {
  it("summarises every phase once", () => {
    const run = makeRun({
      startedAt: at("10:00:00"),
      timings: { debateMs: 414_000, proposerMs: 240_000, criticMs: 168_000, planGateWaitMs: 132_000, proofWaitMs: 342_000 },
    });
    expect(markFirstCode(run, at("10:15:00"))).toBe(
      "Bắt đầu code sau 15,0 phút: phản biện 6,9 (Proposer 4,0; Critic 2,8), chờ duyệt 2,2, chứng minh AnTT 5,7.",
    );
    expect(run.timings).toMatchObject({ firstCodeStartedAt: at("10:15:00"), startToFirstCodeMs: 900_000 });
    expect(markFirstCode(run, at("10:20:00"))).toBeNull();
    expect(run.timings?.startToFirstCodeMs).toBe(900_000);
  });

  it("omits absent parts and falls back to createdAt", () => {
    expect(markFirstCode(makeRun(), at("09:01:30"))).toBe("Bắt đầu code sau 1,5 phút.");
    const run = makeRun({ timings: { debateMs: 60_000, synthesizerMs: 30_000 } });
    expect(markFirstCode(run, at("09:03:00"))).toBe("Bắt đầu code sau 3,0 phút: phản biện 1,0 (Synthesizer 0,5).");
  });

  it("ignores an unparseable time, so the next call still counts", () => {
    const run = makeRun();
    expect(markFirstCode(run, "bad")).toBeNull();
    expect(run.timings).toBeUndefined();
    expect(markFirstCode(run, at("08:00:00"))).toBe("Bắt đầu code sau 0,0 phút.");
  });
});
