import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  adeEventsSub,
  type AdeRunSummary,
  cancelRunRpc,
  type CommitType,
  deleteJobTemplateRpc,
  type GatePolicy,
  getQueueRpc,
  importJobsRpc,
  type JobFileFormat,
  type JobTemplate,
  listJobTemplatesRpc,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  RUN_PRIORITY_MAX,
  RUN_PRIORITY_MIN,
  saveJobTemplateRpc,
  setQueuePausedRpc,
  setRunPriorityRpc,
  submitJobRpc,
} from "../../shared/contracts";
import { COMMIT_TYPE_OPTIONS, dependencyWaitTitles, GATE_POLICY_OPTIONS, importRequestFromText, parseDependsOnInput, queueSections, relativeTime } from "../lib/queue-helpers";
import { runStatusMeta, StatusBadge } from "./StatusBadge";

type Theme = PluginHostProps["theme"];

export function useQueueState(hostId: string) {
  const queryClient = useQueryClient();
  const getQueue = useRpc(getQueueRpc);
  const query = useQuery({
    queryKey: ["ade", "queue", hostId],
    queryFn: () => getQueue({}),
  });
  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "queue_updated") {
      queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", hostId], { queue: event.queue });
    }
  });
  return query.data?.queue ?? null;
}

/** Compact queue status card for the top of the runs list. */
export function QueueCard({
  queue,
  waitingCount,
  selected,
  theme,
  onPress,
}: {
  queue: QueueState | null;
  waitingCount: number;
  selected: boolean;
  theme: Theme;
  onPress: () => void;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const paused = queue?.paused ?? false;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        padding: 10,
        borderRadius: 8,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : paused ? theme.colors.statusWarning : theme.colors.border,
        gap: 5,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <StatusBadge
          label={!queue ? "Hàng đợi…" : paused ? "Hàng đợi đã dừng" : "Hàng đợi đang chạy"}
          tone={!queue ? "neutral" : paused ? "warning" : "success"}
          theme={theme}
        />
        {queue ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {queue.activeRunIds.length}/{queue.maxActiveRuns} đang chạy
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {waitingCount} đang chờ · {queue?.gateRunIds.length ?? 0} ở cổng duyệt · chạm để thêm công việc
      </Text>
    </Pressable>
  );
}

function SmallButton({
  label,
  icon,
  a11yLabel,
  onPress,
  theme,
  primary,
  disabled,
}: {
  label?: string;
  icon?: string;
  a11yLabel?: string;
  onPress: () => void;
  theme: Theme;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11yLabel ?? label ?? icon}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: label ? 10 : 6,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: primary ? theme.colors.accent : theme.colors.border,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon as never} size={13} color={primary ? theme.colors.accentForeground : theme.colors.foreground} /> : null}
      {label ? (
        <Text
          style={{
            color: primary ? theme.colors.accentForeground : theme.colors.foreground,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
          }}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ChoiceChips<T extends string | null>({
  options,
  value,
  onChange,
  theme,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value ?? "auto"}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => onChange(o.value)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: on ? theme.colors.accent : theme.colors.border,
            }}
          >
            <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Panel({ title, theme, children }: { title?: string; theme: Theme; children: React.ReactNode }) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 14,
        gap: 10,
      }}
    >
      {title ? (
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
            textTransform: "uppercase",
          }}
        >
          {title}
        </Text>
      ) : null}
      {children}
    </View>
  );
}

function ProjectOption({
  projectRef,
  selectedId,
  onSelect,
  theme,
}: {
  projectRef: ProjectRef;
  selectedId: string | null;
  onSelect: (id: string, name: string) => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ id: p.ref.id, name: p.displayName }));
  if (!snap) return null;
  const on = snap.id === selectedId;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(snap.id, snap.name)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: on ? theme.colors.accent : theme.colors.border,
        backgroundColor: on ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>
        {snap.name}
      </Text>
    </Pressable>
  );
}

