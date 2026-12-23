import type { AdeRunSummary, QueueState } from "../../shared/contracts";
import { queueSections } from "./queue-helpers";

/**
 * Pure helpers for the compact (phone-width) ADE UI. The prototype
 * `.artifacts/prototypes/ade-mobile-v1.html` is the visual source; these
 * helpers hold the logic that must stay testable without rendering.
 */

/** Bottom navigation destinations, in display order (prototype `.nav`). */
export type MobileNavId = "kanban" | "runs" | "queue" | "config";

export const MOBILE_NAV_ITEMS: readonly { id: MobileNavId; label: string; icon: string }[] = [
  { id: "kanban", label: "Kanban", icon: "Kanban" },
  { id: "runs", label: "Lượt chạy", icon: "Play" },
  { id: "queue", label: "Hàng đợi", icon: "ListFilter" },
  { id: "config", label: "Cấu hình", icon: "Settings" },
];

/** Minimum touch target on compact screens (prototype: 44 px). */
export const MOBILE_MIN_TOUCH = 44;

/** Visual height of a compact FilterChip; hitSlop tops it up to 44 px. */
export const MOBILE_CHIP_HEIGHT = 36;

/**
 * Whether the compact bottom navigation bar is visible. It is shown on every
 * top-level view and hidden while a run detail or the new/edit-run form is
 * open (those are full-screen surfaces in the prototype).
 */
export function showBottomNav(input: {
  compact: boolean;
  /** A run detail or the run form is the active surface. */
  detailOrFormOpen: boolean;
}): boolean {
  return input.compact && !input.detailOrFormOpen;
}

/**
 * Number shown on the "Hàng đợi" badge: runs waiting at an approval gate
 * (`queueSections(...).gates`), i.e. jobs that need a person's decision.
 */
export function gateBadgeCount(
  runs: readonly AdeRunSummary[],
  queue: QueueState | null,
): number {
  return queueSections(runs, queue).gates.length;
}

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

// ---------------------------------------------------------------------------
// Contrast — WCAG 2.x ratios, used to prove selected states reach 4.5:1
// ---------------------------------------------------------------------------

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const RGB_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/;

/** Parse `#rgb`, `#rrggbb`, `rgb()` or `rgba()` to 0-255 channels, else null. */
function parseChannels(color: string): [number, number, number] | null {
  const s = color.trim();
  const hex = HEX_RE.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
    ];
  }
  const rgb = RGB_RE.exec(s);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])].map((v) =>
      Math.min(255, v),
    ) as [number, number, number];
  }
  return null;
}

function linearChannel(c: number): number {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of a color (0 = black, 1 = white). */
export function relativeLuminance(color: string): number {
  const ch = parseChannels(color);
  if (!ch) return 0;
  const [r, g, b] = ch.map(linearChannel);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG contrast ratio between two colors (1–21). Unparseable colors count as
 * black, so callers should treat a ratio of ~1 as "unknown", not "passing".
 */
export function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The candidate color with the highest contrast against `bg`. Used for text
 * on semantic fills (e.g. the nav badge) where the theme has no dedicated
 * "on-color" token: pass the plausible theme colors and keep the best.
 */
export function bestContrastColor(bg: string, candidates: readonly string[]): string {
  let best = candidates[0] ?? "#000000";
  let bestRatio = -1;
  for (const c of candidates) {
    const r = contrastRatio(c, bg);
    if (r > bestRatio) {
      bestRatio = r;
      best = c;
    }
  }
  return best;
}
