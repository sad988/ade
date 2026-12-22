import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { adeEventsSub, type AdeRunSummary, listRunsRpc } from "../shared/contracts";
import { NewRunForm } from "./components/NewRunForm";
import { runStatusMeta, StatusBadge } from "./components/StatusBadge";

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

        <Pressable
          accessibilityRole="button"
          onPress={() => setShowCreate(true)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: smSize,
              fontWeight: "700",
            }}
          >
            Tranh luận mới
          </Text>
        </Pressable>
      </View>

      {displayRuns.length === 0 ? (
        <View
          style={{
            padding: 16,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
            Sẵn sàng tranh luận tự động giữa nhiều agent
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Bắt đầu một lượt chạy để đọc tài liệu từ workspace này và các thư mục kiến thức chung,
            tranh luận kế hoạch với agent Đề xuất/Phản biện, rồi thực thi trong các worktree riêng biệt.
          </Text>
        </View>
      ) : (
        displayRuns.map((run) => {
          const meta = runStatusMeta(run.status);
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
                padding: 12,
                borderRadius: 10,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: run.hasPendingGate ? theme.colors.statusWarning : theme.colors.border,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <StatusBadge label={meta.label} tone={meta.tone} theme={theme} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  Vòng {run.currentRound}/{run.maxRounds} · {run.completedTaskCount}/{run.taskCount} tác vụ
                  {run.formalTotal ? ` · ∀ ${run.formalProved ?? 0}/${run.formalTotal}` : ""}
                </Text>
              </View>
              <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                {run.title}
              </Text>
              <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                {run.goal}
              </Text>
            </Pressable>
          );
        })
      )}
    </ScrollView>
  );
}
