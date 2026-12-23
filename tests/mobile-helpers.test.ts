import { describe, expect, it } from "vitest";
import {
  bestContrastColor,
  contrastRatio,
  gateBadgeCount,
  hitSlopFor,
  MOBILE_CHIP_HEIGHT,
  MOBILE_MIN_TOUCH,
  MOBILE_NAV_ITEMS,
  relativeLuminance,
  showBottomNav,
} from "../client/lib/mobile-helpers";
import type { AdeRunSummary, QueueState } from "../shared/contracts";

function run(id: string, status: string, extra: Partial<AdeRunSummary> = {}): AdeRunSummary {
  return {
    id,
    status,
    priority: 5,
    queuedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: null,
    hasPendingGate: false,
    ...extra,
  } as AdeRunSummary;
}

const emptyQueue = {
  paused: false,
  consecutiveFailures: 0,
  maxActiveRuns: 6,
  activeRunIds: [],
  waitingRunIds: [],
  waitingOnDependencyRunIds: [],
  gateRunIds: [],
  engineReady: true,
} as QueueState;

describe("MOBILE_NAV_ITEMS", () => {
  it("lists the four prototype destinations in order", () => {
    expect(MOBILE_NAV_ITEMS.map((i) => i.id)).toEqual(["kanban", "runs", "queue", "config"]);
    expect(MOBILE_NAV_ITEMS.map((i) => i.label)).toEqual([
      "Kanban",
      "Lượt chạy",
      "Hàng đợi",
      "Cấu hình",
    ]);
  });
});

describe("showBottomNav", () => {
  it("shows on compact top-level views", () => {
    expect(showBottomNav({ compact: true, detailOrFormOpen: false })).toBe(true);
  });

  it("hides on desktop", () => {
    expect(showBottomNav({ compact: false, detailOrFormOpen: false })).toBe(false);
    expect(showBottomNav({ compact: false, detailOrFormOpen: true })).toBe(false);
  });

  it("hides while a run detail or the run form is open", () => {
    expect(showBottomNav({ compact: true, detailOrFormOpen: true })).toBe(false);
  });
});

describe("gateBadgeCount", () => {
  it("counts only runs waiting at an approval gate", () => {
    const runs = [
      run("a", "awaiting_plan_approval", { hasPendingGate: true }),
      run("b", "awaiting_final_approval", { hasPendingGate: true }),
      run("c", "awaiting_plan_approval", { hasPendingGate: false }), // decided, waiting for a slot
      run("d", "queued"),
      run("e", "executing"),
      run("f", "completed"),
    ];
    expect(gateBadgeCount(runs, emptyQueue)).toBe(2);
  });

  it("returns 0 with no runs or no queue state", () => {
    expect(gateBadgeCount([], null)).toBe(0);
    expect(gateBadgeCount([run("a", "queued")], null)).toBe(0);
  });
});

describe("hitSlopFor", () => {
  it("grows a sub-44px target symmetrically", () => {
    expect(hitSlopFor(MOBILE_CHIP_HEIGHT)).toBe(4); // (44-36)/2 = 4
    expect(hitSlopFor(36)).toBe(4);
    expect(hitSlopFor(30)).toBe(7);
  });

  it("returns 0 when the target already meets the minimum", () => {
    expect(hitSlopFor(MOBILE_MIN_TOUCH)).toBe(0);
    expect(hitSlopFor(48)).toBe(0);
    expect(hitSlopFor(44)).toBe(0);
  });

  it("returns 0 for non-finite or oversized input", () => {
    expect(hitSlopFor(Number.NaN)).toBe(0);
    expect(hitSlopFor(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("contrastRatio", () => {
  it("matches WCAG reference values", () => {
    expect(relativeLuminance("#000000")).toBeCloseTo(0, 5);
    expect(relativeLuminance("#ffffff")).toBeCloseTo(1, 5);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#777777")).toBeCloseTo(4.48, 2);
    // Order does not matter.
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it("parses rgb()/rgba() and 3-digit hex", () => {
    expect(contrastRatio("rgb(255,255,255)", "#000")).toBeCloseTo(21, 5);
    expect(contrastRatio("rgba(0,0,0,0.5)", "#ffffff")).toBeCloseTo(21, 5);
  });

  it("treats identical colors as ratio 1 and unparseable as black", () => {
    expect(contrastRatio("#336699", "#336699")).toBeCloseTo(1, 5);
    expect(contrastRatio("not-a-color", "#ffffff")).toBeCloseTo(21, 5);
  });
});

describe("bestContrastColor", () => {
  it("picks the candidate with the highest ratio", () => {
    // On a mid-light warning fill, near-black beats near-white.
    expect(bestContrastColor("#d0a470", ["#f5f2ec", "#181b1a"])).toBe("#181b1a");
    expect(bestContrastColor("#1c1408", ["#f5f2ec", "#181b1a"])).toBe("#f5f2ec");
  });

  it("falls back to the first candidate when the list is empty", () => {
    expect(bestContrastColor("#ffffff", [])).toBe("#000000");
  });
});
