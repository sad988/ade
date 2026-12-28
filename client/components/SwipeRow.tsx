import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useRef, useState } from "react";
import { Animated, PanResponder, Platform, Text, View, type ViewStyle } from "react-native";
import { isSwipe, swipeAction } from "../lib/mobile-helpers";
import { spacing, withAlpha } from "../lib/ui-tokens";
import { fontSizes } from "./ui-primitives";

const SLIDE_MS = 160;

/** The browser keeps the scrolling up and down and leaves the rest to the row. The native style type does not list it. */
const WEB_SWIPE = { touchAction: "pan-y", userSelect: "none" } as ViewStyle;

/** A row that is swiped left to delete and right to archive. Letting go early puts it back. */
export function SwipeRow({
  archiveLabel,
  onDelete,
  onArchive,
  theme,
  children,
}: {
  archiveLabel: string;
  onDelete: () => void;
  /** The row stays out of sight until this is done, and comes back when it fails. */
  onArchive: () => Promise<unknown>;
  theme: PluginTheme;
  /** `press` runs its callback unless the press was the end of a swipe: a browser sends a click after a drag with the mouse. */
  children: (press: (run: () => void) => void) => ReactNode;
}) {
  const [x] = useState(() => new Animated.Value(0));
  const [side, setSide] = useState<{ to: "left" | "right"; armed: boolean } | null>(null);
  const swiped = useRef(false);
  const width = useRef(0);

  const slide = (toValue: number, then?: () => void) =>
    Animated.timing(x, { toValue, duration: SLIDE_MS, useNativeDriver: false }).start(({ finished }) => {
      if (finished) then?.();
    });
  const back = () => slide(0, () => setSide(null));
  const release = (dx: number) => {
    const action = swipeAction(dx);
    if (action === "archive") {
      slide(width.current);
      onArchive().catch(back);
      return;
    }
    back();
    if (action === "delete") onDelete();
  };
  const move = (dx: number) => {
    x.setValue(dx);
    const to = dx < 0 ? "left" : "right";
    const armed = swipeAction(dx) !== null;
    setSide((was) => (was?.to === to && was.armed === armed ? was : { to, armed }));
  };

  // The responder lives as long as the row, so the callbacks are read at the moment of use.
  const latest = useRef({ move, release, back });
  latest.current = { move, release, back };
  const [responder] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponderCapture: () => {
        swiped.current = false;
        return false;
      },
      onMoveShouldSetPanResponder: (_event, { dx, dy }) => isSwipe(dx, dy),
      onPanResponderGrant: () => {
        swiped.current = true;
      },
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_event, { dx }) => latest.current.move(dx),
      onPanResponderRelease: (_event, { dx }) => latest.current.release(dx),
      onPanResponderTerminate: () => latest.current.back(),
    }),
  );

  const color = side?.to === "left" ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <View
      {...responder.panHandlers}
      onLayout={({ nativeEvent }) => {
        width.current = nativeEvent.layout.width;
      }}
      style={[{ overflow: "hidden", borderRadius: 10 }, Platform.OS === "web" ? WEB_SWIPE : null]}
    >
      {side ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: side.to === "left" ? "flex-end" : "flex-start",
            gap: 6,
            paddingHorizontal: spacing.md,
            borderRadius: 10,
            backgroundColor: withAlpha(color, side.armed ? 0.22 : 0.08),
          }}
        >
          <Icon name={side.to === "left" ? "Trash2" : "Archive"} size={14} color={color} />
          <Text style={{ color, fontSize: fontSizes(theme).sm, fontWeight: side.armed ? "600" : "400" }}>{side.to === "left" ? "Xóa" : archiveLabel}</Text>
        </View>
      ) : null}
      <Animated.View style={{ transform: [{ translateX: x }], borderRadius: 10, backgroundColor: side ? theme.colors.surface0 : "transparent" }}>
        {children((run) => {
          if (!swiped.current) run();
        })}
      </Animated.View>
    </View>
  );
}
