import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Text, View } from "react-native";
import { type AdeRun, approveRunRpc, continueRunRpc } from "../../shared/contracts";
import { spacing } from "../lib/ui-tokens";
import { ActionButton, fontSizes, inputStyle, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

/** Something only the person can move on. The one place with a colored background, so it is seen first. */
export function AskCard({
  from,
  question,
  tone = "warning",
  theme,
  children,
}: {
  from?: ReactNode;
  question?: string | undefined;
  tone?: "warning" | "danger";
  theme: Theme;
  children: ReactNode;
}) {
  const { sm, lg } = fontSizes(theme);
  return (
    <View style={{ borderRadius: 12, paddingVertical: 14, paddingHorizontal: 18, gap: spacing.sm, backgroundColor: toneColors(theme, tone).bg }}>
      {from ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{from}</Text> : null}
      {question ? (
        <Text style={{ maxWidth: 720, color: theme.colors.foreground, fontSize: lg, fontWeight: "600" }}>{question}</Text>
      ) : null}
      {children}
    </View>
  );
}

const DECISION_TOAST = { approve: "Đã nhận kết quả", revise: "Đã gửi yêu cầu sửa", cancel: "Đã hủy việc" } as const;

/** The result of a job that ADE could not accept by itself. */
export function ResultQuestion({ run, theme, touch, from }: { run: AdeRun; theme: Theme; touch: boolean; from?: ReactNode }) {
  const toast = useToast();
  const [note, setNote] = useState("");
  const approve = useRpc(approveRunRpc);
  const decide = useMutation({
    mutationFn: (decision: keyof typeof DECISION_TOAST) => approve({ runId: run.id, decision, note: note.trim() || undefined }),
    onSuccess: (_result, decision) => {
      setNote("");
      toast.show(DECISION_TOAST[decision], { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  if (!run.pendingGate) return null;
  return (
    <AskCard from={from} question="Bạn có nhận kết quả này không?" theme={theme}>
      <Markdown>{run.pendingGate.summary}</Markdown>
      <TextInput
        value={note}
        onChangeText={setNote}
        multiline
        accessibilityLabel="Cần sửa gì"
        placeholder="Cần sửa gì, nếu bạn chọn Sửa thêm"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={inputStyle(theme, touch)}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        <ActionButton label="Nhận kết quả" variant="primary" touch={touch} theme={theme} disabled={decide.isPending} onPress={() => decide.mutate("approve")} />
        <ActionButton label="Sửa thêm" touch={touch} theme={theme} disabled={decide.isPending} onPress={() => decide.mutate("revise")} />
        <ActionButton label="Hủy việc" variant="ghost" touch={touch} theme={theme} disabled={decide.isPending} onPress={() => decide.mutate("cancel")} />
      </View>
    </AskCard>
  );
}

/** A job that stopped on an error, with the way to go on. */
export function StoppedCard({ run, theme, touch }: { run: AdeRun; theme: Theme; touch: boolean }) {
  const toast = useToast();
  const goOn = useRpc(continueRunRpc);
  const send = useMutation({
    mutationFn: () => goOn({ runId: run.id }),
    onSuccess: () => toast.show("Đã chạy tiếp", { variant: "success" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const flows = run.flows?.flows ?? [];
  const passed = flows.filter(({ phase }) => phase === "passed").length;
  return (
    <AskCard question={run.error ?? "Việc dừng vì lỗi."} tone="danger" theme={theme}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).base }}>
        {flows.length === 0
          ? "Việc chưa chia luồng nên sẽ bắt đầu lại từ bước phân tích."
          : `${passed}/${flows.length} luồng đã đạt được giữ nguyên, các luồng khác làm tiếp từ chỗ dừng.`}
      </Text>
      <View style={{ flexDirection: "row" }}>
        <ActionButton
          label={send.isPending ? "Đang chạy tiếp…" : "Chạy tiếp"}
          variant="primary"
          touch={touch}
          theme={theme}
          disabled={send.isPending || send.isSuccess}
          onPress={() => send.mutate()}
        />
      </View>
    </AskCard>
  );
}
