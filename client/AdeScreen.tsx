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
import {
  ActionButton,
  EmptyState,
  FilterChip,
  ProgressBar,
  SearchBar,
  StatusDot,
  toneColors,
  type UiTone,
} from "./components/ui-primitives";
import { NewRunForm } from "./components/NewRunForm";
import { KanbanBoard } from "./components/KanbanBoard";
import { ProjectConfigPanel } from "./components/ProjectConfigPanel";
import { QueueCard, QueueView, useQueueState } from "./components/QueueView";
import { RunDetailView } from "./components/RunDetailView";
import { runStatusMeta, StatusBadge } from "./components/StatusBadge";
import { relativeTime } from "./lib/queue-helpers";
import { bestContrastColor, gateBadgeCount, MOBILE_NAV_ITEMS, showBottomNav } from "./lib/mobile-helpers";
import {
  countRunsByLane,
  filterRuns,
  progressRatio,
  runLaneOf,
  RUN_LANES,
  RUN_LANE_LABELS,
  type RunLane,
} from "./lib/run-board-helpers";
import { radius, rail, spacing } from "./lib/ui-tokens";

/** Semantic tone per board lane: drives rails, chip accents and progress bars. */
const LANE_TONE: Record<RunLane, UiTone> = {
  needs_action: "warning",
  active: "accent",
  done: "success",
  stopped: "danger",
};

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
  // Component-local board/search state: resets on remount by design.
  const [search, setSearch] = useState("");
  const [lane, setLane] = useState<RunLane | "all">("all");
  const [boardMode, setBoardMode] = useState(false);
  const isFormActive = composing || editingRun !== null;
  const queue = useQueueState(host.id);

  useEffect(() => {
    if (params.runId) {
      setView("runs");
      setSelectedRunId(params.runId);
      setComposing(false);
      setEditingRun(null);
      setBoardMode(false);
    } else if (params.compose === "1") {
      setView("runs");
      setComposing(true);
      setEditingRun(null);
      setBoardMode(false);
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

  // Lane filter chips keep live counts across every lane; the search box narrows both.
  const searchedRuns = filterRuns(runs, { search });
  const laneCounts = countRunsByLane(searchedRuns);
  const visibleRuns = filterRuns(runs, { search, lane });

  const laneColor = (runLane: RunLane) => toneColors(theme, LANE_TONE[runLane]).fg;

  const openRun = (runId: string) => {
    setView("runs");
    setEditingRun(null);
    setComposing(false);
    setBoardMode(false);
    setSelectedRunId(runId);
  };

  const startNewRun = () => {
    setEditingRun(null);
    setBoardMode(false);
    setComposing(true);
    setSelectedRunId(null);
  };

  /** Wrapped badge cluster shared by list rows and board cards. The ∀ badge stays
   *  on this row so the narrow column never truncates it (d9e60d3 invariant). */
  const renderRunBadges = (item: AdeRunSummary) => {
    const meta = runStatusMeta(item.status);
    const position = item.status === "queued" ? waitingPosition.get(item.id) : undefined;
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flexShrink: 1 }}>
        <StatusBadge label={position ? `${meta.label} #${position}` : meta.label} tone={meta.tone} theme={theme} />
        {item.intakeSource ? (
          <StatusBadge label={`P${item.priority ?? 5} · ${item.intakeSource.replace("_", " ")}`} theme={theme} />
        ) : null}
        {item.formalTotal ? (
          <StatusBadge
            label={`∀ ${item.formalProved ?? 0}/${item.formalTotal} đã chứng minh`}
            tone={(item.formalProved ?? 0) === item.formalTotal ? "success" : "warning"}
            theme={theme}
          />
        ) : null}
      </View>
    );
  };

  const renderRunProgress = (item: AdeRunSummary) =>
    item.taskCount > 0 ? (
      <View style={{ gap: 3 }}>
        <ProgressBar
          ratio={progressRatio(item.completedTaskCount, item.taskCount)}
          theme={theme}
          color={laneColor(runLaneOf(item.status))}
          height={5}
        />
      </View>
    ) : null;

  const renderRunMeta = (item: AdeRunSummary) => {
    const rel = relativeTime(item.updatedAt);
    return (
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {item.targetNames.join(", ")} · {item.completedTaskCount}/{item.taskCount} tác vụ
        {rel ? ` · ${rel}` : ""}
      </Text>
    );
  };

  const renderToolbar = () => (
    <View style={{ gap: spacing.sm }}>
      <SearchBar
        value={search}
        onChangeText={setSearch}
        placeholder="Tìm theo tên, mục tiêu hoặc mã lượt chạy…"
        theme={theme}
        touch={layout.compact}
      />
      {/* Compact chips grow to 44 px via vertical hitSlop — rows need 8 px
          so adjacent hit areas never overlap (prototype .chip::after). */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: layout.compact ? spacing.sm : spacing.xs }}>
        <FilterChip
          label="Tất cả"
          count={searchedRuns.length}
          active={lane === "all"}
          onPress={() => setLane("all")}
          theme={theme}
          touch={layout.compact}
        />
        {RUN_LANES.map((l) => (
          <FilterChip
            key={l}
            label={RUN_LANE_LABELS[l]}
            count={laneCounts[l]}
            active={lane === l}
            onPress={() => setLane(l)}
            theme={theme}
            tone={LANE_TONE[l]}
            touch={layout.compact}
          />
        ))}
      </View>
      {!layout.compact ? (
        <View
          style={{
            flexDirection: "row",
            alignSelf: "flex-start",
            gap: 2,
            padding: 2,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          {(
            [
              { id: "list" as const, label: "Danh sách" },
              { id: "board" as const, label: "Bảng" },
            ]
          ).map((m) => {
            const active = boardMode === (m.id === "board");
            return (
              <Pressable
                key={m.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  if (m.id === "board") {
                    // Entering the board exits any form/detail surface so
                    // the toggle state always matches what is rendered.
                    setComposing(false);
                    setEditingRun(null);
                  }
                  setBoardMode(m.id === "board");
                }}
                style={{
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.xs,
                  borderRadius: radius.sm,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: smSize,
                    fontWeight: "700",
                  }}
                >
                  {m.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );

  const renderRunCard = (item: AdeRunSummary) => {
    const isSelected = !isFormActive && selectedRunId === item.id;
    const runLane = runLaneOf(item.status);
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        onPress={() => openRun(item.id)}
        style={{
          flexDirection: "row",
          borderRadius: radius.md,
          backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1,
          borderWidth: 1,
          borderColor: isSelected ? theme.colors.accent : theme.colors.border,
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
            {renderRunBadges(item)}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Vòng {item.currentRound}/{item.maxRounds}
            </Text>
          </View>
          <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
            {item.title}
          </Text>
          {renderRunProgress(item)}
          {renderRunMeta(item)}
        </View>
      </Pressable>
    );
  };

  const renderBoardCard = (item: AdeRunSummary) => {
    const meta = runStatusMeta(item.status);
    const position = item.status === "queued" ? waitingPosition.get(item.id) : undefined;
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        onPress={() => openRun(item.id)}
        style={{
          padding: spacing.md,
          borderRadius: radius.md,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: spacing.xs,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <StatusBadge
            label={position ? `${meta.label} #${position}` : meta.label}
            tone={meta.tone}
            theme={theme}
            dot
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Vòng {item.currentRound}/{item.maxRounds}
          </Text>
        </View>
        <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
          {item.title}
        </Text>
        {item.intakeSource || item.formalTotal ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {item.intakeSource ? (
              <StatusBadge label={`P${item.priority ?? 5} · ${item.intakeSource.replace("_", " ")}`} theme={theme} />
            ) : null}
            {item.formalTotal ? (
              <StatusBadge
                label={`∀ ${item.formalProved ?? 0}/${item.formalTotal} đã chứng minh`}
                tone={(item.formalProved ?? 0) === item.formalTotal ? "success" : "warning"}
                theme={theme}
              />
            ) : null}
          </View>
        ) : null}
        {renderRunProgress(item)}
        {renderRunMeta(item)}
      </Pressable>
    );
  };

  /** Tasks-board view: one column per lane with live counts (wide screens only). */
  const renderBoard = () => (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.md }}>
        <View style={{ gap: 2, flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "800" }}>
            Bảng lượt chạy
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {visibleRuns.length}/{runs.length} lượt chạy
            {search.trim() ? ` · lọc theo “${search.trim()}”` : ""}
          </Text>
        </View>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: spacing.md }}>
        {RUN_LANES.map((l) => {
          const laneRuns = visibleRuns.filter((r) => runLaneOf(r.status) === l);
          const colors = toneColors(theme, LANE_TONE[l]);
          return (
            <View key={l} style={{ width: 260, gap: spacing.sm }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: spacing.xs,
                  paddingHorizontal: spacing.xs,
                }}
              >
                <StatusDot color={colors.fg} size={8} />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: smSize,
                    fontWeight: "800",
                    textTransform: "uppercase",
                    letterSpacing: 0.4,
                  }}
                >
                  {RUN_LANE_LABELS[l]}
                </Text>
                <View
                  style={{
                    marginLeft: "auto",
                    paddingHorizontal: spacing.xs,
                    borderRadius: radius.pill,
                    backgroundColor: colors.bg,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text style={{ color: colors.fg, fontSize: 10, fontWeight: "700" }}>{laneRuns.length}</Text>
                </View>
              </View>
              {laneRuns.map(renderBoardCard)}
              {laneRuns.length === 0 ? (
                <View
                  style={{
                    padding: spacing.md,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderStyle: "dashed",
                    borderColor: theme.colors.border,
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Trống</Text>
                </View>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </ScrollView>
  );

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
          padding: spacing.md,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: spacing.sm,
        }}
      >
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700", flex: 1, flexShrink: 1 }}
        >
          Lượt chạy tranh luận ({runs.length})
        </Text>
        <ActionButton
          label="Lượt chạy mới"
          icon="Plus"
          onPress={startNewRun}
          theme={theme}
          variant="primary"
          compact
          touch={layout.compact}
        />
      </View>

      <View style={{ padding: spacing.md, borderBottomWidth: 1, borderColor: theme.colors.border, gap: spacing.sm }}>
        {renderToolbar()}
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: spacing.sm + 2, gap: spacing.sm }}>
        <QueueCard
          queue={queue}
          waitingCount={queuedCount}
          selected={false}
          theme={theme}
          onPress={() => setView("queue")}
        />
        {runsQuery.isLoading ? <Loading /> : null}
        {!runsQuery.isLoading && runs.length === 0 ? (
          <EmptyState
            icon="Play"
            title="Chưa có lượt chạy tranh luận"
            message="Hãy tạo một lượt chạy để các agent đọc tài liệu của bạn, tranh luận về kế hoạch thực thi và làm việc trên nhiều workspace."
            theme={theme}
          />
        ) : null}
        {!runsQuery.isLoading && runs.length > 0 && visibleRuns.length === 0 ? (
          <EmptyState
            icon="Search"
            title="Không có lượt chạy phù hợp"
            message="Thử từ khóa khác hoặc chọn lại một làn khác."
            theme={theme}
          />
        ) : null}

        {visibleRuns.map(renderRunCard)}

        {(profilesQuery.data?.profiles.length ?? 0) > 0 ? (
          <View style={{ marginTop: spacing.sm, gap: spacing.xs + 2 }}>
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
                  padding: spacing.sm,
                  borderRadius: radius.md,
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
    if (boardMode && !layout.compact && !isFormActive) {
      return renderBoard();
    }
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

  // Compact bottom nav: hidden while a run detail or the run form is the
  // active surface (prototype `.nav` only exists on top-level views).
  const detailOrFormOpen =
    view === "runs" && (isFormActive || selectedRunId !== null);
  const bottomNavVisible = showBottomNav({ compact: layout.compact, detailOrFormOpen });

  /** Compact bottom navigation (prototype `.nav`): 4 destinations, 58 px,
   *  accent pill behind the active icon, warning badge = pending gates. */
  const renderBottomNav = () => {
    const gateCount = gateBadgeCount(runs, queue);
    return (
      <View
        style={{
          flexDirection: "row",
          borderTopWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        {MOBILE_NAV_ITEMS.map((item) => {
          const on = view === item.id;
          const badge = item.id === "queue" ? gateCount : 0;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityState={{ selected: on }}
              onPress={() => setView(item.id)}
              style={{
                flex: 1,
                height: 58,
                alignItems: "center",
                justifyContent: "center",
                gap: 3,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 16,
                  paddingVertical: 3,
                  borderRadius: 999,
                  backgroundColor: on ? theme.colors.accent : "transparent",
                }}
              >
                <Icon
                  name={item.icon}
                  size={20}
                  color={on ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                />
                {badge > 0 ? (
                  // Prototype .bd: solid warning pill, dark text. The theme
                  // has no on-warning token, so pick the best-contrast theme
                  // color (surface0 in dark themes, foreground in light).
                  <View
                    style={{
                      position: "absolute",
                      top: -3,
                      right: 4,
                      minWidth: 17,
                      height: 17,
                      borderRadius: 999,
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: 4,
                      backgroundColor: theme.colors.statusWarning,
                    }}
                  >
                    <Text
                      style={{
                        color: bestContrastColor(theme.colors.statusWarning, [
                          theme.colors.surface0,
                          theme.colors.foreground,
                          theme.colors.accentForeground,
                        ]),
                        fontSize: 11,
                        fontWeight: "700",
                      }}
                    >
                      {badge}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                style={{
                  color: on ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: on ? "600" : "400",
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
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
              onImportFile={() => setView("queue")}
              onOpenFullForm={() => {
                setView("runs");
                startNewRun();
              }}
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
      {layout.compact ? null : renderTabBar()}
      <View style={{ flex: 1 }}>{renderViewContent()}</View>
      {bottomNavVisible ? renderBottomNav() : null}
    </View>
  );
}