function PriorityStepper({
  value,
  onChange,
  theme,
}: {
  value: number;
  onChange: (next: number) => void;
  theme: Theme;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <SmallButton icon="Minus" a11yLabel="Giảm độ ưu tiên" theme={theme} disabled={value <= RUN_PRIORITY_MIN} onPress={() => onChange(Math.max(RUN_PRIORITY_MIN, value - 1))} />
      <Text style={{ color: theme.colors.foreground, fontWeight: "700", minWidth: 26, textAlign: "center" }}>P{value}</Text>
      <SmallButton icon="Plus" a11yLabel="Tăng độ ưu tiên" theme={theme} disabled={value >= RUN_PRIORITY_MAX} onPress={() => onChange(Math.min(RUN_PRIORITY_MAX, value + 1))} />
    </View>
  );
}

function JobRow({
  run,
  leading,
  detail,
  theme,
  trailing,
  onOpen,
}: {
  run: AdeRunSummary;
  leading: React.ReactNode;
  detail: string;
  theme: Theme;
  trailing?: React.ReactNode;
  onOpen: () => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        padding: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {leading}
      <Pressable accessibilityRole="button" onPress={onOpen} style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
          {run.title}
        </Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {detail}
        </Text>
      </Pressable>
      {trailing}
    </View>
  );
}

