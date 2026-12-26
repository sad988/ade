import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { Platform, View, type ViewStyle } from "react-native";
import type { Mark } from "../lib/work-helpers";

function markColor(theme: PluginTheme, mark: Mark | undefined): string {
  if (mark === "passed") return theme.colors.statusSuccess;
  if (mark === "working") return theme.colors.foreground;
  if (mark === "asking") return theme.colors.statusWarning;
  if (mark === "failed") return theme.colors.statusDanger;
  return theme.colors.surface2;
}

/** One block per flow of a job. */
export function FlowStrip({ marks, theme }: { marks: readonly Mark[]; theme: PluginTheme }) {
  return (
    <View style={{ flexDirection: "row", gap: 2, height: 8 }}>
      {marks.map((mark, index) => (
        <View key={index} style={{ flex: 1, borderRadius: 2, backgroundColor: markColor(theme, mark) }} />
      ))}
    </View>
  );
}

const BEAT_MS = 2_000;

/** Known to the web renderer only, so the native style type does not list it. */
const SLIDE = { transitionProperty: "width", transitionDuration: `${BEAT_MS}ms`, transitionTimingFunction: "ease-in-out" } as ViewStyle;

function wantsStill(): boolean {
  const { matchMedia } = globalThis as { matchMedia?: (query: string) => { matches: boolean } };
  return matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true;
}

/** Slides on the web, where a CSS transition does it without a frame loop; stands still elsewhere. */
function WorkingFill({ theme }: { theme: PluginTheme }) {
  const [far, setFar] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "web" || wantsStill()) return;
    const timer = setInterval(() => setFar((was) => !was), BEAT_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <View
      style={[
        { width: far ? "75%" : "35%", height: "100%", borderRadius: 3, backgroundColor: theme.colors.foreground },
        Platform.OS === "web" ? SLIDE : null,
      ]}
    />
  );
}

/** The steps of one flow as one line: done, at work, asking, waiting (dashed), not reached. */
export function StepBars({ marks, theme }: { marks: readonly (Mark | undefined)[]; theme: PluginTheme }) {
  return (
    <View style={{ flexDirection: "row", gap: 3 }}>
      {marks.map((mark, step) => (
        <View
          key={step}
          style={{
            flex: 1,
            height: 6,
            borderRadius: 3,
            overflow: "hidden",
            ...(mark === "waiting"
              ? { borderWidth: 1, borderStyle: "dashed", borderColor: theme.colors.foregroundMuted }
              : { backgroundColor: markColor(theme, mark === "working" ? undefined : mark) }),
          }}
        >
          {mark === "working" ? <WorkingFill theme={theme} /> : null}
        </View>
      ))}
    </View>
  );
}
