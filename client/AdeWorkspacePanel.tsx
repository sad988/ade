import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { adeEventsSub, type AdeRunSummary, listRunsRpc } from "../shared/contracts";
import { ActionButton, EmptyState, ProgressBar, StatusDot, toneColors, type UiTone } from "./components/ui-primitives";
import { NewRunForm } from "./components/NewRunForm";
import { runStatusMeta, StatusBadge } from "./components/StatusBadge";
import { relativeTime } from "./lib/queue-helpers";
import { askingLabel, countRunsByLane, progressRatio, runLaneOf, RUN_LANE_LABELS, type RunLane } from "./lib/run-board-helpers";
import { radius, rail, spacing } from "./lib/ui-tokens";

/** Semantic tone per board lane, matching AdeScreen's run list. */
const LANE_TONE: Record<RunLane, UiTone> = {
  needs_action: "warning",
  active: "accent",
  done: "success",
  stopped: "danger",
};

const STATS_LANES: readonly RunLane[] = ["needs_action", "active", "done"];

export function AdeWorkspacePanel({
  workspaceId,
  theme,
  host,
  layout,
  openScreen,
}: PluginWorkspacePanelProps) {
  const queryClient = useQueryClient();
  const listRuns = useRpc(listRunsRpc);
  const [showCreate, setShowCreate] = useState(false);

  const wsName = useWorkspace(workspaceId, (w) => `${w.projectDisplayName}/${w.title ?? w.name}`);
  const wsProjectId = useWorkspace(workspaceId, (w) => w.projectId);

  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
  });

  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "runs_updated") {
      queryClient.setQueryData<{ runs: AdeRunSummary[] }>(["ade", "runs", host.id], {
        runs: event.runs,
      });
    }
  });

  const runs = runsQuery.data?.runs ?? [];
  const matchingRuns = wsName
    ? runs.filter((r) => r.targetNames.includes(wsName))
    : runs;
  const displayRuns = matchingRuns.length > 0 ? matchingRuns : runs;
  const laneCounts = countRunsByLane(displayRuns);
  const laneColor = (runLane: RunLane) => toneColors(theme, LANE_TONE[runLane]).fg;

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const lgSize = theme.fontSize?.lg ?? 16;

  if (showCreate) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <View
          style={{
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderColor: theme.colors.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowCreate(false)}
            style={{ paddingVertical: 4, paddingHorizontal: 6 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
              ← Quay lại lượt chạy của workspace
            </Text>
          </Pressable>
        </View>
        <NewRunForm
          theme={theme}
          host={host}
          layout={layout}
          defaultWorkspaceId={workspaceId}
          defaultProjectId={wsProjectId ?? undefined}
          onCancel={() => setShowCreate(false)}
          onCreated={(run) => {
            setShowCreate(false);
            if (typeof openScreen === "function") {
              openScreen({ screenId: "ade-main", params: { runId: run.id } });
            }
          }}
        />
      </View>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 18, gap: 12 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: lgSize, fontWeight: "700" }}>
            ADE Tranh luận
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {wsName ?? workspaceId}
          </Text>
        </View>

        <ActionButton
          label="Tranh luận mới"
          icon="Plus"
          variant="primary"
          theme={theme}
          onPress={() => setShowCreate(true)}
        />
      </View>

      {displayRuns.length > 0 ? (
        <View style={{ flexDirection: "row", gap: spacing.sm }}>
          {STATS_LANES.map((l) => {
            const colors = toneColors(theme, LANE_TONE[l]);
            return (
              <View
                key={l}
                style={{
                  flex: 1,
                  alignItems: "center",
                  gap: 2,
                  paddingVertical: spacing.sm,
                  paddingHorizontal: spacing.xs,
                  borderRadius: radius.md,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  <StatusDot color={colors.fg} size={7} />
                  <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "800" }}>
                    {laneCounts[l]}
                  </Text>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700" }}>
                  {RUN_LANE_LABELS[l]}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {displayRuns.length === 0 ? (
        <View
          style={{
            borderRadius: radius.lg,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            overflow: "hidden",
          }}
        >
          <EmptyState
            icon="Play"
            title="Sẵn sàng tranh luận tự động giữa nhiều agent"
            message="Bắt đầu một lượt chạy để đọc tài liệu từ workspace này và các thư mục kiến thức chung, tranh luận kế hoạch với agent Đề xuất/Phản biện, rồi thực thi trong các worktree riêng biệt."
            theme={theme}
          />
        </View>
      ) : (
        displayRuns.map((run) => {
          const meta = runStatusMeta(run.status);
          const runLane = runLaneOf(run);
          const rel = relativeTime(run.updatedAt);
          return (
            <Pressable
              key={run.id}
              accessibilityRole="button"
              onPress={() => {
                if (typeof openScreen === "function") {
                  openScreen({ screenId: "ade-main", params: { runId: run.id } });
                }
              }}
              style={{
                flexDirection: "row",
                borderRadius: radius.lg,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: run.hasPendingGate ? theme.colors.statusWarning : theme.colors.border,
                overflow: "hidden",
              }}
            >
              <View style={{ width: rail.width, backgroundColor: laneColor(runLane) }} />
              <View style={{ flex: 1, padding: spacing.md, gap: spacing.xs }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: 6,
                      flex: 1,
                    }}
                  >
                    <StatusBadge label={meta.label} tone={meta.tone} theme={theme} dot />
                    {run.askingCount ? <StatusBadge label={askingLabel(run.askingCount)} tone="warning" theme={theme} /> : null}
                    {run.formalTotal ? (
                      <StatusBadge
                        label={`∀ ${run.formalProved ?? 0}/${run.formalTotal} đã chứng minh`}
                        tone={(run.formalProved ?? 0) === run.formalTotal ? "success" : "warning"}
                        theme={theme}
                      />
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: smSize, flexShrink: 0 }}
                  >
                    {run.completedTaskCount}/{run.taskCount} luồng
                  </Text>
                </View>
                <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                  {run.title}
                </Text>
                <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  {run.goal}
                </Text>
                {run.taskCount > 0 ? (
                  <ProgressBar
                    ratio={progressRatio(run.completedTaskCount, run.taskCount)}
                    theme={theme}
                    color={laneColor(runLane)}
                    height={5}
                  />
                ) : null}
                {rel ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>{rel}</Text>
                ) : null}
              </View>
            </Pressable>
          );
        })
      )}
    </ScrollView>
  );
}
