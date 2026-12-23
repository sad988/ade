import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  type KanbanColumn,
  type QueueState,
  cancelRunRpc,
  getRunRpc,
  listRunsRpc,
  loopPingRpc,
  RUN_PRIORITY_DEFAULT,
  setQueuePausedRpc,
  setRunPriorityRpc,
} from "../../shared/contracts";
import {
  canEditTodoRun,
  kanbanBoardColumns,
  KANBAN_LOOP_STATE_META,
  loopState,
  PRIORITY_OPTIONS,
  priorityBadgeLabel,
  priorityBadgeTone,
  runProjectLabel,
  todoQueueBadges,
} from "../lib/kanban-helpers";
import { relativeTime } from "../lib/queue-helpers";
import { CreateTicketModal } from "./CreateTicketModal";
import { useQueueState } from "./QueueView";
import { StatusBadge, type BadgeTone } from "./StatusBadge";

type Theme = PluginHostProps["theme"];

// ---------------------------------------------------------------------------
// Small presentational pieces
// ---------------------------------------------------------------------------

function ProjectFilterChip({
  projectRef,
  selected,
  onSelect,
  theme,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  onSelect: (id: string, name: string) => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ id: p.ref.id, name: p.displayName }));
  if (!snap) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={() => onSelect(snap.id, snap.name)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <Text
        style={{
          color: selected ? theme.colors.accent : theme.colors.foreground,
          fontSize: smSize,
          fontWeight: "600",
        }}
      >
        {snap.name}
      </Text>
    </Pressable>
  );
}

function cardShell(theme: Theme) {
  return {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    padding: 10,
    gap: 6,
    backgroundColor: theme.colors.surface1,
  } as const;
}

function RunCardBody({
  run,
  theme,
  waitingPosition,
  queueBadges,
}: {
  run: AdeRunSummary;
  theme: Theme;
  waitingPosition?: number;
  queueBadges?: { label: string; tone: BadgeTone }[];
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const project = runProjectLabel(run);
  const progress =
    run.taskCount > 0 ? `${run.completedTaskCount}/${run.taskCount} tác vụ` : null;
  return (
    <View style={{ gap: 6 }}>
      <Text
        numberOfLines={1}
        style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}
      >
        {run.title}
      </Text>
      <Text
        numberOfLines={2}
        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
      >
        {run.goal}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
        {run.status === "queued" ? (
          <StatusBadge
            label={priorityBadgeLabel(run.priority)}
            tone={priorityBadgeTone(run.priority)}
            theme={theme}
          />
        ) : null}
        {queueBadges?.map((b) => (
          <StatusBadge key={b.label} label={b.label} tone={b.tone} theme={theme} />
        ))}
        {waitingPosition !== undefined ? (
          <StatusBadge label={`#${waitingPosition} trong hàng đợi`} tone="neutral" theme={theme} />
        ) : null}
        {project ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{project}</Text>
        ) : null}
        {progress ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{progress}</Text>
        ) : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: "auto" }}>
          {relativeTime(run.updatedAt)}
        </Text>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// TODO card actions (Sửa / Ưu tiên / Hủy)
// ---------------------------------------------------------------------------

