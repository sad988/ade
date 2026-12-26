import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, forumPostRpc } from "../../shared/contracts";
import type { FlowState, PersonQuestion } from "../../shared/flows";
import { forumThreadIdForTask } from "../../shared/forum";
import { choicesOf } from "../lib/direction-helpers";
import { radius, spacing } from "../lib/ui-tokens";
import { StatusBadge } from "./StatusBadge";
import { ActionButton, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

/**
 * The question of one flow: one sentence, the answers to press, and ADE's advice. The other flows go on meanwhile.
 * Give it a `key` per question, so what was typed or sent does not stay for the next one.
 */
export function FlowQuestion({ run, flow, theme, touch }: { run: AdeRun; flow: FlowState; theme: Theme; touch: boolean }) {
  const toast = useToast();
  const question: PersonQuestion = flow.question ?? { text: "Luồng này cần hướng dẫn để làm tiếp.", options: [] };
  const choices = choicesOf(question);
  const [answer, setAnswer] = useState("");
  const [writing, setWriting] = useState(choices.length === 0);
  const [showDetails, setShowDetails] = useState(false);
  const post = useRpc(forumPostRpc);
  const send = useMutation({
    mutationFn: (body: string) => post({ runId: run.id, threadId: forumThreadIdForTask(flow.id), body }),
    onSuccess: () => toast.show(`Đã gửi câu trả lời cho ${flow.id}`, { variant: "success" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const colors = toneColors(theme, "warning");
  const title = run.tasksPlan.find(({ id }) => id === flow.id)?.title ?? "";
  // The flow takes the answer a moment later; until then the question is still on the board.
  const busy = send.isPending || send.isSuccess;
  return (
    <View
      style={{
        padding: spacing.md,
        borderRadius: radius.lg,
        backgroundColor: colors.bg,
        borderWidth: 1,
        borderColor: colors.border,
        gap: spacing.sm,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
        <StatusBadge label={`${flow.id} đang hỏi`} tone="warning" theme={theme} />
        <Text style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>{title}</Text>
      </View>
      {choices.length > 0 ? (
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize + 2, fontWeight: "700" }}>{question.text}</Text>
      ) : (
        <Markdown>{question.text}</Markdown>
      )}

      {choices.map((choice) => (
        <Pressable
          key={choice.answer}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => send.mutate(choice.answer)}
          style={({ pressed }) => ({
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: choice.recommended ? colors.fg : theme.colors.border,
            backgroundColor: theme.colors.surface1,
            opacity: busy ? 0.45 : pressed ? 0.75 : 1,
            gap: 2,
          })}
        >
          {choice.recommended ? <Text style={{ color: colors.fg, fontSize: smSize, fontWeight: "700" }}>Đề xuất</Text> : null}
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>{choice.answer}</Text>
          {choice.note ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{choice.note}</Text> : null}
        </Pressable>
      ))}

      {send.isSuccess ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          Đã gửi: {send.variables}. {flow.id} đang nhận câu trả lời…
        </Text>
      ) : writing ? (
        <View style={{ gap: spacing.sm }}>
          <TextInput
            value={answer}
            onChangeText={setAnswer}
            multiline
            accessibilityLabel={`Câu trả lời cho ${flow.id}`}
            placeholder="Câu trả lời của bạn"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              minHeight: 60,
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
          <View style={{ flexDirection: "row" }}>
            <ActionButton
              label={send.isPending ? "Đang gửi…" : "Gửi trả lời"}
              icon="Send"
              variant="primary"
              compact
              touch={touch}
              theme={theme}
              disabled={busy || !answer.trim()}
              onPress={() => send.mutate(answer.trim())}
            />
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row" }}>
          <ActionButton label="Trả lời khác…" variant="ghost" compact touch={touch} theme={theme} disabled={busy} onPress={() => setWriting(true)} />
        </View>
      )}

      {question.details ? (
        <View style={{ gap: spacing.xs }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showDetails }}
            onPress={() => setShowDetails((value) => !value)}
            hitSlop={8}
            style={{ flexDirection: "row", alignItems: "center", gap: spacing.xs, alignSelf: "flex-start" }}
          >
            <Icon name={showDetails ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Xem căn cứ</Text>
          </Pressable>
          {showDetails ? <Markdown>{question.details}</Markdown> : null}
        </View>
      ) : null}
    </View>
  );
}
