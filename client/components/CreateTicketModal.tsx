import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  type ProjectPrefs,
  getProjectConfigRpc,
  getQueueRpc,
  getRunRpc,
  RUN_PRIORITY_DEFAULT,
  submitJobRpc,
  updateRunRpc,
} from "../../shared/contracts";
import { deriveTicketTitle } from "../../shared/kanban";
import { canEditTodoRun, PRIORITY_OPTIONS, summarizeProjectPrefs } from "../lib/kanban-helpers";
import { IntegrationTestsOption } from "./IntegrationTestsOption";
import { MobileCreateJobSheet } from "./mobile-create-job";

type Theme = PluginHostProps["theme"];

function ProjectChip({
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
  const snap = useProject(projectRef, (p) => ({
    id: p.ref.id,
    name: p.displayName,
    rootPath: p.rootPath,
  }));
  if (!snap) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={() => onSelect(snap.id, snap.name)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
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

/** Inherited project-config summary box shown when a project is selected. */
export function InheritedConfigSummary({
  theme,
  host,
  projectRef,
  getProjectConfig,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  projectRef: ProjectRef;
  getProjectConfig: (input: {
    projectId?: string;
    rootPath?: string;
  }) => Promise<{ config: ProjectPrefs | null }>;
}) {
  const snap = useProject(projectRef, (p) => ({ name: p.displayName, rootPath: p.rootPath }));
  const configQuery = useQuery({
    queryKey: ["ade", "project-config", host.id, projectRef.id, snap?.rootPath ?? ""],
    queryFn: async () => {
      const byId = await getProjectConfig({ projectId: projectRef.id });
      if (byId.config) return byId.config;
      const root = snap?.rootPath;
      if (root) {
        const byPath = await getProjectConfig({ rootPath: root });
        if (byPath.config) return byPath.config;
      }
      return null;
    },
  });
  const lines = summarizeProjectPrefs(configQuery.data ?? null);
  if (lines.length === 0) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: 10,
        backgroundColor: theme.colors.surface1,
        gap: 4,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "700" }}>
        Cấu hình kế thừa từ dự án{snap?.name ? ` "${snap.name}"` : ""}
      </Text>
      {lines.map((line) => (
        <Text key={line} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          • {line}
        </Text>
      ))}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        Ticket dùng các giá trị này trừ khi bạn ghi đè trong lượt chạy.
      </Text>
    </View>
  );
}

/**
 * Minimal Create Ticket modal: only Yêu cầu / Ưu tiên / Dự án, submitted through
 * the single ticket path `ade.jobs.submit` (`source: "ui"`). In edit mode
 * (`editRunId`) it patches an unstarted queued ticket via `ade.runs.update` —
 * the server re-checks `isUnstartedQueuedRun`, and the modal mirrors that guard
 * with `canEditTodoRun` so started/resumed tickets cannot be edited.
 */
