import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AdeRun } from "../../shared/contracts";
import { caseProgress, finalCases, type FlowState } from "../../shared/flows";
import { isTerminalRunStatus } from "../lib/ade-helpers";
import { FINAL_STATUS_META, FINAL_STEP_META, flowStateText, formatMinutes } from "../lib/flow-helpers";
import { spacing } from "../lib/ui-tokens";
import { FLOW_STEPS, sortFlows, stepMarks } from "../lib/work-helpers";
import { StepBars } from "./FlowMarks";
import { fontSizes, toneColors } from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];

/** How the table fits its place: `line` next to an open flow leaves the names more room, `stacked` is for phones. */
export type TableFit = "wide" | "line" | "stacked";

const COLUMNS = { wide: { steps: 324, status: 184 }, line: { steps: 190, status: 144 } } as const;

function FlowRow({
  run,
  flow,
  selected,
  onPress,
  fit,
  theme,
}: {
  run: AdeRun;
  flow: FlowState;
  selected: boolean;
  onPress: () => void;
  fit: TableFit;
  theme: Theme;
}) {
  const { sm, base } = fontSizes(theme);
  const title = run.tasksPlan.find(({ id }) => id === flow.id)?.title ?? flow.id;
  const status = (
    <Text
      numberOfLines={1}
      style={{
        ...(fit === "stacked" ? { flexShrink: 0, maxWidth: "50%" } : { width: COLUMNS[fit].status }),
        color: flow.phase === "asking" ? theme.colors.statusWarning : theme.colors.foregroundMuted,
        fontSize: sm,
      }}
    >
      {flowStateText(flow, run)}
    </Text>
  );
  const name = (
    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: base }}>
      {title}
    </Text>
  );
  const bars = <StepBars marks={stepMarks(flow, isTerminalRunStatus(run.status))} theme={theme} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: fit === "stacked" ? 50 : 36,
        justifyContent: "center",
        paddingHorizontal: spacing.md,
        borderRadius: 8,
        backgroundColor: selected ? theme.colors.surface2 : pressed ? theme.colors.surface1 : "transparent",
      })}
    >
      {fit === "stacked" ? (
        <View style={{ gap: 7 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
            {name}
            {status}
          </View>
          {bars}
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 20 }}>
          {name}
          <View style={{ width: COLUMNS[fit].steps }}>{bars}</View>
          {status}
        </View>
      )}
    </Pressable>
  );
}

function Header({ fit, theme }: { fit: "wide" | "line"; theme: Theme }) {
  const style = { color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).sm } as const;
  return (
    <View style={{ flexDirection: "row", gap: 20, paddingHorizontal: spacing.md, paddingVertical: 6 }}>
      <Text style={{ ...style, flex: 1 }}>Luồng</Text>
      <View style={{ width: COLUMNS[fit].steps, flexDirection: "row", gap: 3 }}>
        {(fit === "wide" ? FLOW_STEPS : ["Các bước"]).map((step) => (
          <Text key={step} numberOfLines={1} style={{ ...style, flex: 1 }}>
            {step}
          </Text>
        ))}
      </View>
      <Text style={{ ...style, width: COLUMNS[fit].status }}>Trạng thái</Text>
    </View>
  );
}

const MAX_SHOWN_CASES = 20;

function FinalTests({ run, theme }: { run: AdeRun; theme: Theme }) {
  const board = run.flows!;
  const { sm } = fontSizes(theme);
  const muted = { color: theme.colors.foregroundMuted, fontSize: sm } as const;
  const { final } = board;
  return (
    <View style={{ marginTop: spacing.md, paddingTop: 14, paddingHorizontal: spacing.md, borderTopWidth: 1, borderColor: theme.colors.border, gap: spacing.sm }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 28, rowGap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: sm, fontWeight: "600" }}>Test cuối</Text>
        {final ? (
          <>
            {final.steps.map(({ name, status, durationMs, cases, leftMs, old }) => (
              <Text key={name} style={muted}>
                {name}:{" "}
                <Text style={{ color: toneColors(theme, FINAL_STEP_META[status].tone === "accent" ? "neutral" : FINAL_STEP_META[status].tone).fg }}>
                  {FINAL_STEP_META[status].label.toLowerCase()}
                </Text>
                {cases || old ? `, ${caseProgress({ cases, leftMs, old })}` : ""}
                {durationMs === undefined ? "" : `, ${formatMinutes(durationMs)}`}
              </Text>
            ))}
            <Text style={muted}>
              Lần {final.round}: {FINAL_STATUS_META[final.status].label.toLowerCase()}
            </Text>
          </>
        ) : (
          <Text style={muted}>{isTerminalRunStatus(run.status) ? "Chưa chạy" : "Bắt đầu khi mọi luồng đạt"}</Text>
        )}
        {(() => {
          const scores = board.flows.map(({ score }) => score?.value).filter((value): value is number => value !== undefined);
          return scores.length > 0 ? (
            <Text style={muted}>
              Điểm TB: {Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length)}/100
            </Text>
          ) : null;
        })()}
      </View>
      {[...finalCases(final, "failed"), ...finalCases(final, "undecided")].slice(0, MAX_SHOWN_CASES).map(({ id, step, status, why }) => (
        <Text key={`${step} ${id} ${status}`} style={{ color: status === "failed" ? theme.colors.statusDanger : theme.colors.statusWarning, fontSize: sm }}>
          {id}: {status === "failed" ? "đỏ" : "chờ bạn chốt"}
          {why ? `, ${why}` : ""}
        </Text>
      ))}
      {final?.open.map((failure) => (
        <Text key={failure} style={{ color: theme.colors.statusDanger, fontSize: sm }}>
          {failure}
        </Text>
      ))}
    </View>
  );
}

/** Every flow of the job on one line each; what is done folds away. */
export function FlowTable({
  run,
  selected,
  onSelect,
  fit,
  theme,
}: {
  run: AdeRun;
  selected: string | null;
  onSelect: (flowId: string | null) => void;
  fit: TableFit;
  theme: Theme;
}) {
  const [showPassed, setShowPassed] = useState(false);
  const flows = run.flows?.flows ?? [];
  if (flows.length === 0) return null;
  const open = sortFlows(flows.filter(({ phase }) => phase !== "passed"));
  const passed = flows.filter(({ phase }) => phase === "passed");
  const unfolded = showPassed || open.length === 0;
  const row = (flow: FlowState) => (
    <FlowRow
      key={flow.id}
      run={run}
      flow={flow}
      selected={flow.id === selected}
      onPress={() => onSelect(flow.id === selected ? null : flow.id)}
      fit={fit}
      theme={theme}
    />
  );
  return (
    <View>
      {fit === "stacked" ? null : <Header fit={fit} theme={theme} />}
      {open.map(row)}
      {passed.length > 0 && open.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: unfolded }}
          onPress={() => setShowPassed((was) => !was)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: fit === "stacked" ? 44 : 38, paddingHorizontal: spacing.md }}
        >
          <Icon name={unfolded ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).base }}>{passed.length} luồng đã đạt</Text>
        </Pressable>
      ) : null}
      {unfolded ? passed.map(row) : null}
      <FinalTests run={run} theme={theme} />
    </View>
  );
}
