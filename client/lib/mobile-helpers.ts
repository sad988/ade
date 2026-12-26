/** Minimum touch target on compact screens. */
export const MOBILE_MIN_TOUCH = 44;

/** Visual height of a compact FilterChip; hitSlop tops it up to 44 px. */
export const MOBILE_CHIP_HEIGHT = 36;

/**
 * `hitSlop` value that grows a `visual` px touch target up to `target` px.
 * Returns 0 when the visual size already meets the target. Consumers must
 * keep at least `2 * result` px of gap between adjacent touchables so their
 * hit areas never overlap.
 */
export function hitSlopFor(visual: number, target: number = MOBILE_MIN_TOUCH): number {
  if (!Number.isFinite(visual) || visual >= target) return 0;
  return Math.ceil((target - visual) / 2);
}