function DesktopCreateTicketModal({
  theme,
  host,
  editRunId = null,
  defaultProjectId = null,
  onClose,
  onSaved,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  /** When set, the modal edits this run instead of creating a ticket. */
  editRunId?: string | null;
  /** Prefill the project (e.g. from the board's project filter). */
  defaultProjectId?: string | null;
  onClose: () => void;
  onSaved?: (run: AdeRun) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const projectRefs = useProjects({ hosts: [host.id] });

  const submitJob = useRpc(submitJobRpc);
  const updateRun = useRpc(updateRunRpc);
  const getRun = useRpc(getRunRpc);
  const getQueue = useRpc(getQueueRpc);
  const getProjectConfig = useRpc(getProjectConfigRpc);

  const isEdit = Boolean(editRunId);

  const runQuery = useQuery({
    queryKey: ["ade", "run", host.id, editRunId],
    queryFn: () => getRun({ runId: editRunId! }),
    enabled: isEdit,
  });
  const editRun = runQuery.data?.run ?? null;

  const queueQuery = useQuery({
    queryKey: ["ade", "queue", host.id],
    queryFn: () => getQueue({}),
    enabled: isEdit,
  });
  const queue = queueQuery.data?.queue ?? null;

  const [goal, setGoal] = useState("");
  const [priority, setPriority] = useState<number>(RUN_PRIORITY_DEFAULT);
  const [projectId, setProjectId] = useState<string | null>(defaultProjectId);
  const [projectName, setProjectName] = useState("");
  const [integrationTests, setIntegrationTests] = useState(false);
  const [initializedFor, setInitializedFor] = useState<string | null>(null);

  // Prefill the form once the run (edit) or defaults (create) are known.
  useEffect(() => {
    if (isEdit) {
      if (!editRun || initializedFor === editRun.id) return;
      setGoal(editRun.goal);
      setPriority(editRun.intake?.priority ?? RUN_PRIORITY_DEFAULT);
      const projTarget =
        editRun.deferredProjects?.projectTargets.find(
          (p) => p.projectId === editRun.deferredProjects?.primaryProjectId,
        ) ?? editRun.deferredProjects?.projectTargets[0];
      if (projTarget) {
        setProjectId(projTarget.projectId);
        setProjectName(projTarget.projectName);
      }
      setInitializedFor(editRun.id);
      return;
    }
    if (initializedFor === "new") return;
    setGoal("");
    setPriority(RUN_PRIORITY_DEFAULT);
    setInitializedFor("new");
  }, [isEdit, editRun, initializedFor, defaultProjectId]);

  // Default project preselect for create mode.
  useEffect(() => {
    if (isEdit || projectId || projectRefs.length !== 1) return;
    setProjectId(projectRefs[0]!.id);
  }, [isEdit, projectId, projectRefs]);

  const selectedProject = projectRefs.find((r) => r.id === projectId) ?? null;

  // canEditTodoRun needs the live queue (activeRunIds); while it is still
  // loading we treat the ticket as not editable rather than risk a false pass.
  const editable = isEdit
    ? queueQuery.isSuccess && canEditTodoRun(editRun, queue)
    : true;
  const runMissing = isEdit && runQuery.isSuccess && !editRun;

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmed = goal.trim();
      if (!trimmed) throw new Error("Hãy nhập yêu cầu cho ticket.");
      if (isEdit) {
        if (!editRun) throw new Error("Ticket không còn tồn tại.");
        if (!editable) throw new Error("Chỉ sửa được ticket chưa bắt đầu chạy.");
        const { run } = await updateRun({
          runId: editRun.id,
          goal: trimmed,
          title: deriveTicketTitle(trimmed) || editRun.title,
          priority,
        });
        return run;
      }
      if (!projectId) throw new Error("Hãy chọn dự án cho ticket.");
      const { run } = await submitJob({
        goal: trimmed,
        title: deriveTicketTitle(trimmed),
        projectId,
        priority,
        knowledgePaths: [],
        configOverrides: { integrationTests },
        source: "ui",
      });
      return run;
    },
    onSuccess: (run) => {
      toast.show(
        isEdit ? `Đã cập nhật ticket "${run.title}"` : `Đã thêm ticket "${run.title}" vào TODO`,
        { variant: "success" },
      );
      void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["ade", "queue", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["ade", "run", host.id, run.id] });
      onSaved?.(run);
      onClose();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const canSubmit =
    goal.trim().length > 0 &&
    (isEdit ? editable && Boolean(editRun) : Boolean(projectId)) &&
    !saveMutation.isPending &&
    !runMissing;

  const editProjectLabel =
    editRun?.targets[0]?.projectName ??
    editRun?.deferredProjects?.projectTargets[0]?.projectName ??
    projectName ??
    "";

  return (
    <Modal
      title={isEdit ? "Sửa ticket TODO" : "Ticket mới"}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        <View style={{ gap: 14 }}>
          {isEdit && runQuery.isLoading ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Đang tải ticket…</Text>
          ) : null}
          {runMissing ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
              Ticket không còn tồn tại (có thể đã bị xóa).
            </Text>
          ) : null}
          {isEdit && editRun && queueQuery.isSuccess && !editable ? (
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                borderRadius: 8,
                padding: 10,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: smSize }}>
                Ticket này đã bắt đầu chạy hoặc đã được xử lý — chỉ ticket TODO chưa chạy mới sửa được
                yêu cầu/ưu tiên.
              </Text>
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}>
              Yêu cầu *
            </Text>
            <TextInput
              value={goal}
              onChangeText={setGoal}
              multiline
              numberOfLines={5}
              placeholder="Mô tả yêu cầu cần agent phân tích và thực thi…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 12,
                paddingVertical: 9,
                minHeight: 96,
                textAlignVertical: "top",
                fontSize: baseSize,
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}>
              Ưu tiên
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {PRIORITY_OPTIONS.map((o) => {
                const on = o.value === priority;
                return (
                  <Pressable
                    key={o.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    onPress={() => setPriority(o.value)}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                      borderRadius: 8,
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
                      {o.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}>
              Dự án{isEdit ? " (không đổi khi sửa)" : " *"}
            </Text>
            {isEdit ? (
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                {editProjectLabel || "—"}
              </Text>
            ) : projectRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Chưa có dự án nào trên máy chủ này.
              </Text>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {projectRefs.map((ref) => (
                  <ProjectChip
                    key={ref.key}
                    projectRef={ref}
                    selected={projectId === ref.id}
                    theme={theme}
                    onSelect={(id, name) => {
                      setProjectId(id);
                      setProjectName(name);
                    }}
                  />
                ))}
              </View>
            )}
          </View>

          {isEdit ? null : <IntegrationTestsOption value={integrationTests} onChange={setIntegrationTests} theme={theme} />}

          {!isEdit && selectedProject ? (
            <InheritedConfigSummary
              theme={theme}
              host={host}
              projectRef={selectedProject}
              getProjectConfig={getProjectConfig}
            />
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              onPress={onClose}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                Hủy
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!canSubmit}
              onPress={() => saveMutation.mutate()}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
                opacity: canSubmit ? 1 : 0.5,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: smSize, fontWeight: "700" }}>
                {saveMutation.isPending ? "Đang lưu…" : isEdit ? "Lưu thay đổi" : "Thêm vào TODO"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/**
 * Create/edit ticket surface. `compact` renders the mobile sheet
 * (MobileCreateJobSheet); every other caller gets the unchanged desktop modal.
 * All new props are optional so existing callers (Queue, Runs via MOB-4) keep
 * working: `runs` feeds the "Chạy sau việc khác" picker and is fetched with the
 * shared runs query when absent.
 */
export function CreateTicketModal({
  compact = false,
  onImportFile,
  onOpenFullForm,
  runs,
  ...rest
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  editRunId?: string | null;
  defaultProjectId?: string | null;
  onClose: () => void;
  onSaved?: (run: AdeRun) => void;
  /** Compact only: offer "Nhập việc từ file" (shown only when provided). */
  onImportFile?: () => void;
  /** Compact only: offer "Mở form đầy đủ" (shown only when provided). */
  onOpenFullForm?: () => void;
  /** Compact only: run list for the dependsOn picker. */
  runs?: AdeRunSummary[];
  compact?: boolean;
}) {
  if (compact) {
    return (
      <MobileCreateJobSheet
        {...rest}
        onImportFile={onImportFile}
        onOpenFullForm={onOpenFullForm}
        runs={runs}
      />
    );
  }
  return <DesktopCreateTicketModal {...rest} />;
}
