import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { MOBILE_MIN_TOUCH } from "../lib/mobile-helpers";
import { fontSizes } from "./ui-primitives";

/** A field that opens into its options below it, so it works inside scrolling forms on every platform. */
export function Dropdown<Value extends string>({
  label,
  value,
  options,
  onChange,
  theme,
  touch,
}: {
  /** Read out with the chosen option; the visible label stands next to the field. */
  label: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  onChange: (value: Value) => void;
  theme: PluginTheme;
  touch?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { base } = fontSizes(theme);
  const current = options.find((option) => option.value === value)?.label ?? value;
  const height = touch ? MOBILE_MIN_TOUCH : 36;
  return (
    <View style={{ gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${current}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((was) => !was)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: height,
          paddingHorizontal: 11,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: open ? theme.colors.foregroundMuted : theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: base }}>
          {current}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View
          style={{
            maxHeight: 240,
            padding: 4,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <ScrollView style={{ flexGrow: 0 }}>
            {options.map((option) => (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected: option.value === value }}
                onPress={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                style={({ pressed }) => ({
                  minHeight: height - 4,
                  justifyContent: "center",
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: option.value === value || pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foreground, fontSize: base, fontWeight: option.value === value ? "600" : "400" }}
                >
                  {option.label}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
