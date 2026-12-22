import type { PluginHostProps, ProjectRef, WorkspaceRef } from "@getpaseo/plugin/client";
import { useProjects, useWorkspace, useWorkspaces } from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, TextInput } from "@getpaseo/plugin/client/ui";
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  firstExecutionTarget,
  isExecutionTarget,
  type WorkspaceTargetInput,
  type WorkspaceTargetRole,
} from "../../shared/contracts";
import {
  matchesWorkspaceFilter,
  reconcileTargetsAndPrimary,
  type WorkspaceCardSnapshot,
  type WorkspaceFilterState,
  type WorkspaceRepoFilter,
  type WorkspaceStatusFilter,
} from "../lib/ade-helpers";

interface WorkspaceCardSelectedSnapshot extends WorkspaceCardSnapshot {
  project: ProjectRef;
}

const REPO_FILTERS: { id: WorkspaceRepoFilter; label: string }[] = [
  { id: "all", label: "Tất cả" },
  { id: "git", label: "Git" },
  { id: "non_git", label: "Không phải Git" },
  { id: "worktree", label: "Worktree" },
];

const STATUS_FILTERS: { id: WorkspaceStatusFilter; label: string }[] = [
  { id: "all", label: "Mọi trạng thái" },
  { id: "running", label: "Đang chạy" },
  { id: "waiting", label: "Đang chờ" },
  { id: "needs_input", label: "Cần nhập liệu" },
  { id: "attention", label: "Cần chú ý" },
  { id: "done", label: "Hoàn thành" },
  { id: "failed", label: "Thất bại" },
];

function statusColor(status: string, theme: PluginHostProps["theme"]): string {
  switch (status) {
    case "running":
      return theme.colors.accent;
    case "needs_input":
    case "attention":
    case "waiting":
      return theme.colors.statusWarning;
    case "failed":
      return theme.colors.statusDanger;
    case "done":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "needs_input":
      return "Cần nhập liệu";
    case "running":
      return "Đang chạy";
    case "waiting":
      return "Đang chờ";
    case "attention":
      return "Cần chú ý";
    case "failed":
      return "Thất bại";
    case "done":
      return "Hoàn thành";
    default:
      return status;
  }
}

