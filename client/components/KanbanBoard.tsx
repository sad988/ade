import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { PanResponder, Pressable, ScrollView, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  type KanbanColumn,
  type QueueState,
  cancelRunRpc,
  getRunRpc,
  listRunsRpc,
  loopPingRpc,
  reorderQueueRpc,
  RUN_PRIORITY_DEFAULT,
  setQueuePausedRpc,
  setRunPriorityRpc,
} from "../../shared/contracts";
import {
  canEditTodoRun,
  kanbanBoardColumns,
  kanbanDropAction,
  KANBAN_LOOP_STATE_META,
  loopState,
  PRIORITY_OPTIONS,
  priorityBadgeLabel,
  priorityBadgeTone,
  runProjectLabel,
  todoDropPlan,
  todoQueueBadges,
  type KanbanDropPlan,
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
  compact = false,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  onSelect: (id: string, name: string) => void;
  theme: Theme;
  compact?: boolean;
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
        backgroundColor: selected
          ? compact
            ? theme.colors.accent
            : theme.colors.surface2
          : theme.colors.surface0,
      }}
    >
      <Text
        style={{
          color: selected
            ? compact
              ? theme.colors.accentForeground
              : theme.colors.accent
            : theme.colors.foreground,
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
  onMove,
}: {
  run: AdeRunSummary;
  detail: AdeRun | null | undefined;
  queue: QueueState | null;
  /** False while the queue state is still loading — Sửa stays hidden then. */
  queueReady: boolean;
  theme: Theme;
  onEdit: (runId: string) => void;
  /** Keyboard-free reorder fallback: move one slot up (-1) or down (+1). */
  onMove?: (dir: -1 | 1) => void;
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
        {onMove ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Đưa "${run.title}" lên trước`}
              onPress={() => onMove(-1)}
              style={actionStyle}
            >
              <Text style={actionText}>↑</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Đưa "${run.title}" xuống sau`}
              onPress={() => onMove(1)}
              style={actionStyle}
            >
              <Text style={actionText}>↓</Text>
            </Pressable>
          </>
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
// TODO drag handle (PanResponder) — sibling of the card Pressable, never nested
// ---------------------------------------------------------------------------

interface DragFrame {
  y: number;
  h: number;
}
/** Stable ref shape (avoids importing React types). */
export interface RefBox<T> {
  current: T;
}
export type TodoFramesRef = RefBox<Map<string, DragFrame>>;

export interface TodoDragState {
  runId: string;
  dy: number;
  /** Insertion slot among the *other* TODO cards (0..others.length). */
  insertIndex: number;
}

/**
 * A TODO card with a drag grip. The grip is a plain View (PanResponder target),
 * a sibling of the card-body Pressable — RN forbids nested Pressables.
 * `todoOrderRef`/`onDropRef` always hold the latest values so the stable
 * PanResponder never sees stale closures mid-gesture.
 */
function TodoDragCard({
  run,
  theme,
  waitingPosition,
  queueBadges,
  detail,
  queue,
  queueReady,
  editable,
  todoOrder,
  framesRef,
  todoOrderRef,
  onDropRef,
  onDragState,
  onEdit,
  onOpenRun,
  onMove,
}: {
  run: AdeRunSummary;
  theme: Theme;
  waitingPosition?: number;
  queueBadges?: { label: string; tone: BadgeTone }[];
  detail: AdeRun | null | undefined;
  queue: QueueState | null;
  queueReady: boolean;
  editable: boolean;
  todoOrder: string[];
  framesRef: TodoFramesRef;
  todoOrderRef: RefBox<string[]>;
  onDropRef: RefBox<(runId: string, insertIndex: number) => void>;
  onDragState: (s: TodoDragState | null) => void;
  onEdit: (runId: string) => void;
  onOpenRun: (runId: string) => void;
  onMove?: (dir: -1 | 1) => void;
}) {
  const [dragging, setDragging] = useState(false);
  todoOrderRef.current = todoOrder;

  const computeInsert = (dy: number): number => {
    const frames = framesRef.current;
    const f = frames.get(run.id);
    if (!f) return 0;
    const others = todoOrderRef.current.filter((id) => id !== run.id);
    const center = f.y + dy + f.h / 2;
    for (let i = 0; i < others.length; i++) {
      const of = frames.get(others[i]!);
      if (of && center < of.y + of.h / 2) return i;
    }
    return others.length;
  };

  const panRef = useRef<ReturnType<typeof PanResponder.create> | null>(null);
  if (!panRef.current) {
    panRef.current = PanResponder.create({
      onMoveShouldSetPanResponder: (_e, g) =>
        Math.abs(g.dy) > 6 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderGrant: () => {
        setDragging(true);
        onDragState({ runId: run.id, dy: 0, insertIndex: computeInsert(0) });
      },
      onPanResponderMove: (_e, g) => {
        onDragState({ runId: run.id, dy: g.dy, insertIndex: computeInsert(g.dy) });
      },
      onPanResponderRelease: (_e, g) => {
        setDragging(false);
        onDragState(null);
        onDropRef.current(run.id, computeInsert(g.dy));
      },
      onPanResponderTerminate: () => {
        setDragging(false);
        onDragState(null);
      },
    });
  }
  const pan = panRef.current;

  const gripStyle = {
    width: 22,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    paddingVertical: 8,
  };

  return (
    <View
      onLayout={(e) =>
        framesRef.current.set(run.id, {
          y: e.nativeEvent.layout.y,
          h: e.nativeEvent.layout.height,
        })
      }
      style={{
        ...cardShell(theme),
        opacity: dragging ? 0.45 : 1,
        flexDirection: "row",
        alignItems: "stretch",
      }}
    >
      {editable ? (
        <View
          {...pan.panHandlers}
          accessibilityRole="adjustable"
          accessibilityLabel={`Kéo để sắp xếp "${run.title}"`}
          style={{ ...gripStyle, opacity: dragging ? 1 : 0.55 }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>⠿</Text>
        </View>
      ) : null}
      <View style={{ flex: 1, gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          onPress={() => onOpenRun(run.id)}
          style={{ gap: 6 }}
        >
          <RunCardBody
            run={run}
            theme={theme}
            waitingPosition={waitingPosition}
            queueBadges={queueBadges}
          />
        </Pressable>
        <TodoCardActions
          run={run}
          detail={detail}
          queue={queue}
          queueReady={queueReady}
          theme={theme}
          onEdit={onEdit}
          onMove={onMove}
        />
      </View>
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

  // ------------------------------------------------------------------
  // Drag-and-drop reorder (TODO column)
  // ------------------------------------------------------------------
  const reorderQueue = useRpc(reorderQueueRpc);
  const [drag, setDrag] = useState<TodoDragState | null>(null);
  const todoFramesRef = useRef(new Map<string, DragFrame>());
  const todoOrderRef = useRef<string[]>([]);
  const dropRef = useRef<(runId: string, insertIndex: number) => void>(() => {});

  const todoColumn = columns.find((c) => c.id === "todo");
  const todoOrder = useMemo(
    () => (todoColumn?.runs ?? []).map((r) => r.id),
    [todoColumn],
  );
  todoOrderRef.current = todoOrder;

  const invalidateRuns = () => {
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "queue"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "run"] });
  };

  const reorderMutation = useMutation({
    mutationFn: (v: { runId: string; targetRunId: string; position: "before" | "after" }) =>
      reorderQueue(v),
    onSuccess: () => {
      toast.show("Đã sắp xếp lại hàng đợi", { variant: "success" });
      invalidateRuns();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const applyDrop = (runId: string, insertIndex: number) => {
    const others = todoOrder.filter((id) => id !== runId);
    let hoverRunId: string | null = null;
    let position: "before" | "after" | null = null;
    if (insertIndex < others.length) {
      hoverRunId = others[insertIndex]!;
      position = "before";
    } else if (others.length > 0) {
      hoverRunId = others[others.length - 1]!;
      position = "after";
    }
    const plan: KanbanDropPlan | null = kanbanDropAction({
      dragRunId: runId,
      fromColumn: "todo",
      toColumn: "todo",
      orderedTodoIds: todoOrder,
      hoverRunId,
      position,
    });
    if (!plan) return; // dropped back in its own slot
    if (plan.kind === "reject") {
      toast.show(plan.reason);
      return;
    }
    reorderMutation.mutate({ runId, targetRunId: plan.targetRunId, position: plan.position });
  };
  dropRef.current = applyDrop;

  /** ↑/↓ fallback: swap the ticket one slot up or down the TODO order. */
  const moveTodo = (runId: string, dir: -1 | 1) => {
    const idx = todoOrder.indexOf(runId);
    const nidx = idx + dir;
    if (idx < 0 || nidx < 0 || nidx >= todoOrder.length) return;
    const neighbor = todoOrder[nidx]!;
    const plan = todoDropPlan(todoOrder, runId, neighbor, dir < 0 ? "before" : "after");
    if (plan?.kind === "reorder") {
      reorderMutation.mutate({ runId, targetRunId: plan.targetRunId, position: plan.position });
    }
  };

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
    // TODO ticket: draggable card — grip handle is a sibling of the body
    // Pressable (never nested), with ↑/↓ buttons as the no-drag fallback.
    const editable = queue !== null && canEditTodoRun(todoDetailById.get(run.id) ?? null, queue);
    return (
      <TodoDragCard
        key={run.id}
        run={run}
        theme={theme}
        waitingPosition={waitingPosition.get(run.id)}
        queueBadges={todoBadges}
        detail={todoDetailById.get(run.id)}
        queue={queue}
        queueReady={queue !== null}
        editable={editable}
        todoOrder={todoOrder}
        framesRef={todoFramesRef}
        todoOrderRef={todoOrderRef}
        onDropRef={dropRef}
        onDragState={setDrag}
        onEdit={(runId) => setModal({ mode: "edit", runId })}
        onOpenRun={onOpenRun}
        onMove={editable ? (dir) => moveTodo(run.id, dir) : undefined}
      />
    );
  };

  /** TODO column with a 2 px insertion bar at the live drag slot. */
  const renderTodoCards = (col: (typeof columns)[number]) => {
    const bar = (
      <View
        key="__insert-bar"
        style={{
          height: 2,
          borderRadius: 1,
          backgroundColor: theme.colors.accent,
        }}
      />
    );
    if (!drag) return col.runs.map(renderCard);
    const others = col.runs.map((r) => r.id).filter((id) => id !== drag.runId);
    const items: ReactNode[] = [];
    col.runs.forEach((run) => {
      if (others.indexOf(run.id) === drag.insertIndex) items.push(bar);
      items.push(renderCard(run));
    });
    if (drag.insertIndex >= others.length) items.push(bar);
    return items;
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
          <View style={{ gap: 8 }}>
            {isTodo ? renderTodoCards(col) : col.runs.map(renderCard)}
          </View>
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
            backgroundColor:
              projectFilter === null
                ? compact
                  ? theme.colors.accent
                  : theme.colors.surface2
                : theme.colors.surface0,
          }}
        >
          <Text
            style={{
              color:
                projectFilter === null
                  ? compact
                    ? theme.colors.accentForeground
                    : theme.colors.accent
                  : theme.colors.foreground,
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
            compact={compact}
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
            borderColor: theme.colors.border,
            backgroundColor: includeFailed
              ? compact
                ? theme.colors.accent
                : theme.colors.surface2
              : "transparent",
          }}
        >
          <Text
            style={{
              color: includeFailed
                ? compact
                  ? theme.colors.accentForeground
                  : theme.colors.foregroundMuted
                : theme.colors.foregroundMuted,
              fontSize: smSize,
            }}
          >
            {includeFailed ? "Ẩn Lỗi/Hủy" : "Hiện Lỗi/Hủy"}
          </Text>
        </Pressable>
      </View>

      {/* Compact: column tabs — flexGrow: 0 keeps the strip at content height
          inside the column flex parent (same fix as RunDetailView's tab strip). */}
      {compact ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}>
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
                    // Compact: accent text on surface fails contrast — the
                    // selected tab gets the accent background instead.
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                    backgroundColor: on ? theme.colors.accent : theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: on ? theme.colors.accentForeground : theme.colors.foreground,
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
