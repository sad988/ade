import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects } from "@getpaseo/plugin/client";
import { Icon, ProjectIcon, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  firstExecutionTarget,
  isExecutionTarget,
  type ProjectTargetInput,
  type WorkspaceTargetRole,
} from "../../shared/contracts";
import { takesJobs } from "../lib/home";
import { reconcileProjectTargetsAndPrimary } from "../lib/ade-helpers";

function ProjectTargetRoleControls({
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
          Mục tiêu đầy đủ (workspace mới)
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

function ProjectCard({
  projectRef,
  search,
  selectedTarget,
  isPrimary,
  hasSavedDocs,
  onResolve,
  onToggle,
  onSetRole,
  onSetPrimary,
  theme,
}: {
  projectRef: ProjectRef;
  search: string;
  selectedTarget?: ProjectTargetInput;
  isPrimary: boolean;
  hasSavedDocs: boolean;
  onResolve: (project: ProjectTargetInput) => void;
  onToggle: (project: ProjectTargetInput) => void;
  onSetRole: (projectId: string, role: WorkspaceTargetRole) => void;
  onSetPrimary: (projectId: string) => void;
  theme: PluginHostProps["theme"];
}) {
  const snap = useProject(projectRef, (p) => ({
    projectId: p.ref.id,
    projectName: p.displayName,
    rootPath: p.rootPath,
    isGit: p.kind === "git",
    kind: p.kind,
  }));

  const projectId = snap?.projectId ?? null;
  const projectName = snap?.projectName ?? null;
  const rootPath = snap?.rootPath ?? null;
  const isGit = snap?.isGit ?? false;

  useEffect(() => {
    if (!projectId || !projectName || !rootPath) return;
    onResolve({ projectId, projectName, rootPath, isGit });
  }, [projectId, projectName, rootPath, isGit, onResolve]);

  if (!snap) return null;

  const query = search.trim().toLowerCase();
  if (query) {
    const haystack = `${snap.projectName} ${snap.rootPath} ${snap.kind}`.toLowerCase();
    if (!haystack.includes(query)) return null;
  }

  const selected = Boolean(selectedTarget);
  const role: WorkspaceTargetRole = selectedTarget?.targetRole ?? "full";
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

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
            projectId: snap.projectId,
            projectName: snap.projectName,
            rootPath: snap.rootPath,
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
            <ProjectIcon project={projectRef} size={16} displayName={snap.projectName} />
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: baseSize,
                fontWeight: selected ? "700" : "600",
                flexShrink: 1,
              }}
            >
              {snap.projectName}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {hasSavedDocs ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 999,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                  Đã lưu tài liệu
                </Text>
              </View>
            ) : null}
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 999,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {snap.isGit ? "git" : snap.kind}
              </Text>
            </View>
          </View>
        </View>

        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {snap.rootPath}
        </Text>
      </Pressable>

      {selected ? (
        <View
          style={{
            paddingTop: 6,
            borderTopWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <ProjectTargetRoleControls
            role={role}
            isPrimary={isPrimary}
            onSetRole={(nextRole) => onSetRole(snap.projectId, nextRole)}
            onSetPrimary={() => onSetPrimary(snap.projectId)}
            theme={theme}
          />
        </View>
      ) : null}
    </View>
  );
}

export function ProjectPicker({
  host,
  theme,
  selectedProjects,
  primaryProjectId,
  savedDocsProjectIds,
  onProjectsResolved,
  onChange,
}: {
  host: PluginHostProps["host"];
  theme: PluginHostProps["theme"];
  selectedProjects: readonly ProjectTargetInput[];
  primaryProjectId?: string;
  savedDocsProjectIds?: ReadonlySet<string>;
  onProjectsResolved?: (project: ProjectTargetInput) => void;
  onChange: (next: {
    projects: ProjectTargetInput[];
    primaryProjectId: string | undefined;
  }) => void;
}) {
  const projectRefs = useProjects({ hosts: [host.id], where: takesJobs });
  const [search, setSearch] = useState("");

  const selectedById = useMemo(() => {
    const map = new Map<string, ProjectTargetInput>();
    for (const p of selectedProjects) {
      map.set(p.projectId, p);
    }
    return map;
  }, [selectedProjects]);

  const handleResolve = useCallback(
    (project: ProjectTargetInput) => {
      onProjectsResolved?.(project);
    },
    [onProjectsResolved],
  );

  const toggleProject = useCallback(
    (project: ProjectTargetInput) => {
      const exists = selectedProjects.some((p) => p.projectId === project.projectId);
      const next = exists
        ? selectedProjects.filter((p) => p.projectId !== project.projectId)
        : [...selectedProjects, { ...project, targetRole: project.targetRole ?? "full" }];
      onChange(reconcileProjectTargetsAndPrimary(next, primaryProjectId));
    },
    [selectedProjects, primaryProjectId, onChange],
  );

  const setProjectRole = useCallback(
    (projectId: string, role: WorkspaceTargetRole) => {
      const next = selectedProjects.map((p) =>
        p.projectId === projectId ? { ...p, targetRole: role } : p,
      );
      onChange(reconcileProjectTargetsAndPrimary(next, primaryProjectId));
    },
    [selectedProjects, primaryProjectId, onChange],
  );

  const setPrimary = useCallback(
    (projectId: string) => {
      onChange(reconcileProjectTargetsAndPrimary(selectedProjects, projectId));
    },
    [selectedProjects, onChange],
  );

  const fullCount = selectedProjects.filter(isExecutionTarget).length;
  const docsOnlyCount = selectedProjects.length - fullCount;
  const hasFullTarget = Boolean(firstExecutionTarget(selectedProjects));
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
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
            Dự án mục tiêu ({selectedProjects.length} đã chọn · {fullCount} đầy đủ · {docsOnlyCount}{" "}
            chỉ tài liệu) *
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            Mỗi lượt chạy tự động tạo một workspace mới cho từng dự án mục tiêu đầy đủ đã chọn.
          </Text>
        </View>

        {selectedProjects.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => onChange({ projects: [], primaryProjectId: undefined })}
            style={{
              paddingHorizontal: 9,
              paddingVertical: 5,
              borderRadius: 6,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Bỏ chọn</Text>
          </Pressable>
        ) : null}
      </View>

      {selectedProjects.length > 0 && !hasFullTarget ? (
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
            Cần ít nhất một dự án đã chọn được đặt là "Mục tiêu đầy đủ" để chạy tranh luận và thực thi.
          </Text>
        </View>
      ) : null}

      {projectRefs.length > 3 ? (
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="Tìm theo tên hoặc đường dẫn dự án…"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            fontSize: smSize,
          }}
        />
      ) : null}

      <View style={{ gap: 6 }}>
        {projectRefs.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Chưa có dự án nào trên máy chủ Paseo này.
          </Text>
        ) : (
          projectRefs.map((ref) => (
            <ProjectCard
              key={ref.key}
              projectRef={ref}
              search={search}
              selectedTarget={selectedById.get(ref.id)}
              isPrimary={primaryProjectId === ref.id}
              hasSavedDocs={Boolean(savedDocsProjectIds?.has(ref.id))}
              onResolve={handleResolve}
              onToggle={toggleProject}
              onSetRole={setProjectRole}
              onSetPrimary={setPrimary}
              theme={theme}
            />
          ))
        )}
      </View>
    </View>
  );
}
