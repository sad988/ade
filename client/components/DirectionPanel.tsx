import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type RefObject, useState } from "react";
import { Pressable, Text, type TextInput as NativeTextInput, View } from "react-native";
import { type AdeRun, continueRunRpc, directRunRpc } from "../../shared/contracts";
import { canDirect, clock, directionHint, directionState } from "../lib/direction-helpers";
import { radius, spacing } from "../lib/ui-tokens";
import { StatusBadge } from "./StatusBadge";
import { ActionButton, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

const WHOLE_JOB = "Cả job";

/** Whom the direction is for: a line that opens into the list of flows. */
function TargetPicker({
  run,
  target,
  onChange,
  theme,
  touch,
}: {
  run: AdeRun;
  target: string | null;
  onChange: (flowId: string | null) => void;
  theme: Theme;
  touch: boolean;
}) {
  const [open, setOpen] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const flows = run.flows?.flows ?? [];
  const labelOf = (id: string) => `${id} · ${run.tasksPlan.find((task) => task.id === id)?.title ?? ""}`;
  const rows = [{ id: null, label: WHOLE_JOB }, ...flows.map(({ id }) => ({ id, label: labelOf(id) }))];
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Gửi cho</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Gửi cho ${target ? labelOf(target) : WHOLE_JOB}`}
          accessibilityState={{ expanded: open, disabled: flows.length === 0 }}
          disabled={flows.length === 0}
          onPress={() => setOpen((value) => !value)}
          style={{
            flexShrink: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.xs,
            minHeight: touch ? 44 : 32,
            paddingHorizontal: spacing.md,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
            {target ? labelOf(target) : WHOLE_JOB}
          </Text>
          {flows.length > 0 ? <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} /> : null}
        </Pressable>
      </View>
      {open ? (
        <View style={{ borderRadius: radius.md, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, overflow: "hidden" }}>
          {rows.map(({ id, label }) => (
            <Pressable
              key={id ?? "job"}
              accessibilityRole="button"
              accessibilityState={{ selected: id === target }}
              onPress={() => {
                onChange(id);
                setOpen(false);
              }}
              style={({ pressed }) => ({
                minHeight: touch ? 44 : 32,
                justifyContent: "center",
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.xs,
                backgroundColor: id === target || pressed ? theme.colors.surface2 : "transparent",
              })}
            >
              <Text style={{ color: id === target ? theme.colors.accent : theme.colors.foreground, fontSize: smSize }}>{label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** Tells the running job, or one flow, what to do differently, and lists what was said before. */
export function DirectionPanel({
  run,
  target,
  onTarget,
  inputRef,
  theme,
  touch,
}: {
  run: AdeRun;
  /** Null: the whole job. */
  target: string | null;
  onTarget: (flowId: string | null) => void;
  inputRef: RefObject<NativeTextInput | null>;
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
      onTarget(null);
      toast.show("Đã gửi chỉ đạo", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const said = [...(run.directives ?? [])].reverse();
  const open = canDirect(run);
  if (!open && said.length === 0) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const flow = run.flows?.flows.find(({ id }) => id === target);
  return (
    <View
      style={{
        padding: spacing.md,
        borderRadius: radius.lg,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        gap: spacing.sm,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "800" }}>Chỉ đạo</Text>
      {open ? (
        <>
          <TextInput
            ref={inputRef}
            value={text}
            onChangeText={setText}
            multiline
            maxLength={4000}
            accessibilityLabel="Nội dung chỉ đạo"
            placeholder="Ví dụ: Chỉ làm tài sản kỹ thuật, không làm Xe"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              minHeight: 44,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: radius.md,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
              fontSize: baseSize,
              textAlignVertical: "top",
            }}
          />
          <TargetPicker run={run} target={flow ? target : null} onChange={onTarget} theme={theme} touch={touch} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
            <Text style={{ flexGrow: 1, flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>{directionHint(run, flow)}</Text>
            <ActionButton
              label={send.isPending ? "Đang gửi…" : "Gửi chỉ đạo"}
              icon="Send"
              variant="primary"
              compact
              touch={touch}
              theme={theme}
              disabled={send.isPending || !text.trim()}
              onPress={() => send.mutate()}
            />
          </View>
        </>
      ) : null}
      {said.map((directive, index) => {
        const state = directionState(run, directive);
        return (
          <View
            key={directive.id}
            style={{ gap: 2, paddingTop: spacing.sm, borderTopWidth: index > 0 || open ? 1 : 0, borderTopColor: theme.colors.border }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>{directive.text}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {clock(directive.at)} · {directive.flowId ?? WHOLE_JOB} ·{" "}
              <Text style={{ color: state.open ? theme.colors.accent : theme.colors.foregroundMuted }}>{state.text}</Text>
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/** A job that stopped on an error, with the way to go on. */
export function StoppedCard({ run, theme, touch }: { run: AdeRun; theme: Theme; touch: boolean }) {
  const toast = useToast();
  const goOn = useRpc(continueRunRpc);
  const send = useMutation({
    mutationFn: () => goOn({ runId: run.id }),
    onSuccess: () => toast.show("Job chạy tiếp", { variant: "success" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const colors = toneColors(theme, "danger");
  const flows = run.flows?.flows ?? [];
  const passed = flows.filter(({ phase }) => phase === "passed").length;
  return (
    <View
      style={{ padding: spacing.md, borderRadius: radius.lg, backgroundColor: colors.bg, borderWidth: 1, borderColor: colors.border, gap: spacing.sm }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <StatusBadge label="Đã dừng" tone="danger" theme={theme} />
        {passed > 0 ? (
          <Text style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {passed}/{flows.length} luồng đã đạt và được giữ nguyên
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>{run.error ?? "Job dừng vì lỗi."}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
        <ActionButton
          label={send.isPending ? "Đang chạy tiếp…" : "Chạy tiếp"}
          icon="Play"
          variant="primary"
          compact
          touch={touch}
          theme={theme}
          disabled={send.isPending || send.isSuccess}
          onPress={() => send.mutate()}
        />
        <Text style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {flows.length > 0 ? "Làm tiếp từ chỗ dừng, không làm lại luồng đã đạt" : "Job chưa chia luồng nên bắt đầu lại từ bước phân tích"}
        </Text>
      </View>
    </View>
  );
}
