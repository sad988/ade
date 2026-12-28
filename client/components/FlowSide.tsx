import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { AdeRun } from "../../shared/contracts";
import { bugLine, FLOW_DIFFICULTY_LABELS, type FlowState, MAX_RETURNS } from "../../shared/flows";
import { clock } from "../lib/direction-helpers";
import { flowFindings, flowStateText } from "../lib/flow-helpers";
import { spacing } from "../lib/ui-tokens";
import { fontSizes, IconButton } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

function Section({ title, theme, children }: { title: string; theme: Theme; children: ReactNode }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSizes(theme).base, fontWeight: "600" }}>{title}</Text>
      {children}
    </View>
  );
}

function Lines({ title, items, theme, mono }: { title: string; items: readonly string[]; theme: Theme; mono?: boolean }) {
  if (items.length === 0) return null;
  const { sm, base } = fontSizes(theme);
  return (
    <Section title={title} theme={theme}>
      {items.map((item, index) => (
        <Text
          key={`${index}-${item}`}
          selectable
          style={{ color: theme.colors.foreground, fontSize: mono ? sm : base, ...(mono ? { fontFamily: "monospace" } : {}) }}
        >
          {item}
        </Text>
      ))}
    </Section>
  );
}

function Rules({ flow, theme }: { flow: FlowState; theme: Theme }) {
  const { base, sm } = fontSizes(theme);
  const properties = flow.formal?.properties ?? [];
  const rules = flow.contract?.rules ?? [];
  if (rules.length === 0 && properties.length === 0) return null;
  const proved = properties.filter(({ status }) => status === "proved").length;
  return (
    <>
      <Lines title="Luật" items={rules.map(({ text }) => text)} theme={theme} />
      {properties.length > 0 ? (
        <Section title={`Đã chứng minh ${proved}/${properties.length}`} theme={theme}>
          {properties.map(({ id, statement, status }) => (
            <View key={id} style={{ flexDirection: "row", gap: 9 }}>
              <View style={{ paddingTop: 3 }}>
                <Icon
                  name={status === "proved" ? "Check" : "Circle"}
                  size={14}
                  color={status === "proved" ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
                />
              </View>
              <Text style={{ flex: 1, color: status === "proved" ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: base }}>
                {statement}
              </Text>
            </View>
          ))}
        </Section>
      ) : null}
      {flow.contract?.noProofReason ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>Không có gì để chứng minh: {flow.contract.noProofReason}</Text>
      ) : null}
    </>
  );
}

/** Everything about one flow, next to the list. */
export function FlowSide({ run, flow, onClose, theme, touch }: { run: AdeRun; flow: FlowState; onClose: () => void; theme: Theme; touch: boolean }) {
  const { sm, base, lg } = fontSizes(theme);
  const plan = run.tasksPlan.find(({ id }) => id === flow.id);
  const { contract } = flow;
  const facts = [
    flowStateText(flow, run),
    ...(flow.difficulty === "normal" ? [] : [FLOW_DIFFICULTY_LABELS[flow.difficulty].toLowerCase()]),
    ...(flow.returns > 0 ? [`làm lại ${flow.returns}/${MAX_RETURNS} lần`] : []),
    ...(flow.consensusStrikes > 0 ? [`phản biện không bằng chứng ×${flow.consensusStrikes}`] : []),
    ...(flow.blockingFindings > 0 ? [`phản biện: ${flow.productiveFindings}/${flow.blockingFindings} phát hiện đổi contract`] : []),
    ...(flow.reopenHits + flow.reopenMisses > 0 ? [`reopen ${flow.reopenHits} đúng, ${flow.reopenMisses} sai`] : []),
    ...(flow.testEdits.length > 0 ? [`sửa ${flow.testEdits.length} test có sẵn`] : []),
    ...(flow.weakenedTests.length > 0 ? [`làm yếu ${flow.weakenedTests.length} test đã có`] : []),
  ];
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 20 }}>
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.sm }}>
          <Text style={{ flex: 1, paddingTop: 5, color: theme.colors.foreground, fontSize: lg, fontWeight: "600" }}>{plan?.title ?? flow.id}</Text>
          <IconButton icon="X" label="Đóng chi tiết luồng" onPress={onClose} theme={theme} touch={touch} />
        </View>
        <Text style={{ color: flow.phase === "asking" ? theme.colors.statusWarning : theme.colors.foregroundMuted, fontSize: sm }}>
          {facts.join(", ")}
        </Text>
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{flow.id}</Text>
      </View>
      {plan?.description ? <Text style={{ color: theme.colors.foreground, fontSize: base }}>{plan.description}</Text> : null}
      <Lines title="Vì sao làm lại" items={flow.evidence ? [flow.evidence] : []} theme={theme} />
      {contract ? (
        <>
          <Lines
            title={flow.version > 0 ? "Đã thống nhất" : "Bản nháp đang tranh luận"}
            items={[contract.answer, ...(contract.cause ? [`Nguyên nhân: ${contract.cause}`] : [])]}
            theme={theme}
          />
          <Lines title="Đầu vào" items={contract.inputs} theme={theme} />
          <Lines title="Đầu ra" items={contract.outputs} theme={theme} />
          <Lines title="Mã lỗi" items={contract.errors} theme={theme} />
        </>
      ) : null}
      <Rules flow={flow} theme={theme} />
      <Lines title="Test" items={contract?.tests.map(({ selector }) => selector) ?? []} theme={theme} mono />
      <Lines title="Bug đã gặp" items={flow.bugs.map(bugLine)} theme={theme} />
      {flowFindings(flow).map(({ title, items }) => (
        <Lines key={title} title={title} items={items} theme={theme} />
      ))}
      <Lines title="File" items={contract?.files ?? plan?.files ?? []} theme={theme} mono />
      {flow.score ? (
        <Section title={`Điểm ${flow.score.value}/100`} theme={theme}>
          {flow.score.parts.map((part) => (
            <Text key={part.id} style={{ color: part.points < 0 ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: sm }}>
              {part.points > 0 ? "+" : ""}
              {part.points} · {part.text}
            </Text>
          ))}
        </Section>
      ) : null}
      <Lines title="Bạn đã trả lời" items={flow.answers} theme={theme} />
      <Lines title="Diễn biến" items={flow.history.slice(-8).reverse().map(({ at, text }) => `${clock(at)}  ${text}`)} theme={theme} />
    </ScrollView>
  );
}
