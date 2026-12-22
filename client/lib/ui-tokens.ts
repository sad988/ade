/**
 * Theme-agnostic UI scales for the ADE client. Colors are never defined here:
 * every component must read them from `PluginTheme` (`theme.colors.*`).
 * This file is the only client file allowed to contain color-format parsing
 * literals (the deterministic grep excludes it).
 */

/** 4pt-base spacing scale (numbers, usable as padding/margin/gap). */
export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export type SpacingStep = keyof typeof spacing;

/** Corner radii: chips/badges use `pill`, cards `lg`, inner surfaces `md`. */
export const radius = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

export type RadiusStep = keyof typeof radius;

/**
 * Left semantic status rails: a thin colored bar on the leading edge of rows,
 * cards and stage markers. `width` is the bar thickness, `radius` its rounding.
 */
export const rail = {
  width: 3,
  radius: 2,
} as const;

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const RGB_COLOR_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+%?)\s*)?\)$/;

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function parseAlpha(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const pct = raw.endsWith("%");
  const v = Number.parseFloat(raw);
  if (!Number.isFinite(v)) return 1;
  return clamp01(pct ? v / 100 : v);
}

/**
 * Blend `color` toward transparency, returning an `rgba(r, g, b, a)` string.
 * Accepts `#rgb`, `#rrggbb`, `rgb()` and `rgba()` inputs. `alpha` is clamped
 * to [0, 1]. Unrecognized colors are returned unchanged so callers degrade
 * gracefully instead of emitting invalid styles.
 */
export function withAlpha(color: string, alpha: number): string {
  const a = clamp01(alpha);
  const hex = HEX_COLOR_RE.exec(color.trim());
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const r = Number.parseInt(h.slice(0, 2), 16);
    const g = Number.parseInt(h.slice(2, 4), 16);
    const b = Number.parseInt(h.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  const rgb = RGB_COLOR_RE.exec(color.trim());
  if (rgb) {
    const r = Math.min(255, Number(rgb[1]));
    const g = Math.min(255, Number(rgb[2]));
    const b = Math.min(255, Number(rgb[3]));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  return color;
}
