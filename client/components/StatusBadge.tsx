import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function StatusBadge({
  label,
  tone = "neutral",
  theme,
}: {
  label: string;
  tone?: BadgeTone;
  theme: PluginTheme;
}) {
  const palette = {
    neutral: { bg: theme.colors.surface2, fg: theme.colors.foregroundMuted },
    accent: { bg: theme.colors.accent, fg: theme.colors.accentForeground },
    success: { bg: theme.colors.surface2, fg: theme.colors.statusSuccess },
    warning: { bg: theme.colors.surface2, fg: theme.colors.statusWarning },
    danger: { bg: theme.colors.surface2, fg: theme.colors.statusDanger },
  }[tone];

  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: palette.bg,
        borderWidth: 1,
        borderColor: theme.colors.border,
        alignSelf: "flex-start",
      }}
    >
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
      return { label: "Queued", tone: "neutral" };
    case "reading_docs":
      return { label: "Reading Docs", tone: "accent" };
    case "debating":
      return { label: "Debating", tone: "accent" };
    case "awaiting_plan_approval":
      return { label: "Approve Plan", tone: "warning" };
    case "executing":
      return { label: "Executing", tone: "accent" };
    case "awaiting_final_approval":
      return { label: "Final Review", tone: "warning" };
    case "completed":
      return { label: "Completed", tone: "success" };
    case "failed":
      return { label: "Failed", tone: "danger" };
    case "canceled":
      return { label: "Canceled", tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}