function TodoCardActions({
  run,
  detail,
  queue,
  queueReady,
  theme,
  onEdit,
}: {
  run: AdeRunSummary;
  detail: AdeRun | null | undefined;
  queue: QueueState | null;
  /** False while the queue state is still loading — Sửa stays hidden then. */
  queueReady: boolean;
  theme: Theme;
  onEdit: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [priorityOpen, setPriorityOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  const setPriority = useRpc(setRunPriorityRpc);
  const cancelRun = useRpc(cancelRunRpc);

  const editable = queueReady && canEditTodoRun(detail ?? null, queue);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "queue"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "run"] });
  };

  const priorityMutation = useMutation({
    mutationFn: (priority: number) => setPriority({ runId: run.id, priority }),
    onSuccess: () => {
      toast.show(`Đã đổi ưu tiên của "${run.title}"`, { variant: "success" });
      setPriorityOpen(false);
      invalidate();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: () => cancelRun({ runId: run.id }),
    onSuccess: () => {
      toast.show(`Đã hủy ticket "${run.title}"`, { variant: "success" });
      setConfirmCancel(false);
      invalidate();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const actionStyle = {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  } as const;
  const actionText = { color: theme.colors.foreground, fontSize: 11, fontWeight: "600" } as const;

  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", gap: 6 }}>
        {editable ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onEdit(run.id)}
            style={actionStyle}
          >
            <Text style={actionText}>Sửa</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() => setPriorityOpen((v) => !v)}
          style={actionStyle}
        >
          <Text style={actionText}>Ưu tiên</Text>
        </Pressable>
        {confirmCancel ? (
          <Pressable
            accessibilityRole="button"
            disabled={cancelMutation.isPending}
            onPress={() => cancelMutation.mutate()}
            style={{ ...actionStyle, borderColor: theme.colors.statusDanger }}
          >
            <Text style={{ ...actionText, color: theme.colors.statusDanger }}>
              {cancelMutation.isPending ? "Đang hủy…" : "Chắc chắn hủy?"}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => setConfirmCancel(true)}
            style={actionStyle}
          >
            <Text style={actionText}>Hủy</Text>
          </Pressable>
        )}
      </View>
      {priorityOpen ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {PRIORITY_OPTIONS.map((o) => {
            const current = run.priority ?? RUN_PRIORITY_DEFAULT;
            const on = o.value === current;
            return (
              <Pressable
                key={o.value}
                accessibilityRole="button"
                disabled={priorityMutation.isPending}
                onPress={() => priorityMutation.mutate(o.value)}
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 3,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: on ? theme.colors.accent : theme.colors.border,
                  backgroundColor: on ? theme.colors.surface2 : theme.colors.surface0,
                  opacity: priorityMutation.isPending ? 0.5 : 1,
                }}
              >
                <Text
                  style={{
                    color: on ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "600",
                  }}
                >
                  {o.value}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------

export function KanbanBoard({
  theme,
  host,
  compact = false,
  onOpenRun,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  /** 400 px layout: column tabs on top, one column at a time. */
  compact?: boolean;
  onOpenRun: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const projectRefs = useProjects({ hosts: [host.id] });

  const listRuns = useRpc(listRunsRpc);
  const getRun = useRpc(getRunRpc);
  const loopPing = useRpc(loopPingRpc);
  const setQueuePaused = useRpc(setQueuePausedRpc);

  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
  });
  const runs = runsQuery.data?.runs ?? [];
  const queue = useQueueState(host.id);

  const pingQuery = useQuery({
    queryKey: ["ade", "loop-ping", host.id],
    queryFn: () => loopPing({}),
    refetchInterval: 15_000,
  });
  const ping = pingQuery.data ?? null;

  const [includeFailed, setIncludeFailed] = useState(true);
  const [projectFilter, setProjectFilter] = useState<{ id: string; name: string } | null>(null);
  const [activeTab, setActiveTab] = useState<KanbanColumn>("todo");
  const [modal, setModal] = useState<
    { mode: "create" } | { mode: "edit"; runId: string } | null
  >(null);

  const columns = useMemo(
    () =>
      kanbanBoardColumns(runs, {
        includeFailed,
        projectName: projectFilter?.name ?? null,
        waitingOrder: queue?.waitingRunIds ?? [],
      }),
    [runs, includeFailed, projectFilter, queue],
  );

  const waitingPosition = useMemo(
    () => new Map((queue?.waitingRunIds ?? []).map((id, i) => [id, i + 1])),
    [queue],
  );

  // Full run details for every queued ticket so the Sửa action is only offered
  // on truly unstarted queued runs (canEditTodoRun mirrors the server guard).
  const queuedIds = useMemo(
    () => runs.filter((r) => r.status === "queued").map((r) => r.id),
    [runs],
  );
  const detailQueries = useQueries({
    queries: queuedIds.map((runId) => ({
      queryKey: ["ade", "run", host.id, runId],
      queryFn: () => getRun({ runId }),
    })),
  });
  const todoDetailById = useMemo(() => {
    const map = new Map<string, AdeRun | null>();
    detailQueries.forEach((q, i) => {
      map.set(queuedIds[i]!, q.data?.run ?? null);
    });
    return map;
  }, [detailQueries, queuedIds]);

  const pauseMutation = useMutation({
    mutationFn: (paused: boolean) => setQueuePaused({ paused }),
    onSuccess: (data) => {
      queryClient.setQueryData(["ade", "queue", host.id], { queue: data.queue });
      void queryClient.invalidateQueries({ queryKey: ["ade", "queue", host.id] });
      toast.show(data.queue.paused ? "Đã tạm dừng hàng đợi" : "Đã tiếp tục hàng đợi", {
        variant: "success",
      });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const state = loopState(queue, ping);
  const stateMeta = KANBAN_LOOP_STATE_META[state];
  const todoBadges = todoQueueBadges(queue, ping);
  const smSize = theme.fontSize?.sm ?? 12;

  const renderCard = (run: AdeRunSummary) => {
    if (run.status !== "queued") {
      return (
        <Pressable
          key={run.id}
          accessibilityRole="button"
          onPress={() => onOpenRun(run.id)}
          style={cardShell(theme)}
        >
          <RunCardBody run={run} theme={theme} />
        </Pressable>
      );
    }
    // Card body and action buttons are siblings — never nested Pressables.
    return (
      <View key={run.id} style={cardShell(theme)}>
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenRun(run.id)}
          style={{ gap: 6 }}
        >
          <RunCardBody
            run={run}
            theme={theme}
            waitingPosition={waitingPosition.get(run.id)}
            queueBadges={todoBadges}
          />
        </Pressable>
        <TodoCardActions
          run={run}
          detail={todoDetailById.get(run.id)}
          queue={queue}
          queueReady={queue !== null}
          theme={theme}
          onEdit={(runId) => setModal({ mode: "edit", runId })}
        />
      </View>
    );
  };

  const renderColumn = (col: (typeof columns)[number]) => {
    const isTodo = col.id === "todo";
    return (
      <View
        key={col.id}
        style={{
          width: compact ? ("100%" as const) : 240,
          flexShrink: 0,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
            {col.label}
          </Text>
          <StatusBadge label={String(col.runs.length)} tone="neutral" theme={theme} />
          {isTodo
            ? todoBadges.map((b) => (
                <StatusBadge key={b.label} label={b.label} tone={b.tone} theme={theme} />
              ))
            : null}
        </View>
        {col.runs.length === 0 ? (
          <View
            style={{
              borderWidth: 1,
              borderStyle: "dashed",
              borderColor: theme.colors.border,
              borderRadius: 10,
              padding: 14,
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Trống</Text>
          </View>
        ) : (
          <View style={{ gap: 8 }}>{col.runs.map(renderCard)}</View>
        )}
      </View>
    );
  };

  const activeColumn = columns.find((c) => c.id === activeTab) ?? columns[0];
  const visibleColumns = compact && activeColumn ? [activeColumn] : columns;

  return (
    <View style={{ flex: 1, gap: 10 }}>
      {/* Loop header */}
      <View
        style={{
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 10,
          padding: 10,
          gap: 8,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <StatusBadge label={stateMeta.label} tone={stateMeta.tone} theme={theme} />
          {queue ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {queue.activeRunIds.length}/{queue.maxActiveRuns} đang chạy ·{" "}
              {queue.waitingRunIds.length} chờ
            </Text>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Đang tải…</Text>
          )}
          <View style={{ marginLeft: "auto", flexDirection: "row", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              disabled={pauseMutation.isPending || !queue}
              onPress={() => pauseMutation.mutate(!queue?.paused)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                opacity: pauseMutation.isPending || !queue ? 0.5 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                {queue?.paused ? "Tiếp tục" : "Tạm dừng"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setModal({ mode: "create" })}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 5,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: smSize,
                  fontWeight: "700",
                }}
              >
                + Ticket mới
              </Text>
            </Pressable>
          </View>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          Chế độ 24/7: tác tử Paseo theo lịch gọi ade_job_status để ADE thức dậy, nhận ticket từ
          TODO và tiếp tục lượt chạy — bạn không cần mở ADE liên tục.
        </Text>
      </View>

      {/* Filter row */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: projectFilter === null }}
          onPress={() => setProjectFilter(null)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: projectFilter === null ? theme.colors.accent : theme.colors.border,
            backgroundColor: projectFilter === null ? theme.colors.surface2 : theme.colors.surface0,
          }}
        >
          <Text
            style={{
              color: projectFilter === null ? theme.colors.accent : theme.colors.foreground,
              fontSize: smSize,
              fontWeight: "600",
            }}
          >
            Tất cả dự án
          </Text>
        </Pressable>
        {projectRefs.map((ref) => (
          <ProjectFilterChip
            key={ref.key}
            projectRef={ref}
            theme={theme}
            selected={projectFilter?.id === ref.id}
            onSelect={(id, name) => setProjectFilter({ id, name })}
          />
        ))}
        <View style={{ flex: 1 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: includeFailed }}
          onPress={() => setIncludeFailed((v) => !v)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: includeFailed ? theme.colors.border : theme.colors.border,
            backgroundColor: includeFailed ? theme.colors.surface2 : "transparent",
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {includeFailed ? "Ẩn Lỗi/Hủy" : "Hiện Lỗi/Hủy"}
          </Text>
        </Pressable>
      </View>

      {/* Compact: column tabs */}
      {compact ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {columns.map((col) => {
              const on = col.id === activeTab;
              return (
                <Pressable
                  key={col.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => setActiveTab(col.id)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                    backgroundColor: on ? theme.colors.surface2 : theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: on ? theme.colors.accent : theme.colors.foreground,
                      fontSize: smSize,
                      fontWeight: "600",
                    }}
                  >
                    {col.label} ({col.runs.length})
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      ) : null}

      {/* Columns */}
      {compact ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingBottom: 16 }}>
          {visibleColumns.map(renderColumn)}
        </ScrollView>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          contentContainerStyle={{ gap: 12, paddingBottom: 8 }}
        >
          {visibleColumns.map(renderColumn)}
        </ScrollView>
      )}

      {modal ? (
        <CreateTicketModal
          theme={theme}
          host={host}
          editRunId={modal.mode === "edit" ? modal.runId : null}
          defaultProjectId={projectFilter?.id ?? null}
          onClose={() => setModal(null)}
        />
      ) : null}
    </View>
  );
}
