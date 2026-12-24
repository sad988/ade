import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder,
  Pressable,
  ScrollView,
  Text,
  View,
  type GestureResponderHandlers,
} from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  cancelRunRpc,
  type KanbanColumn,
  type LoopPingResult,
  type QueueState,
  reorderQueueRpc,
  RUN_PRIORITY_DEFAULT,
  setRunPriorityRpc,
} from "../../shared/contracts";
import {
  canEditTodoRun,
  priorityTierLabel,
  runMatchesProject,
  todoQueueBadges,
  type KanbanBoardColumn,
} from "../lib/kanban-helpers";
import { bestContrastColor } from "../lib/mobile-helpers";
import {
  columnIndexForOffset,
  emptyColumnText,
  loopCountsText,
  mobileCardMeta,
  mobileLoopStatus,
  moveTodoPlan,
  moveToTopPlan,
  pendingApprovalStrip,
  reorderPlanForIndex,
  resolveActiveColumn,
  sortInsertIndex,
  tabScrollTarget,
  type MobileLoopTone,
} from "../lib/mobile-kanban-helpers";
import { radius, spacing, withAlpha } from "../lib/ui-tokens";
import { CreateTicketModal } from "./CreateTicketModal";
import {
  MobileActionSheet,
  MobileButton,
  MobileChip,
  MobileFab,
  MobileIconButton,
  MobileSheet,
  MobileStepper,
  MobileSwitchRow,
  type ActionSheetItem,
} from "./mobile";

type Theme = PluginHostProps["theme"];

const smSize = (theme: Theme) => theme.fontSize?.sm ?? 12;
const baseSize = (theme: Theme) => theme.fontSize?.base ?? 14;

/** Sort-mode row pitch: 56 px row + 8 px gap (prototype `.sortrow` + `.sorts`). */
const SORT_ROW_PITCH = 64;

function loopToneColor(theme: Theme, tone: MobileLoopTone): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

interface TabLayout {
  x: number;
  width: number;
}

/** One project row inside the "Lọc bảng" sheet (name resolved via useProject). */
function FilterProjectRow({
  projectRef,
  runs,
  selected,
  onSelect,
  theme,
}: {
  projectRef: ProjectRef;
  runs: readonly AdeRunSummary[];
  selected: boolean;
  onSelect: (id: string, name: string) => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ id: p.ref.id, name: p.displayName }));
  if (!snap) return null;
  const count = runs.filter((r) => runMatchesProject(r, snap.name)).length;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={() => onSelect(snap.id, snap.name)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.md,
        minHeight: 52,
        paddingHorizontal: spacing.sm,
        borderRadius: radius.md,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
        {snap.name}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>{count}</Text>
      <View style={{ width: 20, alignItems: "center" }}>
        {selected ? <Icon name="Check" size={18} color={theme.colors.accent} /> : null}
      </View>
    </Pressable>
  );
}

