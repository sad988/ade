import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";

export const INTEGRATION_TESTS_LABEL = "Chạy test IT ở cuối job";
export const INTEGRATION_TESTS_HINT = "Tắt thì job không chạy IT. Các luồng luôn chỉ test contract bằng AnTT và unit test nhanh.";

/** Whether the job runs its integration tests; chosen when the job is created. */
export function IntegrationTestsOption({
  value,
  onChange,
  theme,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
  theme: PluginHostProps["theme"];
}) {
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: value }}
        onPress={() => onChange(!value)}
        style={{
          alignSelf: "flex-start",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: value ? theme.colors.accent : theme.colors.border,
          backgroundColor: value ? theme.colors.accent : theme.colors.surface2,
        }}
      >
        <Text style={{ color: value ? theme.colors.accentForeground : theme.colors.foreground, fontSize, fontWeight: "600" }}>
          {INTEGRATION_TESTS_LABEL}: {value ? "Bật" : "Tắt"}
        </Text>
      </Pressable>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize }}>{INTEGRATION_TESTS_HINT}</Text>
    </View>
  );
}
