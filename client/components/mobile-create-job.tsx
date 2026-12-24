import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  type CommitType,
  deleteJobTemplateRpc,
  type GatePolicy,
  getProjectConfigRpc,
  getQueueRpc,
  getRunRpc,
  type JobTemplate,
  listJobTemplatesRpc,
  listRunsRpc,
  RUN_PRIORITY_DEFAULT,
  saveJobTemplateRpc,
  submitJobRpc,
  updateRunRpc,
} from "../../shared/contracts";
import { canEditTodoRun } from "../lib/kanban-helpers";
import {
  buildSubmitJobInput,
  buildUpdateRunInput,
  canSubmitJobForm,
  eligibleDependencies,
  moreOptionsSummary,
  PRIORITY_PRESETS,
  prioritySegmentValue,
  resolvePriority,
  type MobileJobFormState,
} from "../lib/mobile-kanban-helpers";
import { COMMIT_TYPE_OPTIONS, GATE_POLICY_OPTIONS } from "../lib/queue-helpers";
import { radius, spacing } from "../lib/ui-tokens";
import { InheritedConfigSummary } from "./CreateTicketModal";
import {
  MobileAccordion,
  MobileButton,
  MobileChip,
  MobileField,
  MobileSheet,
  MobileSegmented,
} from "./mobile";

type Theme = PluginHostProps["theme"];

const smSize = (theme: Theme) => theme.fontSize?.sm ?? 12;
const baseSize = (theme: Theme) => theme.fontSize?.base ?? 14;

const NONE = "__none";

function presetChoiceFor(priority: number | undefined): number | null {
  return PRIORITY_PRESETS.find((p) => p.priority === priority)?.priority ?? null;
}

/** Project chip for the horizontal strip — resolves its display name via useProject. */
function MobileProjectChip({
  projectRef,
  selected,
  onSelect,
  theme,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  onSelect: (id: string) => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ id: p.ref.id, name: p.displayName }));
  if (!snap) return null;
  return (
    <MobileChip
      label={snap.name}
      active={selected}
      theme={theme}
      onPress={() => onSelect(snap.id)}
    />
  );
}

function FieldLabel({ children, theme }: { children: string; theme: Theme }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme), fontWeight: "600" }}>
      {children}
    </Text>
  );
}

/** One selectable row inside the "Chạy sau việc khác" step. */
function DependencyRow({
  run,
  selected,
  onToggle,
  theme,
}: {
  run: AdeRunSummary;
  selected: boolean;
  onToggle: () => void;
  theme: Theme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.md,
        minHeight: 52,
        paddingHorizontal: spacing.sm,
        borderRadius: radius.md,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "600" }}>
          {run.title}
        </Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
          {run.status.replace(/_/g, " ")}
        </Text>
      </View>
      {selected ? <Icon name="Check" size={18} color={theme.colors.accent} /> : null}
    </Pressable>
  );
}

/** A menu-style row used for "Nhập việc từ file" / "Mở form đầy đủ" and sub-steps. */
function SheetMenuRow({
  icon,
  label,
  hint,
  onPress,
  theme,
  danger,
}: {
  icon?: string;
  label: string;
  hint?: string;
  onPress: () => void;
  theme: Theme;
  danger?: boolean;
}) {
  const fg = danger ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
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
      {icon ? <Icon name={icon} size={18} color={fg} /> : null}
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ color: fg, fontSize: baseSize(theme), fontWeight: "600" }}>{label}</Text>
        {hint ? (
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
            {hint}
          </Text>
        ) : null}
      </View>
      <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/**
 * Compact "Việc mới" / "Sửa việc" sheet (prototype screen 5). Create mode sends
 * the same payload as QueueView Quick add through `ade.jobs.submit`; edit mode
 * patches goal/title/priority through `ade.runs.update` behind the same
 * `canEditTodoRun` guards as the desktop modal.
 */
