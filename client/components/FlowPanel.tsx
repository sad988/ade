import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, Text, type TextInput as NativeTextInput, View } from "react-native";
import type { AdeRun } from "../../shared/contracts";
import { bugLine, FLOW_DIFFICULTY_LABELS, FLOW_PHASE_LABELS, MAX_RETURNS, type FlowState } from "../../shared/flows";
import { canDirect, clock } from "../lib/direction-helpers";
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
import { DirectionPanel } from "./DirectionPanel";
import { FlowQuestion } from "./FlowQuestion";
import { StatusBadge } from "./StatusBadge";
import { ActionButton, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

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

function FlowRow({
  run,
  flow,
  theme,
  touch,
  onDirect,
}: {
  run: AdeRun;
  flow: FlowState;
  theme: Theme;
  touch: boolean;
  /** Absent when the job takes no directions now. */
  onDirect?: (() => void) | undefined;
}) {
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
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen((value) => !value)}
            style={{ flex: 1, gap: 4 }}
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
          {onDirect ? (
            <ActionButton
              label="Chỉ đạo"
              accessibilityLabel={`Chỉ đạo ${flow.id}`}
              variant="ghost"
              compact
              touch={touch}
              theme={theme}
              onPress={onDirect}
            />
          ) : null}
        </View>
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
              items={flow.history.slice(-8).map(({ at, text }) => `${clock(at)} ${text}`)}
              theme={theme}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** The questions of the flows, directions to the job, and the flows themselves. */
export function FlowPanel({ run, theme, touch }: { run: AdeRun; theme: Theme; touch: boolean }) {
  const [target, setTarget] = useState<string | null>(null);
  const input = useRef<NativeTextInput>(null);
  const directFlow = (id: string) => {
    setTarget(id);
    input.current?.focus();
  };
  return (
    <>
      {askingFlows(run).map((flow) => (
        <FlowQuestion key={`${flow.id}-${flow.question?.askedAt}`} run={run} flow={flow} theme={theme} touch={touch} />
      ))}
      <DirectionPanel run={run} target={target} onTarget={setTarget} inputRef={input} theme={theme} touch={touch} />
      <FlowBoardCard run={run} theme={theme} touch={touch} onDirect={canDirect(run) ? directFlow : undefined} />
    </>
  );
}

/** Every flow of the job, the test runs and the final tests. */
function FlowBoardCard({
  run,
  theme,
  touch,
  onDirect,
}: {
  run: AdeRun;
  theme: Theme;
  touch: boolean;
  onDirect: ((flowId: string) => void) | undefined;
}) {
  const board = run.flows;
  if (!board) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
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

      {board.flows.map((flow) => (
        <FlowRow key={flow.id} run={run} flow={flow} theme={theme} touch={touch} onDirect={onDirect ? () => onDirect(flow.id) : undefined} />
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
                {clock(batch.startedAt)} {batch.flowIds.join(" + ")}: {result}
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
