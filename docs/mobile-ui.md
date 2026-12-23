# Mobile (compact) UI foundation

When `layout.compact === true` (phone-width hosts), ADE renders a bottom
navigation bar and shared mobile components instead of the desktop top tab
bar. The visual source of truth is the approved prototype
`.artifacts/prototypes/ade-mobile-v1.html` (390 px frames, Vietnamese copy).
Desktop (`layout.compact === false`) is unchanged — every mobile code path is
gated on the compact flag.

Logic that must stay testable lives in `client/lib/mobile-helpers.ts`
(`npm test` covers it in `tests/mobile-helpers.test.ts`); the components
themselves live in `client/components/mobile.tsx`. The lib also holds the
WCAG helpers `relativeLuminance`, `contrastRatio` and `bestContrastColor`
used to keep selected states and badge text at ≥ 4.5:1.

## Bottom navigation (`client/AdeScreen.tsx`)

- Four destinations in prototype order: **Kanban, Lượt chạy, Hàng đợi, Cấu hình**
  (`MOBILE_NAV_ITEMS`), each an icon + label, 58 px tall.
- The active item gets an accent pill behind its icon with `accentForeground`
  icon color; inactive items use `foregroundMuted`.
- The **Hàng đợi** item shows a badge counting runs waiting at an approval
  gate — `gateBadgeCount(runs, queue)` = `queueSections(...).gates.length`.
  The badge is hidden at 0. It is a solid `statusWarning` pill (prototype
  `.bd`) whose text color is picked by `bestContrastColor` — the theme has
  no on-warning token, so the helper chooses the highest-contrast theme
  color (`surface0` on dark themes, `foreground` on light).
- The whole bar is hidden while a run detail or the new/edit-run form is the
  active surface (`showBottomNav`), matching the prototype where detail and
  compose are full-screen. Deep links via `runId` / `compose` / `view` params
  behave exactly as before.

## Shared components (`client/components/mobile.tsx`)

All colors come from `theme.colors.*`; spacing/radius from
`client/lib/ui-tokens.ts`. Every touchable meets the 44 px minimum
(`MOBILE_MIN_TOUCH`), and every selected state uses accent background +
`accentForeground` text (accent-colored text on surface fails contrast).

| Component | Purpose | Notes |
|---|---|---|
| `MobileSheet` | Bottom-sheet surface | Wraps SDK `Modal`/`Modal.Content` (`scrollable={false}` + own `ScrollView`). Scrollable body, optional fixed `footer` row. |
| `MobileActionSheet` | Menu / action sheet | Rows ≥ 52 px with leading icon; `danger` rows use `statusDanger`. Items with `confirm` get a second in-sheet confirmation step (no separate dialog). |
| `MobileButton` | Sheet/dock button | `primary` / `secondary` / `danger` / `dangerSolid` (solid `statusDanger` fill for destructive confirms, prototype `.btn.dd`), 48 px min height. |
| `MobileIconButton` | 44×44 icon-only button | `label` is required for accessibility. |
| `MobileAccordion` | Collapsible section | Header row ≥ 60 px with title + one-line summary + rotating chevron. |
| `MobileSegmented` | Segmented control | Selected segment = accent bg + `accentForeground`; 40 px segments + vertical `hitSlop` 2 → 44 px. |
| `MobileSwitchRow` | Label + switch row | Label area is a sibling `Pressable` of the native `Switch` (never nested — two switch controls on web); `Switch` carries the `accessibilityLabel`. |
| `MobileStepper` | Numeric stepper | 44×44 minus/plus buttons, clamped `min`/`max`/`step`, optional `format`. |
| `MobileFab` | Floating action button | Absolute-positioned "Việc mới" (accent bg); place inside a `position: relative` container. |
| `MobileDock` | Fixed bottom action bar | `tone="gate"` tints the bar with `statusWarning` for approval surfaces. |
| `MobileField` | Text input | `fontSize: 16` always — iOS Safari auto-zooms inputs under 16 px on focus. |
| `MobileChip` | Filter pill | 36 px visual + **vertical-only** `hitSlop` to 44 px (`{top:4,bottom:4}`, prototype `.chip::after inset -4px 0`). Horizontal neighbors may sit closer than 8 px; keep ≥ 8 px between rows. |

## Touch targets in `ui-primitives.tsx`

`ActionButton`, `FilterChip` and `SearchBar` accept a `touch` prop (NOT
`compact` — that already means "small button"). With `touch`:

- `ActionButton`: `minHeight`/`minWidth` 44 px (`justifyContent: center` is
  applied only in touch mode — desktop styles are unchanged).
- `SearchBar`: 44 px tall, input `fontSize: 16`; the clear button already
  renders 44×44 in touch mode, so it gets **no** hitSlop.
- `FilterChip`: 36 px pill + **vertical-only** `hitSlop` (`{top:4,bottom:4}`)
  to 44 px; horizontal slop would overlap neighbors that sit < 8 px apart.
  Selected state switches to accent bg + `accentForeground` (the lane-tinted
  selected style is kept for desktop). Keep ≥ 8 px between chip rows.

Wire `touch={layout.compact}` at call sites in the view being built; the
prop defaults to `false` so desktop rendering is byte-identical.

## What still needs a real device check

- **Safe-area insets**: the SDK exposes no inset API and the prototype uses
  `env(safe-area-inset-bottom)`. The nav bar and `MobileDock`/`MobileFab`
  bottom offsets are fixed padding — verify on a notched iPhone that the home
  indicator does not overlap them, and whether the host already pads sheet
  bottoms (Modal says "safe-area clearance stays host-owned").
- **Sheet presentation**: confirm `Modal` renders as a bottom sheet (not a
  centered dialog) at compact widths on iOS and Android.
- **Icon names**: nav uses `Kanban`, `Play`, `ListFilter`, `Settings` — all
  valid Lucide names; an unknown name renders nothing, so eyeball the bar on
  device.
