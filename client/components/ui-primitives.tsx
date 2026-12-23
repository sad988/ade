import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { MOBILE_CHIP_HEIGHT, MOBILE_MIN_TOUCH, hitSlopFor } from "../lib/mobile-helpers";
import { radius, spacing, withAlpha } from "../lib/ui-tokens";

/** Semantic tone shared by badges, chips, dots and pills. */
export type UiTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function toneColors(theme: PluginTheme, tone: UiTone): { fg: string; bg: string; border: string } {
  switch (tone) {
    case "accent":
      return {
        fg: theme.colors.accent,
        bg: withAlpha(theme.colors.accent, 0.14),
        border: withAlpha(theme.colors.accent, 0.4),
      };
    case "success":
      return {
        fg: theme.colors.statusSuccess,
        bg: withAlpha(theme.colors.statusSuccess, 0.14),
        border: withAlpha(theme.colors.statusSuccess, 0.4),
      };
    case "warning":
      return {
        fg: theme.colors.statusWarning,
        bg: withAlpha(theme.colors.statusWarning, 0.14),
        border: withAlpha(theme.colors.statusWarning, 0.4),
      };
    case "danger":
      return {
        fg: theme.colors.statusDanger,
        bg: withAlpha(theme.colors.statusDanger, 0.14),
        border: withAlpha(theme.colors.statusDanger, 0.4),
      };
    default:
      return {
        fg: theme.colors.foregroundMuted,
        bg: theme.colors.surface2,
        border: theme.colors.border,
      };
  }
}

export function ActionButton({
  label,
  icon,
  onPress,
  theme,
  variant = "secondary",
  disabled,
  compact,
  touch,
  accessibilityLabel,
}: {
  label?: string;
  icon?: string;
  onPress: () => void;
  theme: PluginTheme;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean;
  compact?: boolean;
  /**
   * Compact-screen mode: the button grows to a 44 px touch target.
   * (`compact` means "small button" — do not confuse the two.)
   */
  touch?: boolean;
  /** Required for icon-only buttons; falls back to label, then icon name. */
  accessibilityLabel?: string;
}) {
  const primary = variant === "primary";
  const danger = variant === "danger";
  const accent = danger ? theme.colors.statusDanger : theme.colors.accent;
  const fg = primary ? theme.colors.accentForeground : danger ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label ?? icon}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        paddingHorizontal: compact ? spacing.md : spacing.lg,
        paddingVertical: compact ? spacing.xs + 1 : spacing.sm + 2,
        minHeight: touch ? MOBILE_MIN_TOUCH : undefined,
        minWidth: touch && !label ? MOBILE_MIN_TOUCH : undefined,
        justifyContent: touch ? "center" : undefined,
        borderRadius: radius.md,
        borderWidth: variant === "ghost" ? 0 : 1,
        borderColor: primary || danger ? accent : theme.colors.border,
        backgroundColor: primary
          ? accent
          : variant === "ghost"
            ? "transparent"
            : theme.colors.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={13} color={fg} /> : null}
      {label ? (
        <Text style={{ color: fg, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "700" }}>{label}</Text>
      ) : null}
    </Pressable>
  );
}

export function ProgressBar({
  ratio,
  theme,
  color,
  height = 6,
  style,
}: {
  /** Fraction 0–1 (values are clamped). */
  ratio: number;
  theme: PluginTheme;
  color?: string;
  height?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  return (
    <View
      style={[
        {
          height,
          borderRadius: radius.pill,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
          overflow: "hidden",
        },
        style,
      ]}
    >
      <View
        style={{
          width: `${clamped * 100}%`,
          height: "100%",
          borderRadius: radius.pill,
          backgroundColor: color ?? theme.colors.accent,
        }}
      />
    </View>
  );
}

export function StatusDot({
  color,
  size = 8,
  pulse,
}: {
  color: string;
  size?: number;
  /** Soft halo for "live" indicators. */
  pulse?: boolean;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius.pill,
        backgroundColor: color,
        ...(pulse ? { borderWidth: 2, borderColor: withAlpha(color, 0.35) } : {}),
      }}
    />
  );
}