export function QueueView({
  theme,
  host,
  runs,
  queue,
  onOpenRun,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  runs: AdeRunSummary[];
  queue: QueueState | null;
  onOpenRun: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const submitJob = useRpc(submitJobRpc);
  const importJobs = useRpc(importJobsRpc);
  const setPaused = useRpc(setQueuePausedRpc);
  const setPriority = useRpc(setRunPriorityRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const listTemplates = useRpc(listJobTemplatesRpc);
  const saveTemplate = useRpc(saveJobTemplateRpc);
  const deleteTemplate = useRpc(deleteJobTemplateRpc);
  const projectRefs = useProjects({ hosts: [host.id] });

  const [goal, setGoal] = useState("");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState<string>("");
  const [priority, setPriorityValue] = useState(RUN_PRIORITY_DEFAULT);
  const [gatePolicy, setGatePolicy] = useState<GatePolicy>("review_plan");
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState("");
  const [commitType, setCommitType] = useState<CommitType | null>(null);
  const [importText, setImportText] = useState("");
  const [importFormat, setImportFormat] = useState<JobFileFormat | null>(null);
  const [importSequential, setImportSequential] = useState(false);
  const [dependsOnText, setDependsOnText] = useState("");

  const templatesQuery = useQuery({
    queryKey: ["ade", "templates", host.id, projectId],
    queryFn: () => listTemplates(projectId ? { projectId } : {}),
  });
  const templates = templatesQuery.data?.templates ?? [];
  const applyTemplate = (t: JobTemplate | null) => {
    setTemplateId(t?.id ?? null);
    if (t?.gatePolicy) setGatePolicy(t.gatePolicy);
    if (t?.priority !== undefined) setPriorityValue(t.priority);
    setCommitType(t?.commitType ?? null);
  };

  useEffect(() => {
    if (!projectId && projectRefs.length === 1) {
      // Single project: preselect (the option component reports its name on press only).
      setProjectId(projectRefs[0]!.id);
    }
  }, [projectId, projectRefs]);

  const sections = useMemo(() => queueSections(runs, queue), [runs, queue]);
  const titleById = useMemo(() => new Map(runs.map((r) => [r.id, r.title])), [runs]);
  const smSize = theme.fontSize?.sm ?? 12;

  const refreshQueue = () => void queryClient.invalidateQueries({ queryKey: ["ade", "queue", host.id] });

  const submitMutation = useMutation({
    mutationFn: () =>
      submitJob({
        goal: goal.trim(),
        projectId: projectId!,
        priority,
        gatePolicy,
        ...(templateId ? { template: templateId } : {}),
        ...(commitType ? { commitType } : {}),
        ...(parseDependsOnInput(dependsOnText).length > 0 ? { dependsOn: parseDependsOnInput(dependsOnText) } : {}),
        knowledgePaths: [],
        referenceUrls: [],
        source: "ui",
      }),
    onSuccess: ({ run }) => {
      setGoal("");
      setDependsOnText("");
      toast.show(`Đã thêm "${run.title}" vào hàng đợi${projectName ? ` cho ${projectName}` : ""}`, { variant: "success" });
      refreshQueue();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const importMutation = useMutation({
    mutationFn: () => {
      const request = importRequestFromText(importText, importFormat);
      if (!request) throw new Error("Hãy dán danh sách công việc hoặc đường dẫn file trước.");
      return importJobs({ ...request, ...(projectId ? { projectId } : {}), ...(importSequential ? { sequential: true } : {}) });
    },
    onSuccess: ({ runs, deduplicated }) => {
      setImportText("");
      toast.show(
        `Đã nhập ${runs.length - deduplicated} công việc${deduplicated ? `, ${deduplicated} đã có trong hàng đợi` : ""}`,
        { variant: "success" },
      );
      refreshQueue();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const saveTemplateMutation = useMutation({
    mutationFn: () =>
      saveTemplate({
        name: templateName.trim(),
        description: "",
        projectId: projectId ?? null,
        priority,
        gatePolicy,
        instructions: "",
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: templates.find((t) => t.id === templateId)?.configOverrides ?? {},
      }),
    onSuccess: ({ template }) => {
      setTemplateName("");
      setTemplateId(template.id);
      toast.show(`Đã lưu mẫu "${template.name}"`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteTemplateMutation = useMutation({
    mutationFn: (id: string) => deleteTemplate({ id }),
    onSuccess: () => {
      setTemplateId(null);
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const pauseMutation = useMutation({
    mutationFn: (paused: boolean) => setPaused({ paused }),
    onSuccess: ({ queue: q }) => {
      queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", host.id], { queue: q });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const priorityMutation = useMutation({
    mutationFn: (input: { runId: string; priority: number }) => setPriority(input),
    onSuccess: refreshQueue,
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: (runId: string) => cancelRun({ runId }),
    onSuccess: () => toast.show("Đã hủy công việc", { variant: "info" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const policyHint = GATE_POLICY_OPTIONS.find((o) => o.value === gatePolicy)?.hint ?? "";
  const canSubmit = goal.trim().length > 0 && Boolean(projectId) && !submitMutation.isPending;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: (theme.fontSize?.base ?? 14) + 4, fontWeight: "700" }}>
          Hàng đợi công việc
        </Text>
        {queue ? (
          <SmallButton
            label={queue.paused ? "Tiếp tục hàng đợi" : "Tạm dừng hàng đợi"}
            icon={queue.paused ? "Play" : "Pause"}
            theme={theme}
            disabled={pauseMutation.isPending}
            onPress={() => pauseMutation.mutate(!queue.paused)}
          />
        ) : null}
      </View>

      {queue?.paused ? (
        <View style={{ borderWidth: 1, borderColor: theme.colors.statusWarning, borderRadius: 8, padding: 10 }}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize }}>
            Hàng đợi đã tạm dừng{queue.pausedReason ? `: ${queue.pausedReason}` : "."} Các lượt chạy đang chạy vẫn tiếp tục; công việc mới sẽ chờ.
          </Text>
        </View>
      ) : null}
      {queue && !queue.engineReady ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Đang khởi động ADE và tiếp tục các lượt chạy bị gián đoạn…</Text>
      ) : null}

      <Panel theme={theme}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>
          {[
            [`${queue?.activeRunIds.length ?? 0}/${queue?.maxActiveRuns ?? "–"}`, "đang chạy"],
            [String(sections.waiting.length), "đang chờ"],
            [String(sections.gates.length), "chờ bạn"],
            [String(queue?.consecutiveFailures ?? 0), "lỗi liên tiếp"],
          ].map(([value, label]) => (
            <View key={label}>
              <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>{value}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{label}</Text>
            </View>
          ))}
        </View>
      </Panel>

      <Panel title="Thêm nhanh công việc" theme={theme}>
        <TextInput
          value={goal}
          onChangeText={setGoal}
          multiline
          numberOfLines={4}
          placeholder="Mô tả công việc cho ADE…"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            minHeight: 84,
            textAlignVertical: "top",
          }}
        />
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Dự án</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {projectRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Chưa có dự án nào trên máy chủ này.</Text>
            ) : (
              projectRefs.map((ref) => (
                <ProjectOption
                  key={ref.key}
                  projectRef={ref}
                  selectedId={projectId}
                  theme={theme}
                  onSelect={(id, name) => {
                    setProjectId(id);
                    setProjectName(name);
                  }}
                />
              ))
            )}
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Mẫu</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {[null, ...templates].map((t) => {
              const on = (t?.id ?? null) === templateId;
              return (
                <Pressable
                  key={t?.id ?? "none"}
                  accessibilityRole="button"
                  onPress={() => applyTemplate(t)}
                  onLongPress={() => {
                    if (t && !t.builtIn) deleteTemplateMutation.mutate(t.id);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                    {t ? t.name : "Không"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {templateId ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {templates.find((t) => t.id === templateId)?.description ?? ""}
              {templates.find((t) => t.id === templateId)?.builtIn ? "" : " (nhấn giữ để xóa)"}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput
              value={templateName}
              onChangeText={setTemplateName}
              placeholder="Lưu lựa chọn hiện tại thành mẫu…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                flex: 1,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
              }}
            />
            <SmallButton
              label="Lưu mẫu"
              theme={theme}
              disabled={!templateName.trim() || saveTemplateMutation.isPending}
              onPress={() => saveTemplateMutation.mutate()}
            />
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Độ ưu tiên</Text>
          <PriorityStepper value={priority} onChange={setPriorityValue} theme={theme} />
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Loại commit</Text>
          <ChoiceChips
            options={COMMIT_TYPE_OPTIONS}
            value={commitType}
            onChange={setCommitType}
            theme={theme}
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {commitType
              ? `ADE commit kết quả tại máy với dạng "${commitType}: …". Việc push do bạn quyết định.`
              : "Tự động: lấy theo mẫu, nếu không thì đoán từ nội dung (fix cho lỗi, docs, chore, … còn lại là feat). Commit tại máy, không bao giờ push."}
          </Text>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Chạy sau (tùy chọn)</Text>
          <TextInput
            value={dependsOnText}
            onChangeText={setDependsOnText}
            placeholder="ID lượt chạy cần xong trước, cách nhau bởi dấu phẩy"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
            }}
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Công việc liên kết: lượt này chỉ bắt đầu sau khi mọi lượt chạy trước hoàn tất và bàn
            giao xong, kể cả khi còn suất chạy trống. Commit của lượt trước được merge vào worktree
            của lượt này.
          </Text>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Chế độ duyệt</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {GATE_POLICY_OPTIONS.map((o) => {
              const on = o.value === gatePolicy;
              return (
                <Pressable
                  key={o.value}
                  accessibilityRole="button"
                  onPress={() => setGatePolicy(o.value)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
                    {o.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{policyHint}</Text>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <SmallButton
            label={submitMutation.isPending ? "Đang thêm…" : "Thêm vào hàng đợi"}
            icon="ListPlus"
            primary
            theme={theme}
            disabled={!canSubmit}
            onPress={() => submitMutation.mutate()}
          />
        </View>
      </Panel>

      <Panel title="Nhập file công việc" theme={theme}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          Dán danh sách công việc (JSON, CSV hoặc Markdown) hoặc đường dẫn tới file như vậy trên máy chủ này. Dòng nào không
          ghi dự án riêng sẽ thuộc dự án đã chọn ở trên. Mọi dòng được kiểm tra trước; chỉ cần một dòng không hợp lệ thì
          không công việc nào được thêm vào hàng đợi.
        </Text>
        <TextInput
          value={importText}
          onChangeText={setImportText}
          multiline
          numberOfLines={5}
          placeholder={'/home/me/backlog.csv\n— hoặc —\ntitle,type,priority,goal\nLỗi đăng nhập,bug,8,"Đăng nhập bị crash khi mật khẩu trống"'}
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
            fontFamily: "monospace",
          }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Định dạng</Text>
          <ChoiceChips
            options={[
              { value: null, label: "Tự động" },
              { value: "json", label: "JSON" },
              { value: "csv", label: "CSV" },
              { value: "md", label: "Markdown" },
            ]}
            value={importFormat}
            onChange={setImportFormat}
            theme={theme}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: importSequential }}
          onPress={() => setImportSequential((v) => !v)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            alignSelf: "flex-start",
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: importSequential ? theme.colors.accent : theme.colors.border,
          }}
        >
          <Text style={{ color: importSequential ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
            Chạy lần lượt
          </Text>
        </Pressable>
        {importSequential ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Mỗi công việc trong file chờ công việc trước đó hoàn tất — các lượt chạy liên kết thực hiện tuần tự.
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <SmallButton
            label={importMutation.isPending ? "Đang nhập…" : "Nhập"}
            icon="FileUp"
            primary
            theme={theme}
            disabled={!importText.trim() || importMutation.isPending}
            onPress={() => importMutation.mutate()}
          />
        </View>
      </Panel>

      <Panel title="Đang chạy" theme={theme}>
        {sections.working.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Không có lượt chạy nào đang chạy.</Text>
        ) : (
          sections.working.map((run) => {
            const meta = runStatusMeta(run.status);
            return (
              <JobRow
                key={run.id}
                run={run}
                theme={theme}
                onOpen={() => onOpenRun(run.id)}
                leading={<StatusBadge label={meta.label} tone={meta.tone} theme={theme} />}
                detail={`${run.targetNames.join(", ")} · bắt đầu ${relativeTime(run.startedAt ?? run.createdAt)} · ${run.completedTaskCount}/${run.taskCount} tác vụ${run.resumeCount ? ` · đã tiếp tục ${run.resumeCount} lần` : ""}`}
              />
            );
          })
        )}
      </Panel>

      <Panel title="Đang chờ suất chạy" theme={theme}>
        {sections.waiting.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Không có gì đang chờ.</Text>
        ) : (
          sections.waiting.map((run, index) => {
            const p = run.priority ?? RUN_PRIORITY_DEFAULT;
            const depNames = dependencyWaitTitles(run, queue, (id) => titleById.get(id));
            const depText = depNames.length > 0 ? ` · Chờ: ${depNames.join(", ")}` : "";
            return (
              <JobRow
                key={run.id}
                run={run}
                theme={theme}
                onOpen={() => onOpenRun(run.id)}
                leading={<StatusBadge label={`#${index + 1}`} theme={theme} />}
                detail={`${run.targetNames.join(", ")} · từ ${run.intakeSource ?? "ui"} · vào hàng đợi ${relativeTime(run.queuedAt ?? run.createdAt)}${depText}`}
                trailing={
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <PriorityStepper
                      value={p}
                      theme={theme}
                      onChange={(next) => priorityMutation.mutate({ runId: run.id, priority: next })}
                    />
                    <SmallButton icon="X" a11yLabel="Hủy công việc" theme={theme} onPress={() => cancelMutation.mutate(run.id)} />
                  </View>
                }
              />
            );
          })
        )}
      </Panel>

      <Panel title="Chờ bạn" theme={theme}>
        {sections.gates.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Không có mục nào chờ duyệt.</Text>
        ) : (
          sections.gates.map((run) => (
            <JobRow
              key={run.id}
              run={run}
              theme={theme}
              onOpen={() => onOpenRun(run.id)}
              leading={
                <StatusBadge label={run.status === "awaiting_plan_approval" ? "Kế hoạch" : "Kết quả"} tone="warning" theme={theme} />
              }
              detail={`${run.targetNames.join(", ")} · ${run.taskCount} tác vụ${run.gatePolicy ? ` · ${GATE_POLICY_OPTIONS.find((o) => o.value === run.gatePolicy)?.label ?? run.gatePolicy}` : ""}`}
              trailing={<SmallButton label="Xem xét" primary theme={theme} onPress={() => onOpenRun(run.id)} />}
            />
          ))
        )}
      </Panel>

      <Panel title="Cách khác để thêm công việc" theme={theme}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Nhờ bất kỳ agent Paseo nào “giao việc này cho ADE”. Agent dùng công cụ ade_submit_job (dự án = thư mục
          của agent) và có thể theo dõi tiến độ bằng ade_job_status.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Thả file công việc (.json, .csv hoặc .md) vào {"<project>"}/.ade/inbox/ — các trường: title, goal (hoặc
          description), type (feat, fix/bug, chore, docs, …), priority (0–9), gate (manual | review_plan | auto_if_green |
          full_auto), template, project (đường dẫn con), by, urls, id. Markdown: frontmatter = một công việc, hoặc mỗi mục
          “## ” là một công việc. File đã xử lý được chuyển vào .ade/inbox/processed/ kèm .result.json liệt kê lượt chạy
          của từng công việc.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Hoặc nhờ một agent Paseo “nhập file này vào ADE” (công cụ ade_import_jobs).
        </Text>
      </Panel>
    </ScrollView>
  );
}
