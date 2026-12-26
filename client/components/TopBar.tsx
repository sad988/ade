import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { spacing } from "../lib/ui-tokens";
import { fontSizes, IconButton } from "./ui-primitives";

/** The head of every ADE screen: where you are on the left, what you can do on the right. */
export function TopBar({
  title,
  subtitle,
  onBack,
  beside,
  theme,
  touch,
  children,
}: {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  /** Next to the title. */
  beside?: ReactNode;
  theme: PluginTheme;
  touch: boolean;
  children?: ReactNode;
}) {
  const { xl, base, lg } = fontSizes(theme);
  return (
    <View
      style={{
        minHeight: touch ? 56 : 64,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        paddingVertical: touch ? 6 : spacing.md,
        paddingHorizontal: touch ? spacing.md : 28,
      }}
    >
      {onBack ? <IconButton icon="ChevronLeft" label="Về danh sách việc" onPress={onBack} theme={theme} touch={touch} /> : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <View style={{ flexShrink: 1, minWidth: 0 }}>
          <Text accessibilityRole="header" numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: touch && onBack ? lg : xl, fontWeight: "600" }}>
            {title}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: base }}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {beside}
      </View>
      {children}
    </View>
  );
}