export function MobileCreateJobSheet({
  theme,
  host,
  editRunId = null,
  defaultProjectId = null,
  onClose,
  onSaved,
  onImportFile,
  onOpenFullForm,
  runs,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  editRunId?: string | null;
  defaultProjectId?: string | null;
  onClose: () => void;
  onSaved?: (run: AdeRun) => void;
  /** Optional rows — each renders only when its callback is provided. */
  onImportFile?: () => void;
  onOpenFullForm?: () => void;
  /** Run list for the dependsOn picker; fetched with the shared runs query when absent. */
  runs?: AdeRunSummary[];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const projectRefs = useProjects({ hosts: [host.id] });

  const submitJob = useRpc(submitJobRpc);
  const updateRun = useRpc(updateRunRpc);
  const getRun = useRpc(getRunRpc);
  const getQueue = useRpc(getQueueRpc);
  const getProjectConfig = useRpc(getProjectConfigRpc);
  const listTemplates = useRpc(listJobTemplatesRpc);
  const saveTemplate = useRpc(saveJobTemplateRpc);
  const deleteTemplate = useRpc(deleteJobTemplateRpc);
  const listRuns = useRpc(listRunsRpc);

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
  const [projectId, setProjectId] = useState<string | null>(defaultProjectId);
  const [form, setForm] = useState<MobileJobFormState>({
    goal: "",
    projectId: defaultProjectId,
    priority: RUN_PRIORITY_DEFAULT,
    priorityTouched: false,
    priorityChoice: presetChoiceFor(RUN_PRIORITY_DEFAULT),
    gatePolicy: null,
    templateId: null,
    commitType: null,
    dependsOn: [],
  });
  const [initializedFor, setInitializedFor] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [step, setStep] = useState<"form" | "deps" | "confirmDelete">("form");
  const [templateName, setTemplateName] = useState("");

  // Prefill once the edit run (or create defaults) are known — same rule as the
  // desktop modal: initialize exactly once per run id / "new".
  useEffect(() => {
    if (isEdit) {
      if (!editRun || initializedFor === editRun.id) return;
      const p = editRun.intake?.priority ?? RUN_PRIORITY_DEFAULT;
      setGoal(editRun.goal);
      setForm((f) => ({
        ...f,
        priority: p,
        priorityTouched: false,
        priorityChoice: presetChoiceFor(p),
      }));
      const projTarget =
        editRun.deferredProjects?.projectTargets.find(
          (p) => p.projectId === editRun.deferredProjects?.primaryProjectId,
        ) ?? editRun.deferredProjects?.projectTargets[0];
      if (projTarget) setProjectId(projTarget.projectId);
      setInitializedFor(editRun.id);
      return;
    }
    if (initializedFor === "new") return;
    setGoal("");
    setProjectId(defaultProjectId);
    setForm((f) => ({
      ...f,
      goal: "",
      projectId: defaultProjectId,
      priority: RUN_PRIORITY_DEFAULT,
      priorityTouched: false,
      priorityChoice: presetChoiceFor(RUN_PRIORITY_DEFAULT),
      gatePolicy: null,
      templateId: null,
      commitType: null,
      dependsOn: [],
    }));
    setInitializedFor("new");
  }, [isEdit, editRun, initializedFor, defaultProjectId]);

  // Single project → preselect (same rule as desktop).
  useEffect(() => {
    if (isEdit || projectId || projectRefs.length !== 1) return;
    setProjectId(projectRefs[0]!.id);
  }, [isEdit, projectId, projectRefs]);

  const templatesQuery = useQuery({
    queryKey: ["ade", "templates", host.id, projectId],
    queryFn: () => listTemplates(projectId ? { projectId } : {}),
    enabled: !isEdit,
  });
  const templates = templatesQuery.data?.templates ?? [];

  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
    enabled: !isEdit && runs === undefined,
  });
  const runList = runs ?? runsQuery.data?.runs ?? [];

  const selectedTemplate = templates.find((t) => t.id === form.templateId) ?? null;
  const selectedProject = projectRefs.find((r) => r.id === projectId) ?? null;

  const editable = isEdit
    ? queueQuery.isSuccess && canEditTodoRun(editRun, queue)
    : true;
  const runMissing = isEdit && runQuery.isSuccess && !editRun;

  const applyTemplate = (t: JobTemplate | null) => {
    setForm((f) => {
      const next: MobileJobFormState = { ...f, templateId: t?.id ?? null };
      if (t?.gatePolicy) next.gatePolicy = t.gatePolicy;
      if (t?.priority !== undefined) {
        next.priority = t.priority;
        next.priorityChoice = presetChoiceFor(t.priority);
        next.priorityTouched = false;
      }
      next.commitType = t?.commitType ?? null;
      return next;
    });
  };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "queue", host.id] });
    void queryClient.invalidateQueries({ queryKey: ["ade", "run", host.id] });
  };

  const submitMutation = useMutation({
    mutationFn: async () => {
      const trimmed = goal.trim();
      if (!trimmed) throw new Error("Hãy nhập yêu cầu cho ticket.");
      if (isEdit) {
        if (!editRun) throw new Error("Ticket không còn tồn tại.");
        if (!editable) throw new Error("Chỉ sửa được ticket chưa bắt đầu chạy.");
        const { run } = await updateRun(buildUpdateRunInput(editRun, { ...form, goal: trimmed }));
        return run;
      }
      if (!projectId) throw new Error("Hãy chọn dự án cho ticket.");
      const { run } = await submitJob(buildSubmitJobInput({ ...form, goal: trimmed, projectId }));
      return run;
    },
    onSuccess: (run) => {
      toast.show(
        isEdit ? `Đã cập nhật ticket "${run.title}"` : `Đã thêm ticket "${run.title}" vào TODO`,
        { variant: "success" },
      );
      invalidate();
      onSaved?.(run);
      onClose();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const saveTemplateMutation = useMutation({
    mutationFn: () =>
      saveTemplate({
        name: templateName.trim(),
        description: "",
        projectId: projectId ?? null,
        priority: resolvePriority(form.priority, form.priorityTouched, form.priorityChoice),
        ...(form.gatePolicy ? { gatePolicy: form.gatePolicy } : {}),
        instructions: "",
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: selectedTemplate?.configOverrides ?? {},
      }),
    onSuccess: ({ template }) => {
      setTemplateName("");
      setForm((f) => ({ ...f, templateId: template.id }));
      toast.show(`Đã lưu mẫu "${template.name}"`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteTemplateMutation = useMutation({
    mutationFn: (id: string) => deleteTemplate({ id }),
    onSuccess: () => {
      setForm((f) => ({ ...f, templateId: null }));
      setStep("form");
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const effectivePriority = resolvePriority(
    isEdit ? (editRun?.intake?.priority ?? RUN_PRIORITY_DEFAULT) : form.priority,
    form.priorityTouched,
    form.priorityChoice,
  );
  const priorityCaption =
    prioritySegmentValue(effectivePriority) === null
      ? `P${effectivePriority} (${selectedTemplate ? "theo mẫu" : "hiện tại"})`
      : null;

  const canSubmit =
    !submitMutation.isPending &&
    !runMissing &&
    (isEdit
      ? editable && Boolean(editRun) && goal.trim().length > 0
      : canSubmitJobForm({ goal, projectId }));

  const depCandidates = eligibleDependencies(runList, editRunId);
  const depSelected = (id: string) => form.dependsOn.includes(id);
  const toggleDep = (id: string) =>
    setForm((f) => ({
      ...f,
      dependsOn: f.dependsOn.includes(id)
        ? f.dependsOn.filter((d) => d !== id)
        : [...f.dependsOn, id],
    }));

  const gateValue = form.gatePolicy ?? NONE;
  const commitValue = form.commitType ?? NONE;

  const renderForm = () => (
    <View style={{ gap: spacing.lg }}>
      {isEdit && runQuery.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>Đang tải ticket…</Text>
      ) : null}
      {runMissing ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: smSize(theme) }}>
          Ticket không còn tồn tại (có thể đã bị xóa).
        </Text>
      ) : null}
      {isEdit && editRun && queueQuery.isSuccess && !editable ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            borderRadius: radius.md,
            padding: spacing.md,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize(theme) }}>
            Ticket này đã bắt đầu chạy hoặc đã được xử lý — chỉ ticket TODO chưa chạy mới sửa được
            yêu cầu/ưu tiên.
          </Text>
        </View>
      ) : null}

      <View style={{ gap: spacing.sm }}>
        <FieldLabel theme={theme}>Yêu cầu</FieldLabel>
        <MobileField
          value={goal}
          onChangeText={setGoal}
          placeholder="Bạn muốn ADE làm gì?"
          theme={theme}
          multiline
          minHeight={110}
        />
      </View>

      {isEdit ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
          Dự án: {editProjectLabel(editRun) || "—"} (không đổi khi sửa)
        </Text>
      ) : (
        <View style={{ gap: spacing.sm }}>
          <FieldLabel theme={theme}>Dự án</FieldLabel>
          {projectRefs.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
              Chưa có dự án nào trên máy chủ này.
            </Text>
          ) : (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: spacing.sm, paddingVertical: 2 }}
            >
              {projectRefs.map((ref) => (
                <MobileProjectChip
                  key={ref.key}
                  projectRef={ref}
                  selected={projectId === ref.id}
                  theme={theme}
                  onSelect={setProjectId}
                />
              ))}
            </ScrollView>
          )}
        </View>
      )}

      <View style={{ gap: spacing.sm }}>
        <FieldLabel theme={theme}>Ưu tiên</FieldLabel>
        <MobileSegmented
          theme={theme}
          value={(() => {
            const v = prioritySegmentValue(effectivePriority);
            return (v ?? NONE) as string;
          })()}
          onChange={(v) => {
            const preset = PRIORITY_PRESETS.find((p) => p.key === v);
            if (!preset) return;
            setForm((f) => ({
              ...f,
              priority: preset.priority,
              priorityTouched: true,
              priorityChoice: preset.priority,
            }));
          }}
          options={[
            { value: "low", label: "Thấp" },
            { value: "medium", label: "Thường" },
            { value: "high", label: "Cao" },
          ]}
        />
        {priorityCaption ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
            {priorityCaption}
          </Text>
        ) : null}
      </View>

      {isEdit ? null : (
        <>
          <MobileAccordion
            title="Tùy chọn thêm"
            summary={moreOptionsSummary(form, selectedTemplate?.name)}
            open={moreOpen}
            onToggle={() => setMoreOpen((v) => !v)}
            theme={theme}
          >
            {selectedProject ? (
              <InheritedConfigSummary
                theme={theme}
                host={host}
                projectRef={selectedProject}
                getProjectConfig={getProjectConfig}
              />
            ) : null}

            <View style={{ gap: spacing.sm }}>
              <FieldLabel theme={theme}>Chế độ duyệt</FieldLabel>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
                <MobileChip
                  label="Theo dự án"
                  active={gateValue === NONE}
                  theme={theme}
                  onPress={() => setForm((f) => ({ ...f, gatePolicy: null }))}
                />
                {GATE_POLICY_OPTIONS.map((o) => (
                  <MobileChip
                    key={o.value}
                    label={o.label}
                    active={form.gatePolicy === o.value}
                    theme={theme}
                    onPress={() => setForm((f) => ({ ...f, gatePolicy: o.value }))}
                  />
                ))}
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                {form.gatePolicy
                  ? (GATE_POLICY_OPTIONS.find((o) => o.value === form.gatePolicy)?.hint ?? "")
                  : "Để trống sẽ dùng chính sách đã lưu của dự án (hoặc cài đặt chung)."}
              </Text>
            </View>

            <View style={{ gap: spacing.sm }}>
              <FieldLabel theme={theme}>Mẫu</FieldLabel>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
                <MobileChip
                  label="Không"
                  active={form.templateId === null}
                  theme={theme}
                  onPress={() => applyTemplate(null)}
                />
                {templates.map((t) => (
                  <MobileChip
                    key={t.id}
                    label={t.name}
                    active={form.templateId === t.id}
                    theme={theme}
                    onPress={() => applyTemplate(t)}
                  />
                ))}
              </View>
              {selectedTemplate ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                  {selectedTemplate.description}
                  {selectedTemplate.builtIn ? "" : " — mẫu của bạn"}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", gap: spacing.sm, alignItems: "center" }}>
                <View style={{ flex: 1 }}>
                  <MobileField
                    value={templateName}
                    onChangeText={setTemplateName}
                    placeholder="Lưu lựa chọn hiện tại thành mẫu…"
                    theme={theme}
                  />
                </View>
                <MobileButton
                  label={saveTemplateMutation.isPending ? "Đang lưu…" : "Lưu mẫu"}
                  theme={theme}
                  disabled={!templateName.trim() || saveTemplateMutation.isPending}
                  onPress={() => saveTemplateMutation.mutate()}
                  style={{ flex: 0 }}
                />
              </View>
              {selectedTemplate && !selectedTemplate.builtIn ? (
                <SheetMenuRow
                  icon="Trash2"
                  label={`Xóa mẫu "${selectedTemplate.name}"`}
                  theme={theme}
                  danger
                  onPress={() => setStep("confirmDelete")}
                />
              ) : null}
            </View>

            <View style={{ gap: spacing.sm }}>
              <FieldLabel theme={theme}>Loại commit</FieldLabel>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
                {COMMIT_TYPE_OPTIONS.map((o) => {
                  const v = o.value ?? NONE;
                  return (
                    <MobileChip
                      key={v}
                      label={o.label}
                      active={commitValue === v}
                      theme={theme}
                      onPress={() =>
                        setForm((f) => ({ ...f, commitType: o.value as CommitType | null }))
                      }
                    />
                  );
                })}
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
                {form.commitType
                  ? `ADE commit kết quả tại máy với dạng "${form.commitType}: …". Việc push do bạn quyết định.`
                  : "Tự động: lấy theo mẫu, nếu không thì đoán từ nội dung. Commit tại máy, không bao giờ push."}
              </Text>
            </View>

            <SheetMenuRow
              icon="Link"
              label="Chạy sau việc khác"
              hint={form.dependsOn.length > 0 ? `${form.dependsOn.length} việc đã chọn` : "Không"}
              theme={theme}
              onPress={() => setStep("deps")}
            />
          </MobileAccordion>

          {onImportFile || onOpenFullForm ? (
            <View style={{ marginHorizontal: -spacing.sm }}>
              {onImportFile ? (
                <SheetMenuRow
                  icon="FileUp"
                  label="Nhập việc từ file"
                  theme={theme}
                  onPress={() => {
                    onClose();
                    onImportFile();
                  }}
                />
              ) : null}
              {onOpenFullForm ? (
                <SheetMenuRow
                  icon="ClipboardList"
                  label="Mở form đầy đủ"
                  theme={theme}
                  onPress={() => {
                    onClose();
                    onOpenFullForm();
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </View>
  );

  const renderDeps = () => (
    <View style={{ gap: spacing.sm }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
        Công việc liên kết: lượt này chỉ bắt đầu sau khi mọi lượt chạy trước hoàn tất và bàn giao
        xong, kể cả khi còn suất chạy trống.
      </Text>
      {depCandidates.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
          {runsQuery.isLoading ? "Đang tải danh sách lượt chạy…" : "Không có lượt chạy nào đủ điều kiện."}
        </Text>
      ) : (
        <View style={{ marginHorizontal: -spacing.sm }}>
          {depCandidates.map((r) => (
            <DependencyRow
              key={r.id}
              run={r}
              selected={depSelected(r.id)}
              onToggle={() => toggleDep(r.id)}
              theme={theme}
            />
          ))}
        </View>
      )}
    </View>
  );

  const renderConfirmDelete = () => (
    <View style={{ gap: spacing.md }}>
      <Text style={{ color: theme.colors.foreground, fontSize: baseSize(theme), fontWeight: "700" }}>
        Xóa mẫu "{selectedTemplate?.name}"?
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize(theme) }}>
        Mẫu sẽ không còn được gợi ý khi thêm việc nữa. Các lựa chọn đã áp dụng giữ nguyên.
      </Text>
    </View>
  );

  const title =
    step === "deps"
      ? "Chạy sau việc khác"
      : step === "confirmDelete"
        ? "Xóa mẫu"
        : isEdit
          ? "Sửa việc"
          : "Việc mới";

  return (
    <MobileSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      theme={theme}
      footer={
        step === "deps" ? (
          <MobileButton label="Xong" theme={theme} onPress={() => setStep("form")} />
        ) : step === "confirmDelete" ? (
          <>
            <MobileButton
              label="Giữ lại"
              theme={theme}
              variant="secondary"
              onPress={() => setStep("form")}
            />
            <MobileButton
              label={deleteTemplateMutation.isPending ? "Đang xóa…" : "Xóa mẫu"}
              theme={theme}
              variant="dangerSolid"
              disabled={deleteTemplateMutation.isPending}
              onPress={() => selectedTemplate && deleteTemplateMutation.mutate(selectedTemplate.id)}
            />
          </>
        ) : (
          <MobileButton
            label={
              submitMutation.isPending
                ? "Đang lưu…"
                : isEdit
                  ? "Lưu thay đổi"
                  : "Thêm vào hàng đợi"
            }
            icon={isEdit ? undefined : "ListPlus"}
            theme={theme}
            variant="primary"
            disabled={!canSubmit}
            onPress={() => submitMutation.mutate()}
          />
        )
      }
    >
      {step === "deps" ? renderDeps() : step === "confirmDelete" ? renderConfirmDelete() : renderForm()}
    </MobileSheet>
  );
}

function editProjectLabel(run: AdeRun | null): string {
  return (
    run?.targets[0]?.projectName ??
    run?.deferredProjects?.projectTargets[0]?.projectName ??
    ""
  );
}
