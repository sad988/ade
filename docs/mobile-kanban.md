# Mobile Kanban (MOB-2)

When `layout.compact === true`, the **Kanban** view renders
`client/components/mobile-kanban.tsx` (`MobileKanban`) instead of the desktop
column board. The visual source of truth is the approved prototype
`.artifacts/prototypes/ade-mobile-v1.html` (390 px frames, Vietnamese copy).
Desktop (`compact === false`) is unchanged: `KanbanBoard` keeps every hook,
query and mutation it had before, then early-returns into `MobileKanban` after
the hook block so hook order never differs between layouts.

All layout-independent logic lives in
`client/lib/mobile-kanban-helpers.ts` and is covered by
`tests/mobile-kanban.test.ts` (`npm test`). The helpers take plain data
(`KanbanColumn[]`, `QueueState`, run summaries) and return view models — no
React Native imports — so column resolution, meta lines and reorder planning
stay unit-testable.

## Screen structure (top → bottom)

1. **Status row (48 px)** — loop tone dot + label from
   `mobileLoopStatus(queue, ping)` ("Đang chạy 24/7" / "Đã tạm dừng" / …),
   `loopCountsText(queue)` summary, and a pause/resume `MobileIconButton`
   wired to `setQueuePausedRpc` via the board's `pauseMutation`. Tapping the
   label opens the "Chế độ 24/7" sheet.
2. **Pending-approval strip** — shown only when
   `pendingApprovalStrip(runs)` reports `count > 0`. "N kế hoạch/lượt chờ bạn
   duyệt" tinted with `statusWarning`; one run opens it directly, several
   jump to the `awaiting_approval` column.
3. **Column tabs + filter** — a leading "Lọc bảng" `MobileIconButton` (active
   state when a project filter is set), then a horizontal tab strip: one tab
   per visible `KanbanBoardColumn` with label + count pill. The selected tab
   gets the accent background; a non-empty `awaiting_approval` count pill is
   warning-tinted with `bestContrastColor` text. The active tab auto-scrolls
   into view via `tabScrollTarget`.
4. **Active project filter chip** — `MobileChip` "{name} ×" clears the
   filter (board-level `projectFilter` state, shared with desktop).
5. **Paging columns** — a horizontal `pagingEnabled` `ScrollView`, one page
   per column at `pageWidth`. Each page is a vertical `ScrollView` of cards.
   `columnIndexForOffset` maps scroll offset → column so swiping updates the
   tab highlight; tapping a tab calls `goToColumn`, which scrolls the pager
   (animated) and exits sort mode. `resolveActiveColumn` re-resolves the
   active id whenever the column-id list changes (failed-toggle / project
   filter) and snaps the pager without animation — keyed on the id list so a
   mid-swipe tab change never yanks the pager.
6. **FAB "Việc mới"** — hidden while sort mode is active; opens
   `CreateTicketModal compact` in create mode.

## Cards

`CompactCard` is a card shell whose body is one `Pressable` (opens the run)
with a **sibling** `⋯` `MobileIconButton` (never nested pressables). TODO
cards show the action button; other columns render a spacer so titles align.
`mobileCardMeta(run, …)` builds the meta line per column: project, relative
time, priority tier (`priorityTierLabel`: Cao ≥ 7 / Thường ≥ 4 / Thấp),
waiting position, dependency titles (from `queue.waitingOnDependencyRunIds`
falling back to `intake.dependsOnRunIds` on the fetched run detail), formal
`proved/total`, and plan-only gate markers.

## Sheets

- **"Chế độ 24/7"** (`MobileSheet`): explains the loop and carries the
  pause/resume `MobileButton` in the fixed footer; shows `pausedReason` when
  paused.
- **"Lọc bảng"** (`MobileSheet`): "Tất cả dự án" row plus one
  `FilterProjectRow` per `projectRef` (project name via `useProject`, run
  count via `runMatchesProject`), and a `MobileSwitchRow` for
  `includeFailed` ("Hiện cột Lỗi / Hủy"). Picking a project closes the sheet.
- **"Thao tác"** (`MobileActionSheet`) — TODO cards only. Header shows the
  title and a `MobileStepper` (0–9, `P{n}` format) bound to
  `setRunPriorityRpc` with an optimistic `prioOverride` that clears once the
  refreshed run matches. Items: "Đưa lên đầu hàng" (`moveToTopPlan`),
  "Lên/Xuống một bậc" (`moveTodoPlan`), "Sửa yêu cầu" (edit modal, only when
  `canEditTodoRun`), and "Hủy việc" (`danger` + two-step `confirm` →
  `cancelRunRpc`). Reorder items compute a `KanbanDropPlan` from
  `todoOrder` and fire `reorderQueueRpc`; non-reorder plans surface the
  helper's `reason` as a toast.

## Sort mode

The TODO column header has a "Sắp xếp" toggle (badge row also shows
`todoQueueBadges`). While active:

- Cards are replaced by `SortRow`s (56 px rows, grip icon) in TODO order.
- Each editable row owns a lazily-created `PanResponder`
  (`panFor(runId)`); `todoRunsRef`/`todoOrderRef` keep cached responders
  reading the latest order so a reorder mid-drag can't compute a stale slot.
- `onPanResponderMove` → `sortInsertIndex(dy, index, count, SORT_ROW_PITCH)`
  (64 px pitch); `onPanResponderRelease` → `reorderPlanForIndex` →
  `reorderQueueRpc`. The dragged row translates by `dy`; the vertical list
  `ScrollView` disables scrolling while a drag is in flight, and the pager
  is `scrollEnabled={!sorting}`.
- Accessibility fallback: rows expose `accessibilityRole="adjustable"` with
  increment/decrement actions mapped to `moveTodoPlan(±1)`.
- Exiting sort mode (toggle, tab change, column-set change, filter change)
  clears `drag` and re-enables scrolling.

## Create / edit

`CreateTicketModal` gained a `compact` branch: it renders
`MobileCreateJobSheet` (`client/components/mobile-create-job.tsx`) instead of
the desktop `Modal`. Optional props `runs`, `onImportFile`,
`onOpenFullForm` feed the mobile sheet's "Chạy sau việc khác" picker and its
footer links; `AdeScreen` wires them to the Queue view and the full
`NewRunForm` compose flow. Desktop callers pass none of these and get the
unchanged modal.

## Shared helpers touched

`client/lib/kanban-helpers.ts` exports `dropTargetForInsertIndex(others,
insertIndex)` — the slot→(hoverRunId, position) conversion previously inline
in `KanbanBoard.applyDrop`, now shared with the mobile reorder planner. The
desktop `applyDrop` calls it with identical semantics.