/** Compact kanban card: body Pressable + sibling ⋯ button (never nested). */
function CompactCard({
  run,
  meta,
  showActions,
  theme,
  onOpen,
  onActs,
}: {
  run: AdeRunSummary;
  meta: ReturnType<typeof mobileCardMeta>;
  showActions: boolean;
  theme: Theme;
  onOpen: () => void;
  onActs?: () => void;
}) {
  const priorityHigh = (run.priority ?? RUN_PRIORITY_DEFAULT) >= 7;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "stretch",
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: radius.lg,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={onOpen}
        style={{ flex: 1, minWidth: 0, paddingLeft: 14, paddingVertical: 12, paddingRight: showActions ? 0 : 14, gap: 6 }}
      >
        <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
          {meta.title}
        </Text>
        {meta.progress ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
            <View style={{ flex: 1, height: 5, borderRadius: radius.pill, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
              <View
                style={{
                  width: `${Math.round((meta.progress.done / meta.progress.total) * 100)}%`,
                  height: "100%",
                  borderRadius: radius.pill,
                  backgroundColor: theme.colors.statusSuccess,
                }}
              />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
              {meta.progress.done}/{meta.progress.total}
            </Text>
          </View>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {meta.project ? (
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), flexShrink: 1 }}>
              {meta.project}
            </Text>
          ) : null}
          {meta.priorityLabel ? (
            <Text
              style={{
                color: priorityHigh ? theme.colors.statusWarning : theme.colors.foregroundMuted,
                fontSize: smSize(theme),
                fontWeight: priorityHigh ? "700" : "600",
              }}
            >
              {meta.priorityLabel}
            </Text>
          ) : null}
          {meta.formalLabel ? (
            <Text style={{ color: theme.colors.statusSuccess, fontSize: smSize(theme), fontWeight: "600" }}>
              {meta.formalLabel}
            </Text>
          ) : null}
          {meta.waitingPosition !== null ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>#{meta.waitingPosition}</Text>
          ) : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), marginLeft: "auto" }}>
            {meta.time}
          </Text>
        </View>
        {meta.waitingOn ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name="Link" size={13} color={theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), flex: 1 }}>
              {meta.waitingOn}
            </Text>
          </View>
        ) : null}
      </Pressable>
      {showActions && onActs ? (
        <MobileIconButton
          icon="Ellipsis"
          label={`Thao tác cho "${run.title}"`}
          theme={theme}
          onPress={onActs}
          style={{ alignSelf: "center", marginRight: 4 }}
        />
      ) : null}
    </View>
  );
}

