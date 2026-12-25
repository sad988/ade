import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { radius, spacing, withAlpha } from "../lib/ui-tokens";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function StatusBadge({
  label,
  tone = "neutral",
  theme,
  dot,
  icon,
}: {
  label: string;
  tone?: BadgeTone;
  theme: PluginTheme;
  /** Leading status dot tinted with the badge's semantic color. */
  dot?: boolean;
  /** Leading Lucide icon name (e.g. "ShieldCheck"), drawn in the badge color. */
  icon?: string;
}) {
  const palette = {
    neutral: {
      fg: theme.colors.foregroundMuted,
      bg: theme.colors.surface2,
      border: theme.colors.border,
      dot: theme.colors.foregroundMuted,
    },
    accent: {
      fg: theme.colors.accentForeground,
      bg: theme.colors.accent,
      border: theme.colors.accent,
      dot: theme.colors.accentForeground,
    },
    success: {
      fg: theme.colors.statusSuccess,
      bg: withAlpha(theme.colors.statusSuccess, 0.14),
      border: withAlpha(theme.colors.statusSuccess, 0.4),
      dot: theme.colors.statusSuccess,
    },
    warning: {
      fg: theme.colors.statusWarning,
      bg: withAlpha(theme.colors.statusWarning, 0.14),
      border: withAlpha(theme.colors.statusWarning, 0.4),
      dot: theme.colors.statusWarning,
    },
    danger: {
      fg: theme.colors.statusDanger,
      bg: withAlpha(theme.colors.statusDanger, 0.14),
      border: withAlpha(theme.colors.statusDanger, 0.4),
      dot: theme.colors.statusDanger,
    },
  }[tone];

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        paddingHorizontal: spacing.sm + 2,
        paddingVertical: 3,
        borderRadius: radius.pill,
        backgroundColor: palette.bg,
        borderWidth: 1,
        borderColor: palette.border,
        alignSelf: "flex-start",
      }}
    >
      {dot ? (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: radius.pill,
            backgroundColor: palette.dot,
          }}
        />
      ) : null}
      {icon ? <Icon name={icon} size={11} color={palette.fg} /> : null}
      <Text
        style={{
          color: palette.fg,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function runStatusMeta(status: string): { label: string; tone: BadgeTone } {
  switch (status) {
    case "queued":
      return { label: "Đang chờ", tone: "neutral" };
    case "reading_docs":
      return { label: "Đọc tài liệu", tone: "accent" };
    case "debating":
      return { label: "Phân tích & cắt luồng", tone: "accent" };
    case "awaiting_plan_approval":
      return { label: "Chờ duyệt luồng", tone: "warning" };
    case "executing":
      return { label: "Đang làm các luồng", tone: "accent" };
    case "awaiting_final_approval":
      return { label: "Duyệt kết quả", tone: "warning" };
    case "completed":
      return { label: "Hoàn thành", tone: "success" };
    case "failed":
      return { label: "Thất bại", tone: "danger" };
    case "canceled":
      return { label: "Đã hủy", tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}
