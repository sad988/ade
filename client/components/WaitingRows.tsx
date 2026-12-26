import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { PanResponder, Pressable, Text, View } from "react-native";
import { type AdeRunSummary, cancelRunRpc, type QueueState, reorderQueueRpc } from "../../shared/contracts";
import { PRIORITY_PRESETS, priorityLevel } from "../lib/job-form";
import { spacing } from "../lib/ui-tokens";
import { dropIndex, reorderPlan, waitText } from "../lib/work-helpers";
import { ActionButton, fontSizes, IconButton } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

/** The part of a row that is dragged. The callbacks are read at the moment of use, because the responder lives as long as the row. */
function Grip({ label, theme, onMove, onDrop }: { label: string; theme: Theme; onMove: (dy: number | null) => void; onDrop: (dy: number) => void }) {
  const latest = useRef({ onMove, onDrop });
  latest.current = { onMove, onDrop };
  const [responder] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_event, { dy }) => latest.current.onMove(dy),
      onPanResponderRelease: (_event, { dy }) => {
        latest.current.onMove(null);
        latest.current.onDrop(dy);
      },
      onPanResponderTerminate: () => latest.current.onMove(null),
    }),
  );
  return (
    <View {...responder.panHandlers} accessibilityLabel={label} style={{ width: 24, height: 34, alignItems: "center", justifyContent: "center" }}>
      <Icon name="GripVertical" size={14} color={theme.colors.foregroundMuted} />
    </View>
  );
}

/** Jobs that have not started: drag or press the arrows to change the order, press a row to edit it. */
export function WaitingRows({
  runs,
  allRuns,
  queue,
  hostId,
  theme,
  touch,
  onOpen,
}: {
  runs: readonly AdeRunSummary[];
  allRuns: readonly AdeRunSummary[];
  queue: QueueState | null;
  hostId: string;
  theme: Theme;
  touch: boolean;
  onOpen: (run: AdeRunSummary) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dy: number } | null>(null);
  const heights = useRef(new Map<string, number>());
  const { sm, base } = fontSizes(theme);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs", hostId] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "queue", hostId] });
  };
  const onError = (err: unknown) => toast.error(err instanceof Error ? err.message : String(err));
  const reorderQueue = useRpc(reorderQueueRpc);
  const reorder = useMutation({ mutationFn: reorderQueue, onSuccess: refresh, onError });
  const cancelRun = useRpc(cancelRunRpc);
  const cancel = useMutation({
    mutationFn: (runId: string) => cancelRun({ runId }),
    onSuccess: () => {
      toast.show("Đã bỏ việc khỏi hàng đợi");
      refresh();
    },
    onError,
  });

  // A decided result that waits for a slot stands in this list too, but only fresh jobs have a place to change.
  const order = runs.filter(({ status }) => status === "queued").map(({ id }) => id);
  const moveTo = (runId: string, index: number) => {
    const plan = reorderPlan(order, runId, index);
    if (plan) reorder.mutate({ runId, ...plan });
  };
  /** Added up from the heights: a row that only moves is not measured again, so a remembered position would be old. */
  const frames = () => {
    let y = 0;
    return new Map(
      runs.map(({ id }) => {
        const height = heights.current.get(id) ?? 0;
        y += height;
        return [id, { y: y - height, height }] as const;
      }),
    );
  };
  const landing = drag ? dropIndex(order, drag.id, drag.dy, frames()) : -1;
  const others = order.filter((id) => id !== drag?.id);
  const line = <View key="landing" style={{ height: 2, borderRadius: 1, marginVertical: -1, backgroundColor: theme.colors.statusSuccess }} />;

  return (
    <View>
      {runs.flatMap((run) => {
        const place = order.indexOf(run.id);
        const level = priorityLevel(run.priority);
        const about = [
          run.projects?.join(", "),
          level === "medium" ? null : PRIORITY_PRESETS.find(({ key }) => key === level)?.label,
          waitText(run, queue, (id) => allRuns.find((other) => other.id === id)?.title),
        ].filter(Boolean);
        const row = (
          <View
            key={run.id}
            onLayout={({ nativeEvent }) => heights.current.set(run.id, nativeEvent.layout.height)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 8,
              minHeight: 52,
              opacity: drag?.id === run.id ? 0.45 : 1,
            }}
          >
            {place >= 0 ? (
              <Grip
                label={`Kéo để đổi thứ tự ${run.title}`}
                theme={theme}
                onMove={(dy) => setDrag(dy === null ? null : { id: run.id, dy })}
                onDrop={(dy) => moveTo(run.id, dropIndex(order, run.id, dy, frames()))}
              />
            ) : (
              <View style={{ width: 24 }} />
            )}
            <Pressable accessibilityRole="button" onPress={() => onOpen(run)} style={{ flex: 1, minWidth: 0, paddingVertical: spacing.sm }}>
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: base }}>
                {run.title}
              </Text>
              <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                {about.join(". ")}
              </Text>
            </Pressable>
            {asked === run.id ? (
              <>
                <ActionButton label="Bỏ việc này" variant="danger" compact touch={touch} theme={theme} disabled={cancel.isPending} onPress={() => cancel.mutate(run.id)} />
                <ActionButton label="Giữ lại" variant="ghost" compact touch={touch} theme={theme} onPress={() => setAsked(null)} />
              </>
            ) : (
              <>
                {place >= 0 && order.length > 1 ? (
                  <>
                    <IconButton icon="ChevronUp" label={`Đưa ${run.title} lên`} disabled={place === 0} theme={theme} touch={touch} onPress={() => moveTo(run.id, place - 1)} />
                    <IconButton icon="ChevronDown" label={`Đưa ${run.title} xuống`} disabled={place === order.length - 1} theme={theme} touch={touch} onPress={() => moveTo(run.id, place + 1)} />
                  </>
                ) : null}
                <IconButton icon="X" label={`Bỏ ${run.title} khỏi hàng đợi`} theme={theme} touch={touch} onPress={() => setAsked(run.id)} />
              </>
            )}
          </View>
        );
        const landsHere = drag !== null && others[landing] === run.id;
        const landsLast = drag !== null && landing >= others.length && run.id === order[order.length - 1];
        return [...(landsHere ? [line] : []), row, ...(landsLast ? [line] : [])];
      })}
    </View>
  );
}
