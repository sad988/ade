import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { MOBILE_MIN_TOUCH } from "../lib/mobile-helpers";
import { fontSizes } from "./ui-primitives";

export interface MenuItem {
  label: string;
  onPress: () => void;
  selected?: boolean;
  /** Asks for a second press, with this text, before it runs. */
  confirm?: string;
}

/**
 * A list of actions below the top bar. Render it as the last child of the screen's root view, so it lies above
 * everything and a press anywhere else closes it.
 */
export function Menu({
  items,
  onClose,
  align,
  offset,
  theme,
  touch,
}: {
  items: readonly MenuItem[];
  onClose: () => void;
  align: "left" | "right";
  offset: number;
  theme: PluginTheme;
  touch?: boolean;
}) {
  const [asked, setAsked] = useState<string | null>(null);
  const { base } = fontSizes(theme);
  return (
    <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 20 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Đóng menu"
        onPress={onClose}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
      />
      <View
        style={{
          position: "absolute",
          top: 54,
          [align]: offset,
          minWidth: 210,
          maxWidth: 320,
          padding: 5,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        {items.map(({ label, onPress, selected, confirm }) => (
          <Pressable
            key={label}
            accessibilityRole="menuitem"
            accessibilityState={{ selected: Boolean(selected) }}
            onPress={() => {
              if (confirm && asked !== label) {
                setAsked(label);
                return;
              }
              onClose();
              onPress();
            }}
            style={({ pressed }) => ({
              minHeight: touch ? MOBILE_MIN_TOUCH : 34,
              justifyContent: "center",
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: selected || pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Text
              style={{
                color: confirm ? theme.colors.statusDanger : theme.colors.foreground,
                fontSize: base,
                fontWeight: selected ? "600" : "400",
              }}
            >
              {confirm && asked === label ? confirm : label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
