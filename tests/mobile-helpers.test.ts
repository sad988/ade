import { describe, expect, it } from "vitest";
import { hitSlopFor, isSwipe, MOBILE_CHIP_HEIGHT, MOBILE_MIN_TOUCH, SWIPE_COMMIT, swipeAction } from "../client/lib/mobile-helpers";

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

describe("swiping a row", () => {
  it("leaves presses and scrolling alone", () => {
    expect(isSwipe(6, 0)).toBe(false);
    expect(isSwipe(20, 18)).toBe(false);
    expect(isSwipe(-20, 5)).toBe(true);
    expect(isSwipe(20, -5)).toBe(true);
  });

  it("deletes to the left, archives to the right, and does nothing when let go early", () => {
    expect(swipeAction(-SWIPE_COMMIT)).toBe("delete");
    expect(swipeAction(SWIPE_COMMIT)).toBe("archive");
    expect(swipeAction(SWIPE_COMMIT - 1)).toBeNull();
    expect(swipeAction(1 - SWIPE_COMMIT)).toBeNull();
  });
});