export function SearchBar({
  value,
  onChangeText,
  placeholder,
  theme,
  autoFocus,
  touch,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  theme: PluginTheme;
  autoFocus?: boolean;
  /**
   * Compact-screen mode: 44 px tall and 16 px input text (iOS zooms inputs
   * under 16 px on focus).
   */
  touch?: boolean;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        paddingHorizontal: spacing.md,
        minHeight: touch ? MOBILE_MIN_TOUCH : undefined,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder ?? "Tìm kiếm…"}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          flex: 1,
          color: theme.colors.foreground,
          // 16 px on compact so iOS Safari does not auto-zoom on focus.
          fontSize: touch ? 16 : theme.fontSize?.sm ?? 12,
          paddingVertical: touch ? 0 : spacing.sm,
        }}
      />
      {value ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Xóa tìm kiếm"
          onPress={() => onChangeText("")}
          // Touch mode already renders a 44x44 button — no slop needed.
          hitSlop={touch ? undefined : 6}
          style={
            touch
              ? { width: MOBILE_MIN_TOUCH, height: MOBILE_MIN_TOUCH, alignItems: "center", justifyContent: "center" }
              : undefined
          }
        >
          <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function FilterChip({
  label,
  count,
  active,
  onPress,
  theme,
  tone = "accent",
  touch,
}: {
  label: string;
  count?: number;
  active?: boolean;
  onPress: () => void;
  theme: PluginTheme;
  tone?: UiTone;
  /**
   * Compact-screen mode: 36 px visual pill + hitSlop to a 44 px touch
   * target, and the selected state switches to an accent background with
   * `accentForeground` text (accent-colored text on surface fails contrast).
   * Keep >= 8 px between adjacent chips so hit areas never overlap.
   */
  touch?: boolean;
}) {
  const colors = toneColors(theme, active && !touch ? tone : "neutral");
  // Vertical-only slop (prototype .chip::after inset -4px 0): horizontal
  // neighbors sit closer than 8 px, so horizontal slop would overlap them.
  const chipSlop = touch ? hitSlopFor(MOBILE_CHIP_HEIGHT) : 0;
  const selected = Boolean(active);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      hitSlop={touch ? { top: chipSlop, bottom: chipSlop } : 0}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: touch ? "center" : undefined,
        gap: spacing.xs,
        height: touch ? MOBILE_CHIP_HEIGHT : undefined,
        paddingHorizontal: spacing.md,
        paddingVertical: touch ? 0 : spacing.xs + 1,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: selected
          ? touch
            ? theme.colors.accent
            : colors.border
          : theme.colors.border,
        backgroundColor: selected
          ? touch
            ? theme.colors.accent
            : colors.bg
          : theme.colors.surface1,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <Text
        style={{
          color: selected
            ? touch
              ? theme.colors.accentForeground
              : colors.fg
            : theme.colors.foregroundMuted,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: active ? "700" : "600",
        }}
      >
        {label}
      </Text>
      {count !== undefined ? (
        <View
          style={{
            paddingHorizontal: spacing.xs,
            borderRadius: radius.pill,
            backgroundColor: selected
              ? touch
                ? withAlpha(theme.colors.accentForeground, 0.22)
                : withAlpha(colors.fg, 0.16)
              : theme.colors.surface2,
          }}
        >
          <Text
            style={{
              color: selected
                ? touch
                  ? theme.colors.accentForeground
                  : colors.fg
                : theme.colors.foregroundMuted,
              fontSize: 10,
              fontWeight: "700",
            }}
          >
            {count}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

export function MetricPill({
  label,
  icon,
  theme,
  tone = "neutral",
}: {
  label: string;
  icon?: string;
  theme: PluginTheme;
  tone?: UiTone;
}) {
  const colors = toneColors(theme, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.xs,
        borderRadius: radius.pill,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.bg,
        alignSelf: "flex-start",
      }}
    >
      {icon ? <Icon name={icon} size={12} color={colors.fg} /> : null}
      <Text style={{ color: colors.fg, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "700" }}>{label}</Text>
    </View>
  );
}

export function EmptyState({
  icon,
  title,
  message,
  theme,
  action,
}: {
  icon?: string;
  title: string;
  message?: string;
  theme: PluginTheme;
  action?: ReactNode;
}) {
  return (
    <View
      style={{
        alignItems: "center",
        justifyContent: "center",
        gap: spacing.sm,
        paddingVertical: spacing.xxl,
        paddingHorizontal: spacing.lg,
      }}
    >
      {icon ? (
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radius.lg,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Icon name={icon} size={18} color={theme.colors.foregroundMuted} />
        </View>
      ) : null}
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 13, fontWeight: "700", textAlign: "center" }}>
        {title}
      </Text>
      {message ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, textAlign: "center" }}>
          {message}
        </Text>
      ) : null}
      {action}
    </View>
  );
}

export function SectionHeader({
  title,
  subtitle,
  trailing,
  theme,
}: {
  title: string;
  subtitle?: string;
  trailing?: ReactNode;
  theme: PluginTheme;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md }}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 13, fontWeight: "800" }}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{subtitle}</Text>
        ) : null}
      </View>
      {trailing}
    </View>
  );
}