/** Sort-mode row: 56 px + grip with a PanResponder (compact only). */
function SortRow({
  run,
  index,
  count,
  editable,
  dragging,
  dy,
  theme,
  panHandlers,
  onMoveBy,
}: {
  run: AdeRunSummary;
  index: number;
  count: number;
  editable: boolean;
  dragging: boolean;
  dy: number;
  theme: Theme;
  panHandlers?: GestureResponderHandlers;
  onMoveBy: (dir: -1 | 1) => void;
}) {
  return (
    <View
      style={{
        height: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 14,
        paddingRight: 4,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: dragging ? theme.colors.surface2 : theme.colors.surface1,
        transform: [{ translateY: dragging ? dy : 0 }],
      }}
    >
      <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
        {run.title}
      </Text>
      {editable ? (
        <View
          {...panHandlers}
          accessibilityRole="adjustable"
          accessibilityLabel={`Kéo để sắp xếp "${run.title}"`}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(e) =>
            onMoveBy(e.nativeEvent.actionName === "increment" ? 1 : -1)
          }
          style={{ width: 52, height: 56, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="GripVertical" size={18} color={theme.colors.foregroundMuted} />
        </View>
      ) : (
        <View style={{ width: 52, height: 56 }} />
      )}
    </View>
  );
}

/**
 * Compact Kanban board (prototype screen 1). All data hooks live in
 * KanbanBoard — this component is pure presentation plus the compact-only
 * mutations (priority, cancel, reorder) it needs for its sheets.
 */
export function MobileKanban({
  theme,
  host,
  runs,
  queue,
  ping,
  columns,
  projectRefs,
  projectFilter,
  onProjectFilter,
  includeFailed,
  onIncludeFailed,
  onTogglePause,
  pausePending,
  waitingPosition,
  todoDetailById,
  todoOrder,
  onOpenRun,
  onImportFile,
  onOpenFullForm,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  runs: AdeRunSummary[];
  queue: QueueState | null;
  ping: LoopPingResult | null;
  columns: KanbanBoardColumn[];
  projectRefs: readonly ProjectRef[];
  projectFilter: { id: string; name: string } | null;
  onProjectFilter: (filter: { id: string; name: string } | null) => void;
  includeFailed: boolean;
  onIncludeFailed: (value: boolean) => void;
  onTogglePause: () => void;
  pausePending: boolean;
  waitingPosition: Map<string, number>;
  todoDetailById: Map<string, AdeRun | null>;
  todoOrder: string[];
  onOpenRun: (runId: string) => void;
  onImportFile?: () => void;
  onOpenFullForm?: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();

  const setPriority = useRpc(setRunPriorityRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const reorderQueue = useRpc(reorderQueueRpc);

  const runsById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  const titleOf = useMemo(() => (id: string) => runsById.get(id)?.title, [runsById]);

  // ---- compact-only state ----
  const [activeColumnId, setActiveColumnId] = useState<KanbanColumn>("todo");
  const [sorting, setSorting] = useState(false);
  const [drag, setDrag] = useState<{ runId: string; dy: number; insertIndex: number } | null>(null);
  const [sheet, setSheet] = useState<"loop" | "filter" | null>(null);
  const [actsRunId, setActsRunId] = useState<string | null>(null);
  const [modal, setModal] = useState<{ mode: "create" } | { mode: "edit"; runId: string } | null>(null);
  const [pageWidth, setPageWidth] = useState(0);
  const [stripW, setStripW] = useState(0);
  const [tabsContentW, setTabsContentW] = useState(0);
  const [prioOverride, setPrioOverride] = useState<{ runId: string; value: number } | null>(null);

  const pagerRef = useRef<ScrollView>(null);
  const tabStripRef = useRef<ScrollView>(null);
  const tabLayouts = useRef(new Map<KanbanColumn, TabLayout>());
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingX = useRef(0);
  const didInitPager = useRef(false);
  const prevColumnKey = useRef("");

  const visibleIds = useMemo(() => columns.map((c) => c.id), [columns]);
  const resolvedId = resolveActiveColumn(visibleIds, activeColumnId, "todo") ?? "todo";

  const invalidateRuns = () => {
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "queue"] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "run"] });
  };

  const priorityMutation = useMutation({
    mutationFn: (v: { runId: string; priority: number }) => setPriority(v),
    onSuccess: () => invalidateRuns(),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: (runId: string) => cancelRun({ runId }),
    onSuccess: (_d, runId) => {
      toast.show(`Đã hủy ticket "${runsById.get(runId)?.title ?? runId}"`, { variant: "success" });
      invalidateRuns();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const reorderMutation = useMutation({
    mutationFn: (v: { runId: string; targetRunId: string; position: "before" | "after" }) =>
      reorderQueue(v),
    onSuccess: () => {
      toast.show("Đã sắp xếp lại hàng đợi", { variant: "success" });
      invalidateRuns();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  // ---- pager / tab sync ----
  const goToColumn = (id: KanbanColumn, animated = true) => {
    setSorting(false);
    setDrag(null);
    setActiveColumnId(id);
    if (pageWidth > 0) {
      const idx = visibleIds.indexOf(id);
      if (idx >= 0) pagerRef.current?.scrollTo({ x: idx * pageWidth, animated });
    }
  };

  // Column set changed (failed toggle / project filter): re-resolve the active
  // id and snap the pager without animation. Keyed on the column-id list so a
  // plain tab/swipe change never yanks the pager mid-gesture.
  useEffect(() => {
    const key = visibleIds.join(",");
    if (key === prevColumnKey.current) return;
    prevColumnKey.current = key;
    const resolved = resolveActiveColumn(visibleIds, activeColumnId, "todo");
    if (!resolved) return;
    if (resolved !== activeColumnId) setActiveColumnId(resolved);
    setSorting(false);
    setDrag(null);
    if (pageWidth > 0) {
      const idx = visibleIds.indexOf(resolved);
      if (idx >= 0) pagerRef.current?.scrollTo({ x: idx * pageWidth, animated: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleIds, pageWidth]);

  // First pager layout: snap to the resolved column without animation.
  useEffect(() => {
    if (pageWidth <= 0 || didInitPager.current) return;
    didInitPager.current = true;
    const idx = visibleIds.indexOf(resolvedId);
    if (idx >= 0) pagerRef.current?.scrollTo({ x: idx * pageWidth, animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageWidth]);

  // Keep the active tab visible inside the strip.
  useEffect(() => {
    const layout = tabLayouts.current.get(resolvedId);
    if (layout && stripW > 0) {
      tabStripRef.current?.scrollTo({
        x: tabScrollTarget(layout.x, layout.width, stripW, tabsContentW),
        animated: true,
      });
    }
  }, [resolvedId, stripW, tabsContentW]);

  useEffect(
    () => () => {
      if (scrollTimer.current) clearTimeout(scrollTimer.current);
    },
    [],
  );

  const handlePagerScroll = (e: { nativeEvent: { contentOffset: { x: number } } }) => {
    pendingX.current = e.nativeEvent.contentOffset.x;
    if (scrollTimer.current) return;
    scrollTimer.current = setTimeout(() => {
      scrollTimer.current = null;
      if (pageWidth <= 0) return;
      const idx = columnIndexForOffset(pendingX.current, pageWidth, visibleIds.length);
      const id = visibleIds[idx];
      if (id) setActiveColumnId(id);
    }, 80);
  };

  const handlePagerMomentumEnd = (e: { nativeEvent: { contentOffset: { x: number } } }) => {
    if (pageWidth <= 0) return;
    const idx = columnIndexForOffset(e.nativeEvent.contentOffset.x, pageWidth, visibleIds.length);
    const id = visibleIds[idx];
    if (id) setActiveColumnId(id);
  };

  // ---- derived board data ----
  const loop = mobileLoopStatus(queue, ping);
  const strip = useMemo(() => {
    const filtered = projectFilter
      ? runs.filter((r) => runMatchesProject(r, projectFilter.name))
      : runs;
    return pendingApprovalStrip(filtered);
  }, [runs, projectFilter]);
  const todoBadges = todoQueueBadges(queue, ping);
  const todoColumn = columns.find((c) => c.id === "todo");
  const todoRuns = todoColumn?.runs ?? [];

  const dependencyIdsFor = (run: AdeRunSummary): string[] => {
    const pending = queue?.waitingOnDependencyRunIds.find((w) => w.runId === run.id)
      ?.waitingOnRunIds;
    if (pending && pending.length > 0) return pending;
    const detail = todoDetailById.get(run.id);
    const ids = detail?.intake?.dependsOnRunIds ?? [];
    return ids.filter((id) => {
      const dep = runsById.get(id);
      return !dep || dep.status !== "completed";
    });
  };

  const isTodoEditable = (run: AdeRunSummary) =>
    queue !== null && canEditTodoRun(todoDetailById.get(run.id) ?? null, queue);

  // Clear the optimistic priority once the refreshed run matches it.
  const actsRun = actsRunId ? runsById.get(actsRunId) : undefined;
  useEffect(() => {
    if (prioOverride && actsRun?.priority === prioOverride.value) {
      setPrioOverride(null);
    }
  }, [actsRun?.priority, prioOverride]);

  // ---- sort-mode drag (one PanResponder per row, created lazily) ----
  // Refs keep the cached responders reading the latest order — a stale `index`
  // captured at creation would compute the wrong insert slot after a reorder.
  const todoRunsRef = useRef(todoRuns);
  todoRunsRef.current = todoRuns;
  const todoOrderRef = useRef(todoOrder);
  todoOrderRef.current = todoOrder;
  const panCache = useRef(new Map<string, ReturnType<typeof PanResponder.create>>());
  const panFor = (runId: string) => {
    let pan = panCache.current.get(runId);
    if (!pan) {
      const indexOf = () => todoRunsRef.current.findIndex((r) => r.id === runId);
      const count = () => todoRunsRef.current.length;
      pan = PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          setDrag({ runId, dy: 0, insertIndex: Math.max(0, indexOf()) });
        },
        onPanResponderMove: (_e, g) => {
          setDrag({
            runId,
            dy: g.dy,
            insertIndex: sortInsertIndex(g.dy, Math.max(0, indexOf()), count(), SORT_ROW_PITCH),
          });
        },
        onPanResponderRelease: (_e, g) => {
          const insertIndex = sortInsertIndex(
            g.dy,
            Math.max(0, indexOf()),
            count(),
            SORT_ROW_PITCH,
          );
          setDrag(null);
          const plan = reorderPlanForIndex(todoOrderRef.current, runId, insertIndex);
          if (plan?.kind === "reorder") {
            reorderMutation.mutate({
              runId,
              targetRunId: plan.targetRunId,
              position: plan.position,
            });
          } else if (plan?.kind === "reject") {
            toast.show(plan.reason);
          }
        },
        onPanResponderTerminate: () => setDrag(null),
      });
      panCache.current.set(runId, pan);
    }
    return pan;
  };

  // ---- renderers ----
  const renderCard = (run: AdeRunSummary, column: KanbanColumn) => {
    const meta = mobileCardMeta(run, {
      column,
      waitingPosition: waitingPosition.get(run.id),
      waitingIds: column === "todo" ? dependencyIdsFor(run) : [],
      titleOf,
    });
    const isTodo = column === "todo";
    return (
      <CompactCard
        key={run.id}
        run={run}
        meta={meta}
        showActions={isTodo}
        theme={theme}
        onOpen={() => onOpenRun(run.id)}
        onActs={isTodo ? () => setActsRunId(run.id) : undefined}
      />
    );
  };

  const renderSortRows = () =>
    todoRuns.map((run, index) => {
      const editable = isTodoEditable(run);
      const isDragging = drag?.runId === run.id;
      return (
        <SortRow
          key={run.id}
          run={run}
          index={index}
          count={todoRuns.length}
          editable={editable}
          dragging={isDragging}
          dy={isDragging ? drag.dy : 0}
          theme={theme}
          panHandlers={editable ? panFor(run.id).panHandlers : undefined}
          onMoveBy={(dir) => {
            const plan = moveTodoPlan(todoOrder, run.id, dir);
            if (plan?.kind === "reorder") {
              reorderMutation.mutate({
                runId: run.id,
                targetRunId: plan.targetRunId,
                position: plan.position,
              });
            }
          }}
        />
      );
    });

  const renderColumnBody = (col: KanbanBoardColumn) => {
    if (col.runs.length === 0) {
      return (
        <View style={{ paddingVertical: 36, paddingHorizontal: 24, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), textAlign: "center" }}>
            {emptyColumnText(col.label)}
          </Text>
        </View>
      );
    }
    if (col.id === "todo") {
      return (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: -6, marginBottom: -4 }}>
            <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
              {sorting ? "Kéo tay nắm để đổi thứ tự" : "Chạy theo thứ tự từ trên xuống"}
            </Text>
            {todoBadges.map((b) => (
              <Text
                key={b.label}
                style={{
                  color: b.tone === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning,
                  fontSize: smSize(theme),
                  fontWeight: "700",
                }}
              >
                {b.label}
              </Text>
            ))}
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setSorting((v) => !v);
                setDrag(null);
              }}
              style={{ minHeight: 44, justifyContent: "center", marginRight: -10, flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              {sorting ? null : <Icon name="ArrowUpDown" size={14} color={theme.colors.foreground} />}
              <Text style={{ color: theme.colors.foreground, fontSize: smSize(theme), fontWeight: "700" }}>
                {sorting ? "Xong" : "Sắp xếp"}
              </Text>
            </Pressable>
          </View>
          {sorting ? (
            <View style={{ gap: spacing.sm }}>{renderSortRows()}</View>
          ) : (
            <View style={{ gap: 10 }}>{todoRuns.map((r) => renderCard(r, "todo"))}</View>
          )}
        </>
      );
    }
    return <View style={{ gap: 10 }}>{col.runs.map((r) => renderCard(r, col.id))}</View>;
  };

  // ---- sheets ----
  const actsEditable = actsRun ? isTodoEditable(actsRun) : false;
  const actsIndex = actsRunId ? todoOrder.indexOf(actsRunId) : -1;
  const actsPrioValue =
    prioOverride && prioOverride.runId === actsRunId
      ? prioOverride.value
      : (actsRun?.priority ?? RUN_PRIORITY_DEFAULT);

  const actsItems: ActionSheetItem[] = actsRun
    ? [
        {
          id: "top",
          label: "Đưa lên đầu hàng",
          icon: "ChevronsUp",
          disabled: !actsEditable || actsIndex <= 0,
          onPress: () => {
            const plan = moveToTopPlan(todoOrder, actsRun.id);
            if (plan?.kind === "reorder") {
              reorderMutation.mutate({ runId: actsRun.id, targetRunId: plan.targetRunId, position: plan.position });
            }
          },
        },
        {
          id: "up",
          label: "Lên một bậc",
          icon: "ArrowUp",
          disabled: !actsEditable || !moveTodoPlan(todoOrder, actsRun.id, -1),
          onPress: () => {
            const plan = moveTodoPlan(todoOrder, actsRun.id, -1);
            if (plan?.kind === "reorder") {
              reorderMutation.mutate({ runId: actsRun.id, targetRunId: plan.targetRunId, position: plan.position });
            }
          },
        },
        {
          id: "down",
          label: "Xuống một bậc",
          icon: "ArrowDown",
          disabled: !actsEditable || !moveTodoPlan(todoOrder, actsRun.id, 1),
          onPress: () => {
            const plan = moveTodoPlan(todoOrder, actsRun.id, 1);
            if (plan?.kind === "reorder") {
              reorderMutation.mutate({ runId: actsRun.id, targetRunId: plan.targetRunId, position: plan.position });
            }
          },
        },
        ...(actsEditable
          ? [
              {
                id: "edit",
                label: "Sửa yêu cầu",
                icon: "Pencil",
                onPress: () => setModal({ mode: "edit" as const, runId: actsRun.id }),
              },
            ]
          : []),
        {
          id: "cancel",
          label: "Hủy việc",
          icon: "Trash2",
          danger: true,
          confirm: {
            title: "Hủy việc này?",
            message: `${actsRun.title} — Việc chuyển sang cột Lỗi / Hủy. Các việc đang chờ nó cũng sẽ không chạy.`,
            confirmLabel: "Hủy việc",
            cancelLabel: "Giữ lại",
          },
          onPress: () => cancelMutation.mutate(actsRun.id),
        },
      ]
    : [];

  return (
    <View style={{ flex: 1 }}>
      {/* Status row (48 px) */}
      <View
        style={{
          height: 48,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: spacing.lg,
          paddingRight: 4,
          gap: spacing.sm,
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => setSheet("loop")}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 44 }}
        >
          <View style={{ width: 8, height: 8, borderRadius: radius.pill, backgroundColor: loopToneColor(theme, loop.tone) }} />
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: smSize(theme), fontWeight: "700" }}>
            {loop.label}
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), flexShrink: 1 }}>
            {loopCountsText(queue)}
          </Text>
        </Pressable>
        <MobileIconButton
          icon={queue?.paused ? "Play" : "Pause"}
          label={queue?.paused ? "Tiếp tục hàng đợi" : "Tạm dừng hàng đợi"}
          theme={theme}
          disabled={pausePending || !queue}
          onPress={onTogglePause}
        />
      </View>

      {/* Pending-approval strip */}
      {strip.count > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            if (strip.runs.length === 1) {
              onOpenRun(strip.runs[0]!.id);
            } else {
              goToColumn("awaiting_approval");
            }
          }}
          style={{
            marginHorizontal: spacing.lg,
            marginBottom: spacing.sm,
            minHeight: 56,
            borderRadius: radius.lg,
            backgroundColor: withAlpha(theme.colors.statusWarning, 0.15),
            borderWidth: 1,
            borderColor: withAlpha(theme.colors.statusWarning, 0.45),
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.md,
            paddingLeft: 14,
            paddingRight: 8,
          }}
        >
          <Icon name="ShieldCheck" size={20} color={theme.colors.statusWarning} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: smSize(theme), fontWeight: "700" }}>
              {strip.count} {strip.planOnly ? "kế hoạch" : "lượt"} chờ bạn duyệt
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
              {strip.runs[0]?.title}
            </Text>
          </View>
          <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}

      {/* Column tabs + filter button */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "stretch",
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          flexGrow: 0,
        }}
      >
        <View style={{ justifyContent: "center", paddingHorizontal: 4 }}>
          <MobileIconButton
            icon="ListFilter"
            label="Lọc bảng"
            theme={theme}
            active={projectFilter !== null}
            onPress={() => {
              setSorting(false);
              setSheet("filter");
            }}
          />
        </View>
        <ScrollView
          ref={tabStripRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flex: 1 }}
          onLayout={(e) => setStripW(e.nativeEvent.layout.width)}
          onContentSizeChange={(w) => setTabsContentW(w)}
        >
          <View style={{ flexDirection: "row", alignItems: "stretch" }}>
            {columns.map((col) => {
              const on = col.id === resolvedId;
              const n = col.runs.length;
              const isGate = col.id === "awaiting_approval" && n > 0;
              const pillBg = on
                ? theme.colors.accent
                : isGate
                  ? theme.colors.statusWarning
                  : theme.colors.surface2;
              const pillFg = on
                ? theme.colors.accentForeground
                : isGate
                  ? bestContrastColor(theme.colors.statusWarning, [
                      theme.colors.foreground,
                      theme.colors.accentForeground,
                      theme.colors.surface0,
                    ])
                  : theme.colors.foreground;
              return (
                <Pressable
                  key={col.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  onPress={() => goToColumn(col.id)}
                  onLayout={(e) =>
                    tabLayouts.current.set(col.id, {
                      x: e.nativeEvent.layout.x,
                      width: e.nativeEvent.layout.width,
                    })
                  }
                  style={{ height: 44, justifyContent: "center", paddingHorizontal: 8 }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      height: 32,
                      paddingHorizontal: 10,
                      borderRadius: radius.pill,
                      backgroundColor: on ? theme.colors.accent : "transparent",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: on ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                        fontSize: smSize(theme),
                        fontWeight: on ? "700" : "600",
                      }}
                    >
                      {col.label}
                    </Text>
                    <View
                      style={{
                        minWidth: 20,
                        height: 20,
                        borderRadius: radius.pill,
                        backgroundColor: pillBg,
                        alignItems: "center",
                        justifyContent: "center",
                        paddingHorizontal: 6,
                      }}
                    >
                      <Text style={{ color: pillFg, fontSize: 11, fontWeight: "700" }}>{n}</Text>
                    </View>
                  </View>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
      </View>

      {/* Active project filter chip */}
      {projectFilter ? (
        <View style={{ paddingHorizontal: spacing.lg, paddingTop: spacing.sm }}>
          <MobileChip
            label={`${projectFilter.name} ×`}
            active
            theme={theme}
            onPress={() => {
              setSorting(false);
              onProjectFilter(null);
            }}
          />
        </View>
      ) : null}

      {/* Paging columns */}
      <View style={{ flex: 1 }} onLayout={(e) => setPageWidth(e.nativeEvent.layout.width)}>
        {pageWidth > 0 ? (
          <ScrollView
            ref={pagerRef}
            horizontal
            pagingEnabled
            scrollEnabled={!sorting}
            showsHorizontalScrollIndicator={false}
            onScroll={handlePagerScroll}
            scrollEventThrottle={16}
            onMomentumScrollEnd={handlePagerMomentumEnd}
          >
            {columns.map((col) => (
              <View key={col.id} style={{ width: pageWidth }}>
                <ScrollView
                  style={{ flex: 1 }}
                  scrollEnabled={col.id !== "todo" || !drag}
                  contentContainerStyle={{
                    paddingHorizontal: spacing.lg,
                    paddingTop: spacing.md,
                    paddingBottom: 96,
                    gap: 10,
                  }}
                >
                  {renderColumnBody(col)}
                </ScrollView>
              </View>
            ))}
          </ScrollView>
        ) : null}
      </View>

      {sorting ? null : (
        <MobileFab label="Việc mới" theme={theme} onPress={() => setModal({ mode: "create" })} />
      )}

      {/* Sheets */}
      <MobileSheet
        open={sheet === "loop"}
        onOpenChange={(open) => setSheet(open ? "loop" : null)}
        title="Chế độ 24/7"
        theme={theme}
        footer={
          <MobileButton
            label={queue?.paused ? "Tiếp tục hàng đợi" : "Tạm dừng hàng đợi"}
            icon={queue?.paused ? "Play" : "Pause"}
            theme={theme}
            variant={queue?.paused ? "primary" : "secondary"}
            disabled={pausePending || !queue}
            onPress={onTogglePause}
          />
        }
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize(theme) }}>
          ADE tự nhận việc từ cột TODO theo thứ tự và chạy tối đa{" "}
          {queue?.maxActiveRuns ?? "—"} lượt cùng lúc. Bạn không cần mở ADE liên tục.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
          Việc có liên kết sẽ chờ việc trước xong, kể cả khi còn suất trống.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
          Chế độ 24/7: tác tử Paseo theo lịch gọi ade_job_status để ADE thức dậy, nhận ticket từ
          TODO và tiếp tục lượt chạy — bạn không cần mở ADE liên tục.
        </Text>
        {queue?.paused && queue.pausedReason ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize(theme) }}>
            Lý do tạm dừng: {queue.pausedReason}
          </Text>
        ) : null}
      </MobileSheet>

      <MobileSheet
        open={sheet === "filter"}
        onOpenChange={(open) => setSheet(open ? "filter" : null)}
        title="Lọc bảng"
        theme={theme}
      >
        <View style={{ marginHorizontal: -spacing.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: projectFilter === null }}
            onPress={() => {
              setSorting(false);
              onProjectFilter(null);
              setSheet(null);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: spacing.md,
              minHeight: 52,
              paddingHorizontal: spacing.sm,
              borderRadius: radius.md,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
              Tất cả dự án
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>{runs.length}</Text>
            <View style={{ width: 20, alignItems: "center" }}>
              {projectFilter === null ? <Icon name="Check" size={18} color={theme.colors.accent} /> : null}
            </View>
          </Pressable>
          {projectRefs.map((ref) => (
            <FilterProjectRow
              key={ref.key}
              projectRef={ref}
              runs={runs}
              selected={projectFilter?.id === ref.id}
              theme={theme}
              onSelect={(id, name) => {
                setSorting(false);
                onProjectFilter({ id, name });
                setSheet(null);
              }}
            />
          ))}
        </View>
        <MobileSwitchRow
          label="Hiện cột Lỗi / Hủy"
          value={includeFailed}
          onValueChange={(v) => {
            setSorting(false);
            onIncludeFailed(v);
          }}
          theme={theme}
        />
      </MobileSheet>

      {/* Thao tác sheet for a TODO card */}
      <MobileActionSheet
        open={actsRunId !== null}
        onOpenChange={(open) => {
          if (!open) setActsRunId(null);
        }}
        title="Thao tác"
        theme={theme}
        items={actsItems}
        header={
          actsRun ? (
            <View style={{ gap: spacing.md, marginBottom: spacing.sm }}>
              <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                {actsRun.title}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
                    Ưu tiên
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                    {priorityTierLabel(actsPrioValue)}
                  </Text>
                </View>
                <MobileStepper
                  value={actsPrioValue}
                  min={0}
                  max={9}
                  step={1}
                  theme={theme}
                  format={(v) => `P${v}`}
                  onChange={(v) => {
                    setPrioOverride({ runId: actsRun.id, value: v });
                    priorityMutation.mutate({ runId: actsRun.id, priority: v });
                  }}
                />
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                Ưu tiên có thể đổi theo vị trí mới.
              </Text>
            </View>
          ) : null
        }
      />

      {modal ? (
        <CreateTicketModal
          compact
          theme={theme}
          host={host}
          editRunId={modal.mode === "edit" ? modal.runId : null}
          defaultProjectId={projectFilter?.id ?? null}
          runs={runs}
          onImportFile={onImportFile}
          onOpenFullForm={onOpenFullForm}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            goToColumn("todo");
          }}
        />
      ) : null}
    </View>
  );
}
