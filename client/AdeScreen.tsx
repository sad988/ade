import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  adeEventsSub,
  type AdeRun,
  type AdeRunSummary,
  getRunRpc,
  listRunsRpc,
  listWorkspaceProfilesRpc,
} from "../shared/contracts";
import { NewRunForm } from "./components/NewRunForm";
import { KanbanBoard } from "./components/KanbanBoard";
import { ProjectConfigPanel } from "./components/ProjectConfigPanel";
import { QueueCard, QueueView, useQueueState } from "./components/QueueView";
import { RunDetailView } from "./components/RunDetailView";
import { runStatusMeta, StatusBadge } from "./components/StatusBadge";

type AdeView = "kanban" | "runs" | "queue" | "config";

const ADE_VIEWS: { id: AdeView; label: string }[] = [
  { id: "kanban", label: "Kanban" },
  { id: "runs", label: "Lượt chạy" },
  { id: "queue", label: "Hàng đợi" },
  { id: "config", label: "Cấu hình" },
];

function parseAdeView(raw: string | undefined): AdeView {
  if (raw === "runs" || raw === "queue" || raw === "config") return raw;
  return "kanban";
}

export function AdeScreen(props: PluginScreenProps) {
  const { theme, host, layout, params } = props;
  const queryClient = useQueryClient();
  const listRuns = useRpc(listRunsRpc);
  const getRun = useRpc(getRunRpc);
  const listProfiles = useRpc(listWorkspaceProfilesRpc);

  const [selectedRunId, setSelectedRunId] = useState<string | null>(params.runId ?? null);
  const [composing, setComposing] = useState<boolean>(params.compose === "1");
  const [editingRun, setEditingRun] = useState<AdeRun | null>(null);
  const [view, setView] = useState<AdeView>(() => {
    if (params.runId || params.compose === "1") return "runs";
    return parseAdeView(params.view);
  });
  const isFormActive = composing || editingRun !== null;
  const queue = useQueueState(host.id);

  useEffect(() => {
    if (params.runId) {
      setView("runs");
      setSelectedRunId(params.runId);
      setComposing(false);
      setEditingRun(null);
    } else if (params.compose === "1") {
      setView("runs");
      setComposing(true);
      setEditingRun(null);
    } else if (params.view) {
      setView(parseAdeView(params.view));
    }
  }, [params.runId, params.compose, params.view]);

  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
  });

  const detailQuery = useQuery({
    queryKey: ["ade", "run", host.id, selectedRunId],
    queryFn: () => getRun({ runId: selectedRunId! }),
    enabled: Boolean(selectedRunId) && !isFormActive && view === "runs",
  });

  const profilesQuery = useQuery({
    queryKey: ["ade", "workspace-profiles", host.id],
    queryFn: () => listProfiles({}),
  });

  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "runs_updated") {
      queryClient.setQueryData<{ runs: AdeRunSummary[] }>(["ade", "runs", host.id], {
        runs: event.runs,
      });
    } else if (event.type === "run_updated") {
      queryClient.setQueryData<{ run: AdeRun | null }>(["ade", "run", host.id, event.run.id], {
        run: event.run,
      });
    }
  });

  const runs = runsQuery.data?.runs ?? [];
  const activeRun = detailQuery.data?.run ?? null;
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

  useEffect(() => {
    if (view === "runs" && !isFormActive && !selectedRunId && runs.length > 0 && !layout.compact) {
      setSelectedRunId(runs[0]!.id);
    }
  }, [view, isFormActive, selectedRunId, runs, layout.compact]);

  const queuedCount = runs.filter((r) => r.status === "queued").length;
  const waitingPosition = new Map((queue?.waitingRunIds ?? []).map((id, i) => [id, i + 1]));
  const openRun = (runId: string) => {
    setView("runs");
    setEditingRun(null);
    setComposing(false);
    setSelectedRunId(runId);
  };

  const renderSidebar = () => (
    <View
      style={{
        width: layout.compact ? undefined : 300,
        flex: layout.compact ? 1 : undefined,
        borderRightWidth: layout.compact ? 0 : 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        style={{
          padding: 12,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
          Lượt chạy tranh luận ({runs.length})
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setEditingRun(null);
            setComposing(true);
            setSelectedRunId(null);
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            paddingVertical: 6,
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
            Lượt chạy mới
          </Text>
        </Pressable>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 8 }}>
        <QueueCard
          queue={queue}
          waitingCount={queuedCount}
          selected={false}
          theme={theme}
          onPress={() => setView("queue")}
        />
        {runsQuery.isLoading ? <Loading /> : null}
        {!runsQuery.isLoading && runs.length === 0 ? (
          <View style={{ padding: 16, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Chưa có lượt chạy tranh luận tự động nào. Hãy tạo một lượt chạy để các agent đọc tài liệu
              của bạn, tranh luận về kế hoạch thực thi và làm việc trên nhiều workspace.
            </Text>
          </View>
        ) : null}

        {runs.map((item) => {
          const isSelected = !isFormActive && selectedRunId === item.id;
          const meta = runStatusMeta(item.status);
          const position = item.status === "queued" ? waitingPosition.get(item.id) : undefined;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              onPress={() => openRun(item.id)}
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1,
                borderWidth: 1,
                borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                gap: 5,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
                  <StatusBadge label={position ? `${meta.label} #${position}` : meta.label} tone={meta.tone} theme={theme} />
                  {item.intakeSource ? (
                    <StatusBadge label={`P${item.priority ?? 5} · ${item.intakeSource.replace("_", " ")}`} theme={theme} />
                  ) : null}
                  {/* On the status row so the narrow list column never truncates it. */}
                  {item.formalTotal ? (
                    <StatusBadge
                      label={`∀ ${item.formalProved ?? 0}/${item.formalTotal} đã chứng minh`}
                      tone={(item.formalProved ?? 0) === item.formalTotal ? "success" : "warning"}
                      theme={theme}
                    />
                  ) : null}
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  Vòng {item.currentRound}/{item.maxRounds}
                </Text>
              </View>
              <Text
                numberOfLines={2}
                style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}
              >
                {item.title}
              </Text>
              <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                {item.targetNames.join(", ")} · {item.completedTaskCount}/{item.taskCount} tác vụ
              </Text>
            </Pressable>
          );
        })}

        {(profilesQuery.data?.profiles.length ?? 0) > 0 ? (
          <View style={{ marginTop: 8, gap: 6 }}>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: smSize,
                fontWeight: "700",
                textTransform: "uppercase",
              }}
            >
              Hồ sơ workspace
            </Text>
            {profilesQuery.data!.profiles.slice(0, 8).map((p) => (
              <View
                key={p.workspaceId}
                style={{
                  padding: 8,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 3,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}
                >
                  {p.projectName}
                  {p.name ? ` / ${p.name}` : ""}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}
                >
                  {p.instructionFiles.length > 0
                    ? `Quy tắc: ${p.instructionFiles.slice(0, 2).join(", ")}${p.instructionFiles.length > 2 ? "…" : ""}`
                    : "Không có file hướng dẫn cho agent"}
                  {p.hasGraphifyGraph ? " · graphify ✓" : ""}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  bộ nhớ: hindsight {p.memoryEndpoints.hindsight ? "✓" : "✗"} · graphify{" "}
                  {p.memoryEndpoints.graphify ? "✓" : "✗"} · lượt chạy {p.runCount}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );

  const renderDetail = () => {
    if (isFormActive || (runs.length === 0 && !selectedRunId)) {
      return (
        <NewRunForm
          key={editingRun?.id ?? "new"}
          theme={theme}
          host={host}
          layout={layout}
          templateRun={editingRun}
          defaultWorkspaceId={editingRun ? undefined : params.workspaceId}
          onCreated={(run) => {
            setEditingRun(null);
            setComposing(false);
            setSelectedRunId(run.id);
            queryClient.setQueryData<{ run: AdeRun | null }>(["ade", "run", host.id, run.id], {
              run,
            });
            void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
          }}
          onUpdated={(run) => {
            setEditingRun(null);
            setComposing(false);
            setSelectedRunId(run.id);
            queryClient.setQueryData<{ run: AdeRun | null }>(["ade", "run", host.id, run.id], {
              run,
            });
            void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
          }}
          onCancel={
            editingRun || runs.length > 0
              ? () => {
                  const returnId = editingRun?.id ?? selectedRunId;
                  setEditingRun(null);
                  setComposing(false);
                  if (returnId) {
                    setSelectedRunId(returnId);
                  }
                }
              : undefined
          }
        />
      );
    }

    if (detailQuery.isLoading && !activeRun) {
      return <Loading />;
    }

    if (!activeRun) {
      return (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
            {selectedRunId
              ? `Lượt chạy "${selectedRunId}" không còn tồn tại (có thể đã bị xóa hoặc bị loại khỏi lịch sử).`
              : "Chọn một lượt chạy hoặc bắt đầu lượt chạy tranh luận tự động mới."}
          </Text>
        </View>
      );
    }

    return (
      <RunDetailView
        {...props}
        run={activeRun}
        onBack={
          layout.compact
            ? () => {
                setSelectedRunId(null);
                setComposing(false);
                setEditingRun(null);
              }
            : undefined
        }
        onEditRun={(run) => {
          setSelectedRunId(run.id);
          setEditingRun(run);
          setComposing(true);
        }}
        onSelectRun={(runId) => {
          setEditingRun(null);
          setComposing(false);
          setSelectedRunId(runId);
        }}
        onDeleted={() => {
          setEditingRun(null);
          setComposing(false);
          setSelectedRunId(null);
          void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
        }}
      />
    );
  };

  const renderTabBar = () => (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 6,
        padding: 10,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {ADE_VIEWS.map((v) => {
        const on = view === v.id;
        return (
          <Pressable
            key={v.id}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => setView(v.id)}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: on ? theme.colors.accent : theme.colors.border,
              backgroundColor: on ? theme.colors.surface2 : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: on ? theme.colors.accent : theme.colors.foreground,
                fontSize: smSize,
                fontWeight: "700",
              }}
            >
              {v.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const renderRunsView = () => {
    if (layout.compact) {
      if (isFormActive || selectedRunId) {
        return <View style={{ flex: 1 }}>{renderDetail()}</View>;
      }
      return renderSidebar();
    }
    return (
      <View style={{ flex: 1, flexDirection: "row" }}>
        {renderSidebar()}
        <View style={{ flex: 1 }}>{renderDetail()}</View>
      </View>
    );
  };

  const renderViewContent = () => {
    switch (view) {
      case "kanban":
        return (
          <View style={{ flex: 1, padding: layout.compact ? 10 : 14 }}>
            <KanbanBoard
              theme={theme}
              host={host}
              compact={layout.compact}
              onOpenRun={openRun}
            />
          </View>
        );
      case "queue":
        return (
          <View style={{ flex: 1, padding: layout.compact ? 10 : 14 }}>
            <QueueView theme={theme} host={host} runs={runs} queue={queue} onOpenRun={openRun} />
          </View>
        );
      case "config":
        return <ProjectConfigPanel theme={theme} host={host} compact={layout.compact} />;
      case "runs":
        return renderRunsView();
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {renderTabBar()}
      <View style={{ flex: 1 }}>{renderViewContent()}</View>
    </View>
  );
}
