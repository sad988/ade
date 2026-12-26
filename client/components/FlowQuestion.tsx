import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, forumPostRpc } from "../../shared/contracts";
import type { FlowState, PersonQuestion } from "../../shared/flows";
import { forumThreadIdForTask } from "../../shared/forum";
import { choicesOf } from "../lib/direction-helpers";
import { spacing } from "../lib/ui-tokens";
import { AskCard } from "./AskCard";
import { ActionButton, fontSizes, inputStyle, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

/**
 * The question of one flow: one sentence, the answers to press, and ADE's advice. The other flows go on meanwhile.
 * Give it a `key` per question, so what was typed or sent does not stay for the next one.
 */
export function FlowQuestion({
  run,
  flow,
  theme,
  touch,
  from,
}: {
  run: AdeRun;
  flow: FlowState;
  theme: Theme;
  touch: boolean;
  /** Where the question comes from; default: the name of the flow. */
  from?: ReactNode;
}) {
  const toast = useToast();
  const question: PersonQuestion = flow.question ?? { text: "Luồng này cần hướng dẫn để làm tiếp.", options: [] };
  const choices = choicesOf(question);
  const [answer, setAnswer] = useState("");
  const [writing, setWriting] = useState(choices.length === 0);
  const [showDetails, setShowDetails] = useState(false);
  const post = useRpc(forumPostRpc);
  const send = useMutation({
    mutationFn: (body: string) => post({ runId: run.id, threadId: forumThreadIdForTask(flow.id), body }),
    onSuccess: () => toast.show(`Đã gửi câu trả lời`, { variant: "success" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const { sm, base } = fontSizes(theme);
  const colors = toneColors(theme, "warning");
  const title = run.tasksPlan.find(({ id }) => id === flow.id)?.title ?? flow.id;
  // The flow takes the answer a moment later; until then the question is still on the board.
  const busy = send.isPending || send.isSuccess;
  return (
    <AskCard from={from ?? title} question={choices.length > 0 ? question.text : undefined} theme={theme}>
      {choices.length > 0 ? null : <Markdown>{question.text}</Markdown>}
      {send.isSuccess ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: base }}>Đã gửi: {send.variables}</Text>
      ) : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
          {choices.map((choice) => (
            <Pressable
              key={choice.answer}
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => send.mutate(choice.answer)}
              style={({ pressed }) => ({
                maxWidth: 420,
                minHeight: touch ? 44 : 34,
                justifyContent: "center",
                paddingHorizontal: 14,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                opacity: busy ? 0.45 : 1,
                gap: 2,
              })}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
                {choice.answer}
                {choice.recommended ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm, fontWeight: "400" }}> ADE đề xuất</Text>
                ) : null}
              </Text>
              {choice.note ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{choice.note}</Text> : null}
            </Pressable>
          ))}
          {writing ? null : (
            <ActionButton label="Trả lời khác" variant="ghost" touch={touch} theme={theme} disabled={busy} onPress={() => setWriting(true)} />
          )}
        </View>
      )}

      {writing && !send.isSuccess ? (
        <View style={{ flexDirection: "row", alignItems: "flex-end", gap: spacing.sm }}>
          <TextInput
            value={answer}
            onChangeText={setAnswer}
            multiline
            accessibilityLabel={`Câu trả lời cho ${title}`}
            placeholder="Câu trả lời của bạn"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{ ...inputStyle(theme, touch), flex: 1, minHeight: 40, textAlignVertical: "top" }}
          />
          <ActionButton
            label={send.isPending ? "Đang gửi…" : "Gửi"}
            variant="primary"
            touch={touch}
            theme={theme}
            disabled={busy || !answer.trim()}
            onPress={() => send.mutate(answer.trim())}
          />
        </View>
      ) : null}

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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>Xem căn cứ</Text>
          </Pressable>
          {showDetails ? <Markdown>{question.details}</Markdown> : null}
        </View>
      ) : null}
    </AskCard>
  );
}
