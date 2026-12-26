import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, directRunRpc } from "../../shared/contracts";
import { clock, directionHint, directionState } from "../lib/direction-helpers";
import { spacing } from "../lib/ui-tokens";
import { ActionButton, fontSizes } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

const WHOLE_JOB = "Cả việc";

const flowTitle = (run: AdeRun, id: string): string => run.tasksPlan.find((task) => task.id === id)?.title ?? id;

/** Tells the running job, or the flow that is open, what to do differently. Always at the bottom of the job. */
export function DirectionDock({
  run,
  target,
  onClearTarget,
  theme,
  touch,
}: {
  run: AdeRun;
  /** Null: the whole job. */
  target: string | null;
  onClearTarget: () => void;
  theme: Theme;
  touch: boolean;
}) {
  const toast = useToast();
  const [text, setText] = useState("");
  const direct = useRpc(directRunRpc);
  const send = useMutation({
    mutationFn: () => direct({ runId: run.id, text: text.trim(), ...(target ? { flowId: target } : {}) }),
    onSuccess: () => {
      setText("");
      toast.show("Đã gửi chỉ đạo", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const { sm, base } = fontSizes(theme);
  const ready = text.trim().length > 0 && !send.isPending;
  const flow = run.flows?.flows.find(({ id }) => id === target);
  return (
    <View style={{ width: "100%", maxWidth: 1080, alignSelf: "center", gap: spacing.xs }}>
      {text.trim() ? (
        <Text style={{ paddingHorizontal: 14, color: theme.colors.foregroundMuted, fontSize: sm }}>{directionHint(run, flow)}</Text>
      ) : null}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          padding: 6,
          paddingLeft: 12,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={target ? `Gửi cho ${flowTitle(run, target)}. Đổi về cả việc` : "Gửi cho cả việc"}
          disabled={!target}
          onPress={onClearTarget}
          hitSlop={8}
          style={{
            flexShrink: 1,
            maxWidth: touch ? 120 : 260,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: sm }}>
            {target ? flowTitle(run, target) : WHOLE_JOB}
          </Text>
          {target ? <Icon name="X" size={12} color={theme.colors.foregroundMuted} /> : null}
        </Pressable>
        <TextInput
          value={text}
          onChangeText={setText}
          onSubmitEditing={() => {
            if (ready) send.mutate();
          }}
          maxLength={4000}
          accessibilityLabel="Nội dung chỉ đạo"
          placeholder="Chỉ đạo ADE, ví dụ: chỉ làm phần web"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{ flex: 1, minWidth: 0, minHeight: touch ? 44 : 34, color: theme.colors.foreground, fontSize: touch ? 16 : base }}
        />
        <ActionButton
          label={send.isPending ? "Đang gửi…" : "Gửi"}
          accessibilityLabel="Gửi chỉ đạo"
          variant="primary"
          touch={touch}
          theme={theme}
          disabled={!ready}
          onPress={() => send.mutate()}
        />
      </View>
    </View>
  );
}

/** What the person told the job before, newest first, and what came of it. */
export function DirectionHistory({ run, theme }: { run: AdeRun; theme: Theme }) {
  const said = [...(run.directives ?? [])].reverse();
  if (said.length === 0) return null;
  const { sm, base } = fontSizes(theme);
  return (
    <View style={{ gap: spacing.md, paddingTop: spacing.md, paddingHorizontal: spacing.md }}>
      <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>Bạn đã chỉ đạo</Text>
      {said.map((directive) => (
        <View key={directive.id} style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: base }}>{directive.text}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
            {clock(directive.at)}, {directive.flowId ? flowTitle(run, directive.flowId) : "cả việc"}. {directionState(run, directive).text}
          </Text>
        </View>
      ))}
    </View>
  );
}