function FilterChip({
  label,
  active,
  onPress,
  theme,
  icon,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  theme: PluginHostProps["theme"];
  icon?: string;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      {icon ? (
        <Icon
          name={icon}
          size={12}
          color={active ? theme.colors.accent : theme.colors.foregroundMuted}
        />
      ) : null}
      <Text
        style={{
          color: active ? theme.colors.accent : theme.colors.foregroundMuted,
          fontSize: smSize,
          fontWeight: active ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function TargetRoleControls({
  role,
  isPrimary,
  onSetRole,
  onSetPrimary,
  theme,
}: {
  role: WorkspaceTargetRole;
  isPrimary: boolean;
  onSetRole: (role: WorkspaceTargetRole) => void;
  onSetPrimary: () => void;
  theme: PluginHostProps["theme"];
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const isFull = role !== "docs_only";

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => onSetRole("full")}
        style={{
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: isFull ? theme.colors.accent : theme.colors.border,
          backgroundColor: isFull ? theme.colors.accent : theme.colors.surface0,
        }}
      >
        <Text
          style={{
            color: isFull ? theme.colors.accentForeground : theme.colors.foregroundMuted,
            fontSize: smSize,
            fontWeight: isFull ? "700" : "500",
          }}
        >
          Mục tiêu đầy đủ
        </Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        onPress={() => onSetRole("docs_only")}
        style={{
          paddingHorizontal: 8,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: !isFull ? theme.colors.statusWarning : theme.colors.border,
          backgroundColor: !isFull ? theme.colors.surface2 : theme.colors.surface0,
        }}
      >
        <Text
          style={{
            color: !isFull ? theme.colors.statusWarning : theme.colors.foregroundMuted,
            fontSize: smSize,
            fontWeight: !isFull ? "700" : "500",
          }}
        >
          Chỉ tài liệu
        </Text>
      </Pressable>

      {isFull ? (
        <Pressable
          accessibilityRole="button"
          onPress={onSetPrimary}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: isPrimary ? theme.colors.statusSuccess : theme.colors.border,
            backgroundColor: isPrimary ? theme.colors.surface2 : theme.colors.surface0,
          }}
        >
          <Icon
            name={isPrimary ? "Star" : "Circle"}
            size={12}
            color={isPrimary ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
          />
          <Text
            style={{
              color: isPrimary ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
              fontSize: smSize,
              fontWeight: isPrimary ? "700" : "500",
            }}
          >
            {isPrimary ? "Chính" : "Đặt làm chính"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function WorkspaceCard({
  workspaceRef,
  filters,
  selectedTarget,
  isPrimary,
  visibleTargetsRef,
  onVisibilityChange,
  onToggle,
  onSetRole,
  onSetPrimary,
  theme,
}: {
  workspaceRef: WorkspaceRef;
  filters: WorkspaceFilterState;
  selectedTarget?: WorkspaceTargetInput;
  isPrimary: boolean;
  visibleTargetsRef: MutableRefObject<Map<string, WorkspaceTargetInput>>;
  onVisibilityChange: (workspaceId: string, visible: boolean) => void;
  onToggle: (target: WorkspaceTargetInput) => void;
  onSetRole: (workspaceId: string, role: WorkspaceTargetRole) => void;
  onSetPrimary: (workspaceId: string) => void;
  theme: PluginHostProps["theme"];
}) {
  const snap = useWorkspace(
    workspaceRef,
    (w): WorkspaceCardSelectedSnapshot => ({
      workspaceId: w.id,
      cwd: w.directory,
      name: w.title ?? w.name,
      projectName: w.projectDisplayName,
      isGit: w.projectKind === "git",
      project: w.project,
      branch: w.branch,
      kind: w.kind,
      projectKind: w.projectKind,
      status: w.status,
      indicator: w.indicator,
      directory: w.directory,
      labels: w.labels,
      pinnedAt: w.pinnedAt,
    }),
  );

  const isVisible = Boolean(snap && matchesWorkspaceFilter(snap, filters));
  const workspaceId = snap?.workspaceId ?? null;
  const cwd = snap?.cwd ?? null;
  const name = snap?.name ?? null;
  const projectName = snap?.projectName ?? null;
  const isGit = snap?.isGit ?? false;

  useEffect(() => {
    if (!isVisible || !workspaceId || !cwd || !name || !projectName) {
      return;
    }
    visibleTargetsRef.current.set(workspaceId, {
      workspaceId,
      cwd,
      name,
      projectName,
      isGit,
    });
    onVisibilityChange(workspaceId, true);

    return () => {
      visibleTargetsRef.current.delete(workspaceId);
      onVisibilityChange(workspaceId, false);
    };
  }, [
    isVisible,
    workspaceId,
    cwd,
    name,
    projectName,
    isGit,
    visibleTargetsRef,
    onVisibilityChange,
  ]);

  if (!isVisible || !snap) return null;

  const selected = Boolean(selectedTarget);
  const role: WorkspaceTargetRole = selectedTarget?.targetRole ?? "full";
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const effectiveStatus = snap.indicator || snap.status;

  return (
    <View
      style={{
        padding: 10,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        gap: 8,
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={() =>
          onToggle({
            workspaceId: snap.workspaceId,
            cwd: snap.cwd,
            name: snap.name,
            projectName: snap.projectName,
            isGit: snap.isGit,
          })
        }
        style={{ gap: 5 }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1 }}>
            <Icon
              name={selected ? "CheckSquare" : "Square"}
              size={15}
              color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Icon
              name={snap.kind === "worktree" ? "GitFork" : snap.isGit ? "GitBranch" : "Folder"}
              size={14}
              color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: baseSize,
                fontWeight: selected ? "700" : "600",
                flexShrink: 1,
              }}
            >
              {snap.name}
            </Text>
            {snap.pinnedAt ? (
              <Icon name="Pin" size={12} color={theme.colors.accent} />
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: statusColor(effectiveStatus, theme),
                }}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {statusLabel(effectiveStatus)}
              </Text>
            </View>
          </View>
        </View>

        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}
        >
          {snap.directory}
        </Text>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {snap.branch ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                nhánh: {snap.branch}
              </Text>
            </View>
          ) : null}
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {snap.kind} · {snap.projectKind}
            </Text>
          </View>
          {snap.labels.map((lbl) => (
            <View
              key={lbl}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 11 }}>#{lbl}</Text>
            </View>
          ))}
        </View>
      </Pressable>

      {selected ? (
        <View
          style={{
            paddingTop: 6,
            borderTopWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <TargetRoleControls
            role={role}
            isPrimary={isPrimary}
            onSetRole={(nextRole) => onSetRole(snap.workspaceId, nextRole)}
            onSetPrimary={() => onSetPrimary(snap.workspaceId)}
            theme={theme}
          />
        </View>
      ) : null}
    </View>
  );
}

function ProjectGroupSection({
  groupKey,
  groupTitle,
  projectRef,
  workspaceRefs,
  filters,
  selectedById,
  primaryWorkspaceId,
  visibleTargetsRef,
  onToggle,
  onSetRole,
  onSetPrimary,
  theme,
}: {
  groupKey: string;
  groupTitle: string | null;
  projectRef?: ProjectRef;
  workspaceRefs: readonly WorkspaceRef[];
  filters: WorkspaceFilterState;
  selectedById: ReadonlyMap<string, WorkspaceTargetInput>;
  primaryWorkspaceId?: string;
  visibleTargetsRef: MutableRefObject<Map<string, WorkspaceTargetInput>>;
  onToggle: (target: WorkspaceTargetInput) => void;
  onSetRole: (workspaceId: string, role: WorkspaceTargetRole) => void;
  onSetPrimary: (workspaceId: string) => void;
  theme: PluginHostProps["theme"];
}) {
  const [visibleIds, setVisibleIds] = useState<Set<string>>(() => new Set());

  const handleVisibilityChange = useCallback((workspaceId: string, visible: boolean) => {
    setVisibleIds((prev) => {
      const has = prev.has(workspaceId);
      if (has === visible) return prev;
      const next = new Set(prev);
      if (visible) {
        next.add(workspaceId);
      } else {
        next.delete(workspaceId);
      }
      return next;
    });
  }, []);

  const smSize = theme.fontSize?.sm ?? 12;
  const hasVisible = visibleIds.size > 0;

  return (
    <View style={{ gap: hasVisible ? 6 : 0 }}>
      {hasVisible ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 4,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {projectRef ? (
              <ProjectIcon
                project={projectRef}
                size={16}
                displayName={groupTitle ?? groupKey}
              />
            ) : (
              <Icon name="Folder" size={15} color={theme.colors.foregroundMuted} />
            )}
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
              {groupTitle ?? groupKey}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {visibleIds.size} workspace
          </Text>
        </View>
      ) : null}

      {workspaceRefs.map((ref) => (
        <WorkspaceCard
          key={ref.key}
          workspaceRef={ref}
          filters={filters}
          selectedTarget={selectedById.get(ref.id)}
          isPrimary={primaryWorkspaceId === ref.id}
          visibleTargetsRef={visibleTargetsRef}
          onVisibilityChange={handleVisibilityChange}
          onToggle={onToggle}
          onSetRole={onSetRole}
          onSetPrimary={onSetPrimary}
          theme={theme}
        />
      ))}
    </View>
  );
}

export function WorkspacePicker({
  host,
  theme,
  selectedTargets,
  primaryWorkspaceId,
  onChange,
}: {
  host: PluginHostProps["host"];
  theme: PluginHostProps["theme"];
  selectedTargets: readonly WorkspaceTargetInput[];
  primaryWorkspaceId?: string;
  onChange: (next: {
    targets: WorkspaceTargetInput[];
    primaryWorkspaceId: string | undefined;
  }) => void;
}) {
  const workspaceGroups = useWorkspaces({
    hosts: [host.id],
    where: (w) => !w.background && w.archivingAt === null,
    groupBy: (w) => ({ key: w.projectId, title: w.projectDisplayName }),
    orderBy: "name",
  });
  const projectRefs = useProjects({ hosts: [host.id] });

  const [search, setSearch] = useState("");
  const [repoFilter, setRepoFilter] = useState<WorkspaceRepoFilter>("all");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState<WorkspaceStatusFilter>("all");

  const visibleTargetsRef = useRef<Map<string, WorkspaceTargetInput>>(new Map());

  const projectRefById = useMemo(() => {
    const map = new Map<string, ProjectRef>();
    for (const ref of projectRefs) {
      map.set(ref.id, ref);
    }
    return map;
  }, [projectRefs]);

  const activeWorkspaceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of workspaceGroups) {
      for (const ref of group.items) {
        ids.add(ref.id);
      }
    }
    return ids;
  }, [workspaceGroups]);

  const selectedById = useMemo(() => {
    const map = new Map<string, WorkspaceTargetInput>();
    for (const target of selectedTargets) {
      map.set(target.workspaceId, target);
    }
    return map;
  }, [selectedTargets]);

  const unavailableTargets = useMemo(
    () => selectedTargets.filter((t) => !activeWorkspaceIds.has(t.workspaceId)),
    [selectedTargets, activeWorkspaceIds],
  );

  const filters = useMemo<WorkspaceFilterState>(
    () => ({
      search,
      repo: repoFilter,
      pinnedOnly,
      status: statusFilter,
    }),
    [search, repoFilter, pinnedOnly, statusFilter],
  );

  const toggleTarget = useCallback(
    (target: WorkspaceTargetInput) => {
      const exists = selectedTargets.some((t) => t.workspaceId === target.workspaceId);
      const nextTargets = exists
        ? selectedTargets.filter((t) => t.workspaceId !== target.workspaceId)
        : [...selectedTargets, { ...target, targetRole: target.targetRole ?? "full" }];
      onChange(reconcileTargetsAndPrimary(nextTargets, primaryWorkspaceId));
    },
    [selectedTargets, primaryWorkspaceId, onChange],
  );

  const setTargetRole = useCallback(
    (workspaceId: string, role: WorkspaceTargetRole) => {
      const nextTargets = selectedTargets.map((t) =>
        t.workspaceId === workspaceId ? { ...t, targetRole: role } : t,
      );
      onChange(reconcileTargetsAndPrimary(nextTargets, primaryWorkspaceId));
    },
    [selectedTargets, primaryWorkspaceId, onChange],
  );

  const setPrimary = useCallback(
    (workspaceId: string) => {
      onChange(reconcileTargetsAndPrimary(selectedTargets, workspaceId));
    },
    [selectedTargets, onChange],
  );

  const selectAllVisible = useCallback(() => {
    const visibleList = Array.from(visibleTargetsRef.current.values());
    if (visibleList.length === 0) return;

    const existingIds = new Set(selectedTargets.map((t) => t.workspaceId));
    const additions = visibleList
      .filter((t) => !existingIds.has(t.workspaceId))
      .map((t) => ({ ...t, targetRole: "full" as const }));

    if (additions.length === 0) return;
    onChange(reconcileTargetsAndPrimary([...selectedTargets, ...additions], primaryWorkspaceId));
  }, [selectedTargets, primaryWorkspaceId, onChange]);

  const clearSelection = useCallback(() => {
    onChange({ targets: [], primaryWorkspaceId: undefined });
  }, [onChange]);

  const fullCount = selectedTargets.filter(isExecutionTarget).length;
  const docsOnlyCount = selectedTargets.length - fullCount;
  const hasFullTarget = Boolean(firstExecutionTarget(selectedTargets));
  const hasActiveFilters =
    search.trim().length > 0 || repoFilter !== "all" || pinnedOnly || statusFilter !== "all";

  const smSize = theme.fontSize?.sm ?? 12;

  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Workspace mục tiêu ({selectedTargets.length} đã chọn · {fullCount} đầy đủ · {docsOnlyCount}{" "}
          chỉ tài liệu) *
        </Text>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            onPress={selectAllVisible}
            style={{
              paddingHorizontal: 9,
              paddingVertical: 5,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
              Chọn tất cả đang hiển thị
            </Text>
          </Pressable>
          {selectedTargets.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={clearSelection}
              style={{
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Bỏ chọn
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {selectedTargets.length > 0 && !hasFullTarget ? (
        <View
          style={{
            padding: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "600" }}>
            Cần đánh dấu ít nhất một workspace đã chọn là "Mục tiêu đầy đủ" để chạy tranh luận và thực thi.
          </Text>
        </View>
      ) : null}

      {/* Search & Filters */}
      <View
        style={{
          padding: 10,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Tìm workspace, dự án, nhánh, đường dẫn hoặc nhãn…"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              flex: 1,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              fontSize: smSize,
            }}
          />
          {hasActiveFilters ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setSearch("");
                setRepoFilter("all");
                setPinnedOnly(false);
                setStatusFilter("all");
              }}
              style={{
                paddingHorizontal: 9,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Đặt lại
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {REPO_FILTERS.map((rf) => (
            <FilterChip
              key={rf.id}
              label={rf.label}
              active={repoFilter === rf.id}
              onPress={() => setRepoFilter(rf.id)}
              theme={theme}
            />
          ))}
          <FilterChip
            label="Đã ghim"
            icon="Pin"
            active={pinnedOnly}
            onPress={() => setPinnedOnly((v) => !v)}
            theme={theme}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {STATUS_FILTERS.map((sf) => (
            <FilterChip
              key={sf.id}
              label={sf.label}
              active={statusFilter === sf.id}
              onPress={() => setStatusFilter(sf.id)}
              theme={theme}
            />
          ))}
        </View>
      </View>

      {/* Unavailable selected targets preserved from templateRun / archived workspaces */}
      {unavailableTargets.length > 0 ? (
        <View
          style={{
            padding: 10,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "700" }}>
            Mục tiêu đã chọn không khả dụng ({unavailableTargets.length})
          </Text>
          {unavailableTargets.map((target) => {
            const role: WorkspaceTargetRole = target.targetRole ?? "full";
            const isPrimary = primaryWorkspaceId === target.workspaceId;
            return (
              <View
                key={target.workspaceId}
                style={{
                  padding: 8,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 6,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                      {target.projectName} / {target.name} (không khả dụng)
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                    >
                      {target.cwd}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => toggleTarget(target)}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: smSize, fontWeight: "600" }}>
                      Gỡ
                    </Text>
                  </Pressable>
                </View>

                <TargetRoleControls
                  role={role}
                  isPrimary={isPrimary}
                  onSetRole={(nextRole) => setTargetRole(target.workspaceId, nextRole)}
                  onSetPrimary={() => setPrimary(target.workspaceId)}
                  theme={theme}
                />
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Grouped active workspaces */}
      {workspaceGroups.length === 0 ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Không tìm thấy workspace đang hoạt động trên máy chủ {host.label}.
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {workspaceGroups.map((group) => (
            <ProjectGroupSection
              key={group.key}
              groupKey={group.key}
              groupTitle={group.title}
              projectRef={projectRefById.get(group.key)}
              workspaceRefs={group.items}
              filters={filters}
              selectedById={selectedById}
              primaryWorkspaceId={primaryWorkspaceId}
              visibleTargetsRef={visibleTargetsRef}
              onToggle={toggleTarget}
              onSetRole={setTargetRole}
              onSetPrimary={setPrimary}
              theme={theme}
            />
          ))}
        </View>
      )}
    </View>
  );
}
