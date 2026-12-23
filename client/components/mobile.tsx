import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Pressable, Switch, Text, View, type StyleProp, type ViewStyle } from "react-native";
import {
  bestContrastColor,
  MOBILE_MIN_TOUCH,
  MOBILE_CHIP_HEIGHT,
  hitSlopFor,
} from "../lib/mobile-helpers";
import { radius, spacing, withAlpha } from "../lib/ui-tokens";

type Theme = PluginHostProps["theme"];

const smSize = (theme: Theme) => theme.fontSize?.sm ?? 12;
const baseSize = (theme: Theme) => theme.fontSize?.base ?? 14;

// ---------------------------------------------------------------------------
// Sheet — wraps the SDK Modal with a scrollable body and a fixed footer
// ---------------------------------------------------------------------------

/**
 * Bottom-sheet style surface for compact screens, built on the SDK `Modal`
 * (the host decides presentation; on phones it renders as a sheet). The body
 * scrolls while `footer` stays pinned. Safe-area clearance is host-owned.
 */
export function MobileSheet({
  open,
  onOpenChange,
  title,
  theme,
  children,
  footer,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  theme: Theme;
  children: ReactNode;
  /** Fixed action row under the scrollable body (prototype `.sf`). */
  footer?: ReactNode;
}) {
  return (
    <Modal title={title} open={open} onOpenChange={onOpenChange}>
      <Modal.Content scrollable={false} contentContainerStyle={{ flex: 1, gap: 0, padding: 0 }}>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.lg }}
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
        {footer ? (
          <View
            style={{
              flexDirection: "row",
              gap: spacing.sm,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.md,
              paddingBottom: spacing.md,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            {footer}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// ActionSheet — menu rows (>= 52 px) with icons, danger rows, 2-step confirm
// ---------------------------------------------------------------------------

export interface ActionSheetItem {
  id: string;
  label: string;
  icon?: string;
  /** Destructive action: danger-colored row, requires the confirm step. */
  danger?: boolean;
  disabled?: boolean;
  /**
   * When true the first tap does not run `onPress`; it swaps the sheet body
   * to a confirmation step with `confirmLabel`/`confirmMessage`.
   */
  confirm?: { title: string; message?: string; confirmLabel: string; cancelLabel?: string };
  onPress: () => void;
}

/**
 * A menu sheet (prototype `.menu`): rows are at least 52 px tall, leading
 * icon, danger rows use `statusDanger`. Items flagged `confirm` get a second
 * step inside the same sheet instead of a separate dialog.
 */
export function MobileActionSheet({
  open,
  onOpenChange,
  title,
  theme,
  items,
  header,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  theme: Theme;
  items: ActionSheetItem[];
  /** Optional context line rendered above the menu (e.g. the item title). */
  header?: ReactNode;
}) {
  const [confirming, setConfirming] = useState<ActionSheetItem | null>(null);

  // A parent can close the sheet without going through `close` (e.g. setting
  // `open={false}` directly) — never keep a stale confirm step.
  useEffect(() => {
    if (!open) setConfirming(null);
  }, [open]);

  const close = (next: boolean) => {
    if (!next) setConfirming(null);
    onOpenChange(next);
  };

  if (confirming?.confirm) {
    const c = confirming.confirm;
    return (
      <MobileSheet open={open} onOpenChange={close} title={c.title} theme={theme}>
        {c.message ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>{c.message}</Text>
        ) : null}
        <View style={{ gap: spacing.sm }}>
          <MobileButton
            label={c.confirmLabel}
            theme={theme}
            variant={confirming.danger ? "dangerSolid" : "primary"}
            onPress={() => {
              setConfirming(null);
              confirming.onPress();
              onOpenChange(false);
            }}
          />
          <MobileButton
            label={c.cancelLabel ?? "Giữ lại"}
            theme={theme}
            variant="secondary"
            onPress={() => setConfirming(null)}
          />
        </View>
      </MobileSheet>
    );
  }

  return (
    <MobileSheet open={open} onOpenChange={close} title={title} theme={theme}>
      {header}
      <View style={{ marginHorizontal: -spacing.sm }}>
        {items.map((item) => {
          const danger = item.danger;
          const fg = danger ? theme.colors.statusDanger : theme.colors.foreground;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityState={{ disabled: Boolean(item.disabled) }}
              disabled={item.disabled}
              onPress={() => {
                if (item.confirm) {
                  setConfirming(item);
                } else {
                  item.onPress();
                  onOpenChange(false);
                }
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: spacing.md,
                minHeight: 52,
                paddingHorizontal: spacing.sm,
                borderRadius: radius.md,
                opacity: item.disabled ? 0.45 : pressed ? 0.75 : 1,
              })}
            >
              {item.icon ? <Icon name={item.icon} size={18} color={fg} /> : null}
              <Text style={{ flex: 1, color: fg, fontSize: baseSize(theme), fontWeight: "600" }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </MobileSheet>
  );
}

// ---------------------------------------------------------------------------
// Buttons used inside sheets / docks (prototype `.btn`, height 48)
// ---------------------------------------------------------------------------

export function MobileButton({
  label,
  icon,
  onPress,
  theme,
  variant = "secondary",
  disabled,
  style,
}: {
  label: string;
  icon?: string;
  onPress: () => void;
  theme: Theme;
  variant?: "primary" | "secondary" | "danger" | "dangerSolid";
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const primary = variant === "primary";
  const dangerSolid = variant === "dangerSolid";
  const danger = variant === "danger" || dangerSolid;
  // Prototype .btn.dd: solid danger fill for the destructive confirm step —
  // must not reuse the accent (primary) colors.
  const bg = primary
    ? theme.colors.accent
    : dangerSolid
      ? theme.colors.statusDanger
      : variant === "secondary"
        ? theme.colors.surface2
        : "transparent";
  const border = primary
    ? theme.colors.accent
    : danger
      ? theme.colors.statusDanger
      : theme.colors.border;
  const fg = primary
    ? theme.colors.accentForeground
    : dangerSolid
      ? // No on-danger token: pick the best-contrast theme color.
        bestContrastColor(theme.colors.statusDanger, [
          theme.colors.foreground,
          theme.colors.accentForeground,
          theme.colors.surface0,
        ])
      : danger
        ? theme.colors.statusDanger
        : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing.xs,
          // Prototype .btn is 48 px; criterion: >= 44 px touch target.
          minHeight: 48,
          paddingHorizontal: spacing.lg,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: border,
          backgroundColor: bg,
          opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={15} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: smSize(theme), fontWeight: "700" }}>{label}</Text>
    </Pressable>
  );
}

/** 44x44 icon-only button (prototype `.ib`). */
export function MobileIconButton({
  icon,
  onPress,
  theme,
  label,
  active,
  disabled,
  style,
}: {
  icon: string;
  onPress: () => void;
  theme: Theme;
  /** Required: accessible name for the icon-only button. */
  label: string;
  active?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), selected: Boolean(active) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          width: MOBILE_MIN_TOUCH,
          height: MOBILE_MIN_TOUCH,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
          opacity: disabled ? 0.45 : 1,
        },
        style,
      ]}
    >
      <Icon name={icon} size={20} color={active ? theme.colors.foreground : theme.colors.foregroundMuted} />
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// Accordion — header row (>= 60 px) + summary line + chevron (prototype `.acc`)
// ---------------------------------------------------------------------------

export function MobileAccordion({
  title,
  summary,
  open,
  onToggle,
  theme,
  children,
}: {
  title: string;
  /** One-line muted summary under the title. */
  summary?: string;
  open: boolean;
  onToggle: () => void;
  theme: Theme;
  children?: ReactNode;
}) {
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: radius.lg,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={title}
        onPress={onToggle}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.sm + 2,
          minHeight: 60,
          paddingHorizontal: spacing.md + 2,
          paddingVertical: spacing.sm + 2,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "700" }}>
            {title}
          </Text>
          {summary ? (
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
              {summary}
            </Text>
          ) : null}
        </View>
        <View style={open ? { transform: [{ rotate: "180deg" }] } : undefined}>
          <Icon name="ChevronDown" size={16} color={theme.colors.foregroundMuted} />
        </View>
      </Pressable>
      {open ? (
        <View style={{ paddingHorizontal: spacing.md + 2, paddingBottom: spacing.md + 2, gap: spacing.md }}>
          {children}
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Segmented control — selected segment uses accent bg + accentForeground
// ---------------------------------------------------------------------------

export function MobileSegmented<T extends string>({
  options,
  value,
  onChange,
  theme,
}: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  theme: Theme;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        padding: 3,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => onChange(o.value)}
            // Segments are 40 px; the container's 3 px padding keeps the
            // vertical slop from overlapping neighbors.
            hitSlop={{ top: 2, bottom: 2 }}
            style={({ pressed }) => ({
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              minHeight: MOBILE_MIN_TOUCH - 4,
              borderRadius: radius.sm,
              backgroundColor: on ? theme.colors.accent : "transparent",
              opacity: pressed && !on ? 0.75 : 1,
            })}
          >
            <Text
              style={{
                color: on ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                fontSize: smSize(theme),
                fontWeight: on ? "700" : "600",
              }}
            >
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Switch row — full-width row with a native Switch (prototype `.line`+`.sw`)
// ---------------------------------------------------------------------------

export function MobileSwitchRow({
  label,
  hint,
  value,
  onValueChange,
  theme,
  disabled,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  theme: Theme;
  disabled?: boolean;
}) {
  return (
    // The label area and the Switch are siblings, not nested pressables: on
    // web two nested switch-role controls would both claim the toggle.
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.md,
        minHeight: MOBILE_MIN_TOUCH,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled: Boolean(disabled) }}
        disabled={disabled}
        onPress={() => onValueChange(!value)}
        style={{ flex: 1, gap: 2 }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>{label}</Text>
        {hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>{hint}</Text>
        ) : null}
      </Pressable>
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ false: theme.colors.surface2, true: theme.colors.accent }}
        thumbColor={theme.colors.accentForeground}
        ios_backgroundColor={theme.colors.surface2}
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Stepper — minus / value / plus with 44x44 buttons (prototype `.stepper`)
// ---------------------------------------------------------------------------

export function MobileStepper({
  value,
  onChange,
  min = 0,
  max = Number.POSITIVE_INFINITY,
  step = 1,
  theme,
  decreaseLabel = "Giảm",
  increaseLabel = "Tăng",
  format,
}: {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  theme: Theme;
  decreaseLabel?: string;
  increaseLabel?: string;
  format?: (value: number) => string;
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const btn = (icon: string, label: string, next: number, disabled: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => onChange(clamp(next))}
      style={({ pressed }) => ({
        width: MOBILE_MIN_TOUCH,
        height: MOBILE_MIN_TOUCH,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : pressed ? 0.7 : 1,
      })}
    >
      <Icon name={icon} size={16} color={theme.colors.foreground} />
    </Pressable>
  );
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {btn("Minus", decreaseLabel, value - step, value - step < min)}
      <Text
        style={{
          minWidth: 40,
          textAlign: "center",
          color: theme.colors.foreground,
          fontSize: baseSize(theme),
          fontWeight: "700",
          fontVariant: ["tabular-nums"],
        }}
      >
        {format ? format(value) : String(value)}
      </Text>
      {btn("Plus", increaseLabel, value + step, value + step > max)}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FAB — floating "Việc mới" action (prototype `.fab`)
// ---------------------------------------------------------------------------

export function MobileFab({
  label = "Việc mới",
  icon = "Plus",
  onPress,
  theme,
}: {
  label?: string;
  icon?: string;
  onPress: () => void;
  theme: Theme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        position: "absolute",
        right: spacing.lg,
        bottom: spacing.lg,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        height: 52,
        paddingHorizontal: spacing.lg,
        paddingLeft: spacing.md,
        borderRadius: radius.lg,
        backgroundColor: theme.colors.accent,
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <Icon name={icon} size={18} color={theme.colors.accentForeground} />
      <Text style={{ color: theme.colors.accentForeground, fontSize: baseSize(theme), fontWeight: "700" }}>
        {label}
      </Text>
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// Dock — fixed bottom bar (prototype `.dock`); `tone="gate"` warns
// ---------------------------------------------------------------------------

export function MobileDock({
  theme,
  tone = "default",
  children,
}: {
  theme: Theme;
  /** "gate" tints the bar for approval surfaces (prototype `.dock.gate`). */
  tone?: "default" | "gate";
  children: ReactNode;
}) {
  const gate = tone === "gate";
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm + 2,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.md,
        borderTopWidth: 1,
        borderTopColor: gate ? withAlpha(theme.colors.statusWarning, 0.45) : theme.colors.border,
        backgroundColor: gate ? withAlpha(theme.colors.statusWarning, 0.12) : theme.colors.surface0,
      }}
    >
      {children}
    </View>
  );
}

// ---------------------------------------------------------------------------
// MobileField — shared TextInput, 16 px on compact (iOS zoom guard)
// ---------------------------------------------------------------------------

export function MobileField({
  value,
  onChangeText,
  placeholder,
  theme,
  multiline,
  minHeight,
  autoFocus,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  theme: Theme;
  multiline?: boolean;
  minHeight?: number;
  autoFocus?: boolean;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      autoFocus={autoFocus}
      multiline={multiline}
      style={{
        width: "100%",
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: radius.md,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.md - 1,
        minHeight: minHeight ?? (multiline ? 96 : MOBILE_MIN_TOUCH),
        color: theme.colors.foreground,
        fontSize: 16,
        textAlignVertical: multiline ? "top" : "center",
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// MobileChip — 36 px visual + hitSlop to 44 (prototype `.chip`)
// ---------------------------------------------------------------------------

/**
 * Pill chip for compact screens. Renders 36 px tall like the prototype and
 * grows its touch area to 44 px via `hitSlop`. Keep at least 8 px between
 * adjacent chips so hit areas never overlap (`hitSlopFor` documents this).
 */
export function MobileChip({
  label,
  count,
  active,
  onPress,
  theme,
  disabled,
}: {
  label: string;
  count?: number;
  active?: boolean;
  onPress: () => void;
  theme: Theme;
  disabled?: boolean;
}) {
  const slop = hitSlopFor(MOBILE_CHIP_HEIGHT);
  const fg = active ? theme.colors.accentForeground : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(active), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      // Vertical-only slop, same as FilterChip touch mode: horizontal
      // neighbors may sit closer than 8 px.
      hitSlop={{ top: slop, bottom: slop }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        height: MOBILE_CHIP_HEIGHT,
        paddingHorizontal: spacing.md + 2,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      <Text
        style={{
          color: fg,
          fontSize: smSize(theme),
          fontWeight: active ? "700" : "600",
          includeFontPadding: false,
        }}
      >
        {label}
      </Text>
      {count !== undefined ? (
        <Text style={{ color: fg, fontSize: 11, fontWeight: "700", opacity: 0.8 }}>{count}</Text>
      ) : null}
    </Pressable>
  );
}
