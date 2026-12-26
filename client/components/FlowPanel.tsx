import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, forumPostRpc } from "../../shared/contracts";
import { bugLine, FLOW_DIFFICULTY_LABELS, FLOW_PHASE_LABELS, MAX_RETURNS, type FlowState } from "../../shared/flows";
import { forumThreadIdForTask } from "../../shared/forum";
import {
  askingFlows,
  FINAL_STATUS_META,
  FINAL_STEP_META,
  flowCounts,
  flowPhaseTone,
  flowWaitsFor,
  formatMinutes,
} from "../lib/flow-helpers";
import { radius, rail, spacing } from "../lib/ui-tokens";
import { StatusBadge } from "./StatusBadge";
import { ActionButton, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

const time = (iso: string) => iso.slice(11, 19);

/** The question of one flow with a box for the answer. The other flows go on meanwhile. */
function FlowQuestion({ run, flow, theme }: { run: AdeRun; flow: FlowState; theme: Theme }) {
  const toast = useToast();
  const [answer, setAnswer] = useState("");
  const post = useRpc(forumPostRpc);
  const send = useMutation({
    mutationFn: () => post({ runId: run.id, threadId: forumThreadIdForTask(flow.id), body: answer.trim() }),
    onSuccess: () => {
      setAnswer("");
      toast.show(`Đã gửi câu trả lời cho ${flow.id}`, { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const smSize = theme.fontSize?.sm ?? 12;
  const colors = toneColors(theme, "warning");
  const title = run.tasksPlan.find(({ id }) => id === flow.id)?.title ?? "";
  return (
    <View
      style={{
        padding: spacing.md,
        borderRadius: radius.md,
        backgroundColor: colors.bg,
        borderWidth: 1,
        borderColor: colors.border,
        gap: spacing.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="MessageCircleQuestion" size={15} color={colors.fg} />
        <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>
          {flow.id} · {title} cần bạn trả lời
        </Text>
      </View>
      <Markdown>{flow.question?.text ?? "Luồng này cần hướng dẫn để làm tiếp."}</Markdown>
      <TextInput
        value={answer}
        onChangeText={setAnswer}
        multiline
        placeholder="Câu trả lời của bạn…"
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
          fontSize: smSize,
        }}
      />
      <View style={{ flexDirection: "row" }}>
        <ActionButton
          label={send.isPending ? "Đang gửi…" : "Gửi trả lời"}
          icon="Send"
          variant="primary"
          compact
          theme={theme}
          disabled={send.isPending || !answer.trim()}
          onPress={() => send.mutate()}
        />
      </View>
    </View>
  );
}

function List({ label, items, theme }: { label: string; items: readonly string[]; theme: Theme }) {
  const smSize = theme.fontSize?.sm ?? 12;
  if (items.length === 0) return null;
  return (
    <View style={{ gap: 2 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "700" }}>{label}</Text>
      {items.map((item, index) => (
        <Text key={`${index}-${item}`} style={{ color: theme.colors.foreground, fontSize: smSize }}>
          • {item}
        </Text>
      ))}
    </View>
  );
}

function FlowRow({ run, flow, theme }: { run: AdeRun; flow: FlowState; theme: Theme }) {
  const [open, setOpen] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const plan = run.tasksPlan.find(({ id }) => id === flow.id);
  const { contract } = flow;
  const tone = flowPhaseTone(flow.phase);
  const waits = flowWaitsFor(flow, run);
  const proved = flow.formal?.properties.filter(({ status }) => status === "proved").length ?? 0;
  const properties = flow.formal?.properties.length ?? 0;
  return (
    <View
      style={{
        borderRadius: radius.md,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={{ width: rail.width, backgroundColor: toneColors(theme, tone).fg }} />
      <View style={{ flex: 1, padding: spacing.sm, gap: spacing.xs }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen((value) => !value)}
          style={{ gap: 4 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
              {flow.id} · {plan?.title ?? ""}
            </Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            <StatusBadge label={FLOW_PHASE_LABELS[flow.phase]} tone={tone} theme={theme} dot />
            {flow.difficulty === "normal" ? null : (
              <StatusBadge label={FLOW_DIFFICULTY_LABELS[flow.difficulty]} tone="accent" theme={theme} />
            )}
            {flow.returns > 0 ? (
              <StatusBadge label={`Quay về ${flow.returns}/${MAX_RETURNS}`} tone="warning" theme={theme} />
            ) : null}
            {properties > 0 ? (
              <StatusBadge
                label={`AnTT ${proved}/${properties}`}
                tone={proved === properties ? "success" : "neutral"}
                theme={theme}
              />
            ) : null}
            {waits ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{waits}</Text> : null}
          </View>
        </Pressable>
        {open ? (
          <View style={{ gap: spacing.sm, paddingTop: spacing.xs }}>
            {plan ? <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>{plan.description}</Text> : null}
            {flow.evidence ? <List label="Vì sao quay về tranh luận" items={[flow.evidence]} theme={theme} /> : null}
            {contract ? (
              <>
                <List
                  label={flow.version > 0 ? `Contract (bản ${flow.version})` : "Bản nháp contract"}
                  items={[contract.answer, ...(contract.cause ? [`Nguyên nhân: ${contract.cause}`] : [])]}
                  theme={theme}
                />
                <List label="Đầu vào" items={contract.inputs} theme={theme} />
                <List label="Đầu ra" items={contract.outputs} theme={theme} />
                <List label="Mã lỗi" items={contract.errors} theme={theme} />
                <List label="Luật" items={contract.rules.map(({ id, text }) => `${id}: ${text}`)} theme={theme} />
                <List label="Test contract" items={contract.tests.map(({ selector }) => selector)} theme={theme} />
                {contract.noProofReason ? (
                  <List label="Không có gì để chứng minh" items={[contract.noProofReason]} theme={theme} />
                ) : null}
              </>
            ) : null}
            <List label="Bug của luồng" items={flow.bugs.map(bugLine)} theme={theme} />
            <List label="File" items={contract?.files ?? plan?.files ?? []} theme={theme} />
            <List label="Bạn đã trả lời" items={flow.answers} theme={theme} />
            <List
              label="Diễn biến"
              items={flow.history.slice(-8).map(({ at, text }) => `${time(at)} ${text}`)}
              theme={theme}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** Every flow of the job, the test runs and the final tests. */
export function FlowPanel({ run, theme }: { run: AdeRun; theme: Theme }) {
  const board = run.flows;
  if (!board) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const asking = askingFlows(run);
  const batches = board.batches.slice(-5).reverse();
  const { final } = board;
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
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "800" }}>Các luồng</Text>
        <Text style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {flowCounts(board.flows)} · tối đa {board.parallel} agent cùng lúc
        </Text>
      </View>

      {asking.map((flow) => (
        <FlowQuestion key={flow.id} run={run} flow={flow} theme={theme} />
      ))}
      {board.flows.map((flow) => (
        <FlowRow key={flow.id} run={run} flow={flow} theme={theme} />
      ))}

      {batches.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>Các lượt test contract</Text>
          {batches.map((batch) => {
            const passed = batch.flowIds.filter((id) => !batch.failedIds.includes(id));
            const result = !batch.finishedAt
              ? "đang chạy"
              : [
                  passed.length > 0 ? `đạt ${passed.join(", ")}` : "",
                  batch.failedIds.length > 0 ? `lỗi ${batch.failedIds.join(", ")}` : "",
                  formatMinutes(Date.parse(batch.finishedAt) - Date.parse(batch.startedAt)),
                ]
                  .filter(Boolean)
                  .join(" · ");
            return (
              <Text key={batch.id} style={{ color: theme.colors.foreground, fontSize: smSize }}>
                {time(batch.startedAt)} {batch.flowIds.join(" + ")}: {result}
              </Text>
            );
          })}
        </View>
      ) : null}

      {final ? (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "800" }}>
              Test cuối (lần {final.round})
            </Text>
            <StatusBadge {...FINAL_STATUS_META[final.status]} theme={theme} />
          </View>
          {final.steps.map((step) => (
            <View key={step.name} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <StatusBadge {...FINAL_STEP_META[step.status]} theme={theme} />
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                {step.name}
                {step.durationMs !== undefined ? ` · ${formatMinutes(step.durationMs)}` : ""}
              </Text>
            </View>
          ))}
          <List label="Lỗi không thuộc luồng nào" items={final.open} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}
