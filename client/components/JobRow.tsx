import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { spacing } from "../lib/ui-tokens";
import { fontSizes } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

/** One part of the list of jobs, under its title. */
export function Group({ title, note, theme, children }: { title: string; note?: string | null; theme: Theme; children: ReactNode }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ paddingHorizontal: spacing.md, color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).sm }}>
        <Text accessibilityRole="header">{title}</Text>
        {note ? `   ${note}` : ""}
      </Text>
      {children}
    </View>
  );
}

/** One job in the list. */
export function JobRow({ title, about, bad, middle, right, touch, theme, onPress }: {
  title: string;
  about: string;
  bad?: boolean;
  middle?: ReactNode;
  right: string;
  touch: boolean;
  theme: Theme;
  onPress: () => void;
}) {
  const { sm, base } = fontSizes(theme);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: spacing.md,
        paddingVertical: 11,
        borderRadius: 10,
        gap: spacing.sm,
        backgroundColor: pressed ? theme.colors.surface1 : "transparent",
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: touch ? spacing.md : 24 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: base, fontWeight: middle ? "600" : "400" }}>
            {title}
          </Text>
          <Text numberOfLines={1} style={{ color: bad ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: sm }}>
            {about}
          </Text>
        </View>
        {middle && !touch ? <View style={{ width: 250 }}>{middle}</View> : null}
        <Text style={{ minWidth: touch ? undefined : 104, textAlign: "right", color: theme.colors.foregroundMuted, fontSize: sm }}>{right}</Text>
      </View>
      {middle && touch ? middle : null}
    </Pressable>
  );
}
