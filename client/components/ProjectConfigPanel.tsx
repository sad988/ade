import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ADE_ROLE_NAMES,
  type AdeRoleName,
  type AgentPermissionMode,
  getProjectConfigRpc,
  listProvidersRpc,
  type ProjectMemoryStatus,
  projectMemoryEnsureRpc,
  projectMemoryStatusRpc,
  type RoleSuggestion,
  type SpecMode,
  saveProjectPrefsRpc,
} from "../../shared/contracts";
import {
  emptyProjectConfigForm,
  pickerValueToRoleSelection,
  projectConfigFormFromPrefs,
  projectConfigFormIssues,
  projectConfigFormToSaveInput,
  roleSelectionPickerValue,
  type ProjectConfigFormState,
} from "../lib/project-config-form";
import {
  PLAN_FLOW_LABEL,
  PLAN_FLOW_OPTIONS,
  planFlowHint,
  SPEED_MODE_LABEL,
  SPEED_MODE_OPTIONS,
  speedModeHint,
} from "../lib/ade-helpers";
import { projectBankSlugForPath } from "../../shared/project-config";
import {
  graphifyStatusMeta,
  hindsightBankCheckMeta,
  summarizeMemoryStatus,
} from "../lib/kanban-helpers";
import { GATE_POLICY_OPTIONS } from "../lib/queue-helpers";
import { StatusBadge } from "./StatusBadge";

type Theme = PluginHostProps["theme"];

const ROLE_LABELS: Record<AdeRoleName, string> = {
  proposer: "Người đề xuất",
  critic: "Người phản biện",
  synthesizer: "Người tổng hợp",
  executor: "Người thực thi",
  reviewer: "Người đánh giá",
};

const PERMISSION_MODES: { value: AgentPermissionMode; label: string }[] = [
  { value: "autonomous", label: "Tự chủ" },
  { value: "guarded", label: "Có kiểm soát" },
  { value: "provider_default", label: "Mặc định nhà cung cấp" },
];

const SPEC_MODES: { value: SpecMode; label: string }[] = [
  { value: "embedded", label: "Có đặc tả" },
  { value: "off", label: "Không đặc tả" },
];

const SCALING_MODES: { value: "auto" | "fixed"; label: string }[] = [
  { value: "auto", label: "Tự động" },
  { value: "fixed", label: "Cố định" },
];

const DELIVERY_MODES: { value: "commit" | "branch"; label: string; hint: string }[] = [
  { value: "commit", label: "Commit cục bộ", hint: "Khi xong, ADE commit trong worktree ade/* (không push)." },
  { value: "branch", label: "Để nhánh", hint: "Kết quả để nguyên chưa commit trong worktree để bạn tự xem/sửa." },
];

const MEMORY_SCOPES: { value: "all_roles" | "debate_only" | "execution_only"; label: string }[] = [
  { value: "all_roles", label: "Mọi vai trò" },
  { value: "debate_only", label: "Chỉ tranh luận" },
  { value: "execution_only", label: "Chỉ thực thi" },
];

function bankModeOptions(slug: string): { value: "" | "per_project" | "shared"; label: string; hint: string }[] {
  return [
    {
      value: "",
      label: "Theo cài đặt chung",
      hint: "Kế thừa chế độ ngân hàng từ cài đặt chung (mặc định: theo dự án).",
    },
    {
      value: "per_project",
      label: slug ? `Theo dự án (${slug})` : "Theo dự án",
      hint: "Ngân hàng Hindsight theo dự án — suy từ thư mục gốc, cùng bank với phiên tương tác.",
    },
    {
      value: "shared",
      label: "Chung (gắn thẻ project)",
      hint: "Mọi dự án dùng chung URL Hindsight ở trên, tách biệt bằng thẻ project:<id>.",
    },
  ];
}

// ---------------------------------------------------------------------------
// Small building blocks (same visual language as QueueView / NewRunForm)
// ---------------------------------------------------------------------------

function Panel({ title, hint, theme, children }: { title: string; hint?: string; theme: Theme; children: React.ReactNode }) {
  const smSize = theme.fontSize?.sm ?? 12;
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
      <View style={{ gap: 2 }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smSize,
            fontWeight: "700",
            textTransform: "uppercase",
          }}
        >
          {title}
        </Text>
        {hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

function Field({
  label,
  hint,
  theme,
  children,
}: {
  label: string;
  hint?: string;
  theme: Theme;
  children: React.ReactNode;
}) {
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{label}</Text>
      {children}
      {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
    </View>
  );
}

function inputStyle(theme: Theme, multiline = false) {
  return {
    backgroundColor: theme.colors.surface0,
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: theme.fontSize?.sm ?? 12,
    ...(multiline ? { minHeight: 72, textAlignVertical: "top" as const } : {}),
  };
}

function TextArea({
  value,
  onChangeText,
  placeholder,
  theme,
}: {
  value: string;
  onChangeText: (v: string) => void;
  placeholder?: string;
  theme: Theme;
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChangeText}
      multiline
      numberOfLines={4}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      style={inputStyle(theme, true)}
    />
  );
}

function NumField({
  label,
  value,
  onChange,
  min,
  max,
  hint,
  theme,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  min: number;
  max: number;
  hint?: string;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ gap: 4, minWidth: 150, flexGrow: 1 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        keyboardType="number-pad"
        placeholder={`Để trống = kế thừa (${min}–${max})`}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={inputStyle(theme)}
      />
      {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
    </View>
  );
}

function Toggle({
  label,
  value,
  onChange,
  hint,
  theme,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
  hint?: string;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: value }}
      onPress={() => onChange(!value)}
      style={{ gap: 2 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon
          name={value ? "CheckCircle2" : "Circle"}
          size={14}
          color={value ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>{label}</Text>
      </View>
      {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
    </Pressable>
  );
}

function ChipRow<T extends string>({
  options,
  value,
  onChange,
  theme,
}: {
  options: { value: T; label: string; hint?: string }[];
  value: T | undefined;
  onChange: (v: T) => void;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const activeHint = options.find((o) => o.value === value)?.hint;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <Pressable
              key={o.value}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => onChange(o.value)}
              style={{
                paddingHorizontal: 10,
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
      {activeHint ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{activeHint}</Text>
      ) : null}
    </View>
  );
}

function DropdownPicker({
  label,
  value,
  options,
  onChange,
  theme,
}: {
  label: string;
  value: string;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
  theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const resolved =
    value === "auto" || options.some((o) => o.id === value)
      ? options
      : [...options, { id: value, label: value }];
  const current = resolved.find((o) => o.id === value);
  return (
    <View style={{ gap: 4, minWidth: 210, flexGrow: 1 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen((v) => !v)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: open ? theme.colors.accent : theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{label}</Text>
        <Text
          numberOfLines={1}
          style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600", flexShrink: 1 }}
        >
          {current?.label ?? value}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={13} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View
          style={{
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            padding: 4,
            gap: 2,
            maxHeight: 220,
          }}
        >
          <ScrollView style={{ flexGrow: 0 }}>
            {resolved.map((opt) => {
              const selected = opt.id === value;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  onPress={() => {
                    onChange(opt.id);
                    setOpen(false);
                  }}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: selected ? theme.colors.accent : theme.colors.foreground,
                      fontSize: smSize,
                      fontWeight: selected ? "600" : "400",
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Per-project editor
// ---------------------------------------------------------------------------

function ProjectConfigEditor({
  projectRef,
  theme,
  host,
}: {
  projectRef: ProjectRef;
  theme: Theme;
  host: PluginHostProps["host"];
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const snap = useProject(projectRef, (p) => ({
    projectId: p.ref.id,
    projectName: p.displayName,
    rootPath: p.rootPath,
    isGit: p.kind === "git",
  }));

  const getConfig = useRpc(getProjectConfigRpc);
  const savePrefs = useRpc(saveProjectPrefsRpc);
  const listProviders = useRpc(listProvidersRpc);
  const getMemoryStatus = useRpc(projectMemoryStatusRpc);
  const ensureMemory = useRpc(projectMemoryEnsureRpc);

  const projectId = snap?.projectId ?? projectRef.id;
  const projectName = snap?.projectName ?? "";
  const rootPath = snap?.rootPath ?? "";

  const configQuery = useQuery({
    queryKey: ["ade", "project-config", host.id, projectId, rootPath],
    queryFn: async () => {
      const byId = await getConfig({ projectId });
      if (byId.config) return byId.config;
      if (rootPath) {
        const byPath = await getConfig({ rootPath });
        if (byPath.config) return byPath.config;
      }
      return null;
    },
    enabled: Boolean(projectId),
  });

  const providersQuery = useQuery({
    queryKey: ["ade", "providers", host.id],
    queryFn: () => listProviders({}),
  });

  const memoryStatusQuery = useQuery({
    queryKey: ["ade", "project-memory-status", host.id, projectId],
    queryFn: () => getMemoryStatus({ projectId, rootPath: rootPath || undefined }),
    enabled: Boolean(projectId),
  });

  const [form, setForm] = useState<ProjectConfigFormState>(() => emptyProjectConfigForm());
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    // Never initialize an empty form on error: saving it would overwrite the
    // stored prefs. The editor shows an error state and keeps Save disabled.
    if (configQuery.isLoading || configQuery.isError || !snap) return;
    if (loadedFor === projectId) return;
    setForm(projectConfigFormFromPrefs(configQuery.data ?? null));
    setLoadedFor(projectId);
  }, [configQuery.isLoading, configQuery.isError, configQuery.data, snap, projectId, loadedFor]);

  const providers = providersQuery.data?.providers ?? [];
  const suggestions = providersQuery.data?.suggestions ?? [];
  const suggestionByRole = useMemo(
    () => new Map(suggestions.map((s) => [s.role, s])),
    [suggestions],
  );
  const providerOptions = useMemo(
    () => [
      { id: "auto", label: "Tự động (theo gợi ý daemon)" },
      ...providers.map((p) => ({ id: p.id, label: p.label })),
    ],
    [providers],
  );

  const set = <K extends keyof ProjectConfigFormState>(key: K, value: ProjectConfigFormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const setModel = (role: AdeRoleName, id: string) =>
    setForm((f) => ({
      ...f,
      models: { ...f.models, [role]: pickerValueToRoleSelection(id, providers) },
    }));

  const applySuggestion = (s: RoleSuggestion) =>
    setForm((f) => ({
      ...f,
      models: {
        ...f.models,
        [s.role]: { providerId: s.providerId, provider: s.provider, model: s.model },
      },
    }));

  const memoryStatus: ProjectMemoryStatus | null = memoryStatusQuery.data?.status ?? null;
  const memoryEcho = memoryStatusQuery.data?.memory ?? null;
  const graphify = memoryStatus?.graphify;
  const graphifyMeta = graphifyStatusMeta(graphify?.status);
  const hindsightMeta = hindsightBankCheckMeta(memoryStatus?.hindsight?.bankCheck);
  const memorySummary = summarizeMemoryStatus(memoryStatus);

  const saveMutation = useMutation({
    mutationFn: () =>
      savePrefs(
        projectConfigFormToSaveInput(form, {
          projectId,
          projectName: projectName || projectId,
          rootPath,
        }),
      ),
    onSuccess: ({ pref }) => {
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-prefs", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-config", host.id] });
      void queryClient.invalidateQueries({
        queryKey: ["ade", "project-memory-status", host.id],
      });
      toast.show(`Đã lưu cấu hình cho "${pref.projectName}"`, { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const ensureMutation = useMutation({
    mutationFn: () =>
      ensureMemory({
        projectId,
        ...(rootPath ? { rootPath } : {}),
      }),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({
        queryKey: ["ade", "project-memory-status", host.id, projectId],
      });
      const g = graphifyStatusMeta(res.graphify.status);
      const hLabel =
        res.hindsight == null
          ? "tắt"
          : ({
              ready: "sẵn sàng",
              registered: "đã đăng ký",
              skipped: "bỏ qua",
              unavailable: "không khả dụng",
            } as const)[res.hindsight.status];
      toast.show(`Bộ nhớ: Hindsight ${hLabel} · Graphify ${g.label.toLowerCase()}`, {
        variant: res.graphify.status === "ready" ? "success" : "info",
      });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  if (!snap) return null;

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const dedicatedBank = form.hindsightBankUrl.trim().length > 0;
  const formIssues = projectConfigFormIssues(form);
  const configLoadFailed = configQuery.isError;
  const canSave = !saveMutation.isPending && !configLoadFailed && formIssues.length === 0;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, gap: 14 }}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize + 4, fontWeight: "700" }}>
          Cấu hình dự án
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {projectName} · {rootPath}
          {configQuery.data ? " · đã có cấu hình đã lưu" : " · chưa có cấu hình (đang dùng mặc định)"}
        </Text>
      </View>

      {configQuery.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Đang tải cấu hình…</Text>
      ) : null}
      {configLoadFailed ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            borderRadius: 8,
            padding: 10,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
            Không tải được cấu hình đã lưu — chỉnh sửa và lưu đang bị khóa để tránh ghi đè dữ liệu.
            Thử chuyển sang dự án khác rồi quay lại.
          </Text>
        </View>
      ) : null}
      {formIssues.length > 0 ? (
        <View
          style={{
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            borderRadius: 8,
            padding: 10,
            backgroundColor: theme.colors.surface1,
            gap: 2,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "700" }}>
            Sửa các ô số không hợp lệ trước khi lưu:
          </Text>
          {formIssues.map((issue) => (
            <Text key={issue} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              • {issue} — chỉ nhận số nguyên
            </Text>
          ))}
        </View>
      ) : null}

      {/* Group 1 — knowledge base & shared document paths */}
      <Panel
        title="1. Cơ sở tri thức & tài liệu chung"
        hint="Đường dẫn và URL tài liệu được quét cho mọi lượt chạy của dự án này (hợp nhất, khử trùng lặp với đường dẫn toàn cục)."
        theme={theme}
      >
        <Field label="Đường dẫn tài liệu (mỗi dòng một đường dẫn)" theme={theme}>
          <TextArea value={form.knowledgeText} onChangeText={(v) => set("knowledgeText", v)} theme={theme} />
        </Field>
        <Field label="URL tham khảo (mỗi dòng một URL http/https)" theme={theme}>
          <TextArea value={form.urlsText} onChangeText={(v) => set("urlsText", v)} theme={theme} />
        </Field>
      </Panel>

      {/* Group 2 — debate loop */}
      <Panel title="2. Vòng tranh luận" hint="Độ sâu tranh luận Proposer/Critic, chế độ đặc tả và luồng phản biện." theme={theme}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <NumField
            label="Số vòng tranh luận tối đa"
            value={form.maxDebateRounds}
            onChange={(v) => set("maxDebateRounds", v)}
            min={1}
            max={6}
            hint="1–6; để trống = mặc định chung."
            theme={theme}
          />
          <Field label="Chế độ đặc tả" theme={theme}>
            <ChipRow
              options={SPEC_MODES}
              value={form.specMode || undefined}
              onChange={(v) => set("specMode", v)}
              theme={theme}
            />
          </Field>
          <Field label={PLAN_FLOW_LABEL} hint={planFlowHint(form.planFlow, form.specMode)} theme={theme}>
            <ChipRow
              options={[{ value: "" as const, label: "Theo cài đặt chung" }, ...PLAN_FLOW_OPTIONS]}
              value={form.planFlow}
              onChange={(v) => set("planFlow", v)}
              theme={theme}
            />
          </Field>
        </View>
      </Panel>

      {/* Group 3 — execution & semi-auto gates */}
      <Panel
        title="3. Thực thi & cổng duyệt bán tự động"
        hint="Chế độ chạy, chính sách cổng, độ sâu duyệt, song song hóa, worktree, quyền agent và cách giao kết quả."
        theme={theme}
      >
        <Field label={SPEED_MODE_LABEL} hint={speedModeHint(form.speedMode, form.planFlow)} theme={theme}>
          <ChipRow
            options={[{ value: "" as const, label: "Theo cài đặt chung" }, ...SPEED_MODE_OPTIONS]}
            value={form.speedMode}
            onChange={(v) => set("speedMode", v)}
            theme={theme}
          />
        </Field>
        <Field label="Chính sách cổng duyệt" theme={theme}>
          <ChipRow
            options={GATE_POLICY_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.hint }))}
            value={form.gatePolicy || undefined}
            onChange={(v) => set("gatePolicy", v)}
            theme={theme}
          />
        </Field>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <NumField
            label="Vòng duyệt tối đa mỗi tác vụ"
            value={form.maxReviewCycles}
            onChange={(v) => set("maxReviewCycles", v)}
            min={0}
            max={4}
            theme={theme}
          />
          <Field label="Chế độ song song" theme={theme}>
            <ChipRow
              options={SCALING_MODES}
              value={form.scalingMode || undefined}
              onChange={(v) => set("scalingMode", v)}
              theme={theme}
            />
          </Field>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <NumField
            label="Tác vụ đồng thời (cố định)"
            value={form.maxConcurrentTasks}
            onChange={(v) => set("maxConcurrentTasks", v)}
            min={1}
            max={8}
            theme={theme}
          />
          <NumField
            label="Song song tự động tối đa"
            value={form.maxAutoConcurrency}
            onChange={(v) => set("maxAutoConcurrency", v)}
            min={1}
            max={16}
            theme={theme}
          />
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
          <Toggle
            label="Tự tạo worktree cho mỗi tác vụ"
            value={form.autoCreateWorktree}
            onChange={(v) => set("autoCreateWorktree", v)}
            theme={theme}
          />
          <Toggle
            label="Tự duyệt quyền trong phạm vi"
            value={form.autoApprovePermissions}
            onChange={(v) => set("autoApprovePermissions", v)}
            hint="Chỉ duyệt lệnh không phá hủy nằm trong phạm vi dự án."
            theme={theme}
          />
          <Toggle
            label="Chặn lệnh phá hủy"
            value={form.autoGuardPermissions}
            onChange={(v) => set("autoGuardPermissions", v)}
            hint="Luôn từ chối rm -rf, git push --force, reset --hard…"
            theme={theme}
          />
        </View>
        <Field label="Chế độ quyền agent" theme={theme}>
          <ChipRow
            options={PERMISSION_MODES}
            value={form.agentPermissionMode || undefined}
            onChange={(v) => set("agentPermissionMode", v)}
            theme={theme}
          />
        </Field>
        <Field label="Cách giao kết quả" theme={theme}>
          <ChipRow
            options={DELIVERY_MODES}
            value={form.deliveryMode || undefined}
            onChange={(v) => set("deliveryMode", v)}
            theme={theme}
          />
        </Field>
      </Panel>

      {/* Group 4 — per-run documentation scan limits */}
      <Panel
        title="4. Giới hạn quét tài liệu (theo lượt chạy)"
        hint="Trần số file và số ký tự đọc từ tài liệu mỗi lượt chạy; để trống = kế thừa cài đặt chung."
        theme={theme}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <NumField label="Số file tối đa" value={form.docMaxFiles} onChange={(v) => set("docMaxFiles", v)} min={5} max={100} theme={theme} />
          <NumField label="Ký tự tối đa / file" value={form.docMaxCharsPerFile} onChange={(v) => set("docMaxCharsPerFile", v)} min={1000} max={40000} theme={theme} />
          <NumField label="Tổng ký tự tối đa" value={form.docTotalMaxChars} onChange={(v) => set("docTotalMaxChars", v)} min={5000} max={150000} theme={theme} />
        </View>
      </Panel>

      {/* Group 5 — memory (Hindsight + Graphify) */}
      <Panel
        title="5. Bộ nhớ: Hindsight + Graphify"
        hint="Mặc định mỗi dự án dùng ngân hàng Hindsight riêng suy từ thư mục gốc (giống phiên tương tác); chọn 'Chung' để quay lại bank dùng chung với thẻ project:<id>. Graphify chỉ báo trạng thái, không tự đăng ký."
        theme={theme}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
          <Toggle label="Bộ nhớ bật" value={form.memoryEnabled} onChange={(v) => set("memoryEnabled", v)} theme={theme} />
          <Toggle label="Hindsight" value={form.hindsightEnabled} onChange={(v) => set("hindsightEnabled", v)} theme={theme} />
          <Toggle label="Graphify" value={form.graphifyEnabled} onChange={(v) => set("graphifyEnabled", v)} theme={theme} />
        </View>

        <Field
          label="URL Hindsight (gốc)"
          hint={memoryEcho ? `Ngân hàng hiệu lực: ${memoryEcho.bankUrl}${memoryEcho.sharedBank ? " (chung)" : " (riêng)"}` : "URL gốc để suy ra ngân hàng riêng của dự án; ở chế độ Chung, mọi dự án dùng trực tiếp URL này và tách bằng thẻ project:" + projectId}
          theme={theme}
        >
          <TextInput
            value={form.hindsightUrl}
            onChangeText={(v) => set("hindsightUrl", v)}
            placeholder="http://localhost:8888/mcp/memory/"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={inputStyle(theme)}
          />
        </Field>

        <View
          style={{
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            padding: 10,
            gap: 8,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Toggle
            label="Cho phép khởi tạo ngân hàng trống (update_bank)"
            value={form.hindsightAllowBankInit}
            onChange={(v) => set("hindsightAllowBankInit", v)}
            hint="Tắt mặc định. Chỉ khi BẬT và get_bank xác nhận ngân hàng hợp lệ nhưng trống, ADE mới gọi update_bank không phá hủy."
            theme={theme}
          />
          <Field
            label="URL ngân hàng Hindsight riêng (tùy chọn)"
            hint="Chỉ dùng khi bạn chủ động nhập — thắng cả ngân hàng theo dự án lẫn ngân hàng chung. Để trống = theo chế độ ngân hàng đã chọn."
            theme={theme}
          >
            <TextInput
              value={form.hindsightBankUrl}
              onChangeText={(v) => set("hindsightBankUrl", v)}
              placeholder="Để trống = theo chế độ ngân hàng"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme)}
            />
          </Field>
          {dedicatedBank ? (
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                borderRadius: 8,
                padding: 8,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "600" }}>
                Cảnh báo: URL ngân hàng riêng tách dự án này khỏi ngân hàng theo dự án/chung — các bộ nhớ hiện có sẽ không được dùng.
              </Text>
            </View>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <Field label="URL Graphify (tùy chọn)" theme={theme}>
            <TextInput
              value={form.graphifyUrl}
              onChangeText={(v) => set("graphifyUrl", v)}
              placeholder="http://localhost:8889/mcp hoặc để trống"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle(theme)}
            />
          </Field>
          <Field label="Chế độ ngân hàng Hindsight" theme={theme}>
            <ChipRow
              options={bankModeOptions(projectBankSlugForPath(rootPath))}
              value={form.hindsightBankMode}
              onChange={(v) => set("hindsightBankMode", v)}
              theme={theme}
            />
          </Field>
          <Field label="Phạm vi bộ nhớ" theme={theme}>
            <ChipRow
              options={MEMORY_SCOPES}
              value={form.memoryScope || undefined}
              onChange={(v) => set("memoryScope", v)}
              theme={theme}
            />
          </Field>
        </View>

        {/* Live memory status + check */}
        <View
          style={{
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            padding: 10,
            gap: 8,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "700" }}>
              Trạng thái bộ nhớ
            </Text>
            {graphify ? (
              <StatusBadge label={`Graphify: ${graphifyMeta.label}`} tone={graphifyMeta.tone} theme={theme} />
            ) : (
              <StatusBadge label="Graphify: chưa kiểm tra" theme={theme} />
            )}
            {hindsightMeta ? (
              <StatusBadge label={`Hindsight: ${hindsightMeta.label}`} tone={hindsightMeta.tone} theme={theme} />
            ) : null}
            <Pressable
              accessibilityRole="button"
              disabled={ensureMutation.isPending}
              onPress={() => ensureMutation.mutate()}
              style={{
                marginLeft: "auto",
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.accent,
                opacity: ensureMutation.isPending ? 0.6 : 1,
              }}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
              <Text style={{ color: theme.colors.accentForeground, fontSize: smSize, fontWeight: "700" }}>
                {ensureMutation.isPending ? "Đang kiểm tra…" : "Kiểm tra bộ nhớ"}
              </Text>
            </Pressable>
          </View>
          {memorySummary ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{memorySummary}</Text>
          ) : null}
          {graphify?.hint ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Graphify: {graphify.hint}
              {graphify.graphPath ? ` (${graphify.graphPath})` : ""}
            </Text>
          ) : null}
          {memoryStatus?.hindsight?.note ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Hindsight: {memoryStatus.hindsight.note}
            </Text>
          ) : null}
          {memoryStatus?.updatedAt ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Kiểm tra lần cuối: {new Date(memoryStatus.updatedAt).toLocaleString()}
            </Text>
          ) : null}
        </View>
      </Panel>

      {/* Group 6 — per-role models */}
      <Panel
        title="6. Mô hình theo vai trò"
        hint="Chọn provider/model cụ thể từ daemon, hoặc Tự động để ADE dùng gợi ý. Giá trị lưu dưới dạng { providerId, provider, model }."
        theme={theme}
      >
        {suggestions.length > 0 ? (
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
                  Gợi ý mô hình từ daemon
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  for (const s of suggestions) applySuggestion(s);
                  toast.show("Đã áp dụng gợi ý cho mọi vai trò", { variant: "success" });
                }}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: 11, fontWeight: "700" }}>
                  Áp dụng tất cả
                </Text>
              </Pressable>
            </View>
            {suggestions.map((s) => (
              <Pressable
                key={s.role}
                accessibilityRole="button"
                onPress={() => applySuggestion(s)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <View style={{ flexShrink: 1, gap: 1 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    <Text style={{ fontWeight: "700" }}>{ROLE_LABELS[s.role]}:</Text> {s.label}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{s.reason}</Text>
                </View>
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>Dùng</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {ADE_ROLE_NAMES.map((role) => {
            const value = roleSelectionPickerValue(form.models[role]);
            const suggestion = suggestionByRole.get(role);
            const suggestionApplied =
              suggestion !== undefined && value === suggestion.providerId;
            return (
              <View key={role} style={{ flexDirection: "row", alignItems: "flex-end", gap: 6, flexWrap: "wrap" }}>
                <DropdownPicker
                  label={ROLE_LABELS[role]}
                  value={value}
                  options={providerOptions}
                  onChange={(id) => setModel(role, id)}
                  theme={theme}
                />
                {suggestion ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Dùng gợi ý cho ${ROLE_LABELS[role]}`}
                    onPress={() => applySuggestion(suggestion)}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 7,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: suggestionApplied ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <Text
                      style={{
                        color: suggestionApplied ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      {suggestionApplied ? "Gợi ý ✓" : "Gợi ý"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
        {providersQuery.isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Đang tải danh sách mô hình…</Text>
        ) : providers.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Không có provider/model nào sẵn sàng trên daemon; các vai trò sẽ dùng Tự động.
          </Text>
        ) : null}
      </Panel>

      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          disabled={!canSave}
          onPress={() => saveMutation.mutate()}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 16,
            paddingVertical: 9,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            opacity: canSave ? 1 : 0.5,
          }}
        >
          <Icon name="Save" size={14} color={theme.colors.accentForeground} />
          <Text style={{ color: theme.colors.accentForeground, fontSize: smSize, fontWeight: "700" }}>
            {saveMutation.isPending ? "Đang lưu…" : "Lưu cấu hình dự án"}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// Panel: live project list + per-project editor
// ---------------------------------------------------------------------------

export function ProjectConfigPanel({
  theme,
  host,
  compact = false,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  /** Compact (≤400 px) layout: project chips on top, editor below — no side column. */
  compact?: boolean;
}) {
  const projectRefs = useProjects({ hosts: [host.id] });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

  useEffect(() => {
    if (!selectedId && projectRefs.length > 0) {
      setSelectedId(projectRefs[0]!.id);
    }
  }, [selectedId, projectRefs]);

  const selectedRef = projectRefs.find((r) => r.id === selectedId) ?? projectRefs[0] ?? null;

  if (compact) {
    return (
      <View style={{ flex: 1 }}>
        <View
          style={{
            borderBottomWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingVertical: 8,
          }}
        >
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 10, gap: 6 }}>
            {projectRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, paddingHorizontal: 4 }}>
                Chưa có dự án nào trên máy chủ này.
              </Text>
            ) : (
              projectRefs.map((ref) => (
                <CompactProjectChip
                  key={ref.key}
                  projectRef={ref}
                  selected={selectedRef?.id === ref.id}
                  onPress={() => setSelectedId(ref.id)}
                  theme={theme}
                />
              ))
            )}
          </ScrollView>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          {selectedRef ? (
            <ProjectConfigEditor key={selectedRef.id} projectRef={selectedRef} theme={theme} host={host} />
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      {/* Project list */}
      <View
        style={{
          width: 240,
          borderRightWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <View style={{ padding: 12, borderBottomWidth: 1, borderColor: theme.colors.border }}>
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
            Dự án
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {projectRefs.length} dự án trên daemon
          </Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 8, gap: 6 }}>
          {projectRefs.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, padding: 8 }}>
              Chưa có dự án nào trên máy chủ này.
            </Text>
          ) : (
            projectRefs.map((ref) => (
              <ProjectListItem
                key={ref.key}
                projectRef={ref}
                selected={selectedRef?.id === ref.id}
                onPress={() => setSelectedId(ref.id)}
                theme={theme}
              />
            ))
          )}
        </ScrollView>
      </View>

      {/* Editor */}
      <View style={{ flex: 1, minWidth: 0 }}>
        {selectedRef ? (
          <ProjectConfigEditor
            key={selectedRef.id}
            projectRef={selectedRef}
            theme={theme}
            host={host}
          />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
              Chọn một dự án để cấu hình.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

function CompactProjectChip({
  projectRef,
  selected,
  onPress,
  theme,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  onPress: () => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ name: p.displayName }));
  if (!snap) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      <Text
        style={{
          color: selected ? theme.colors.accent : theme.colors.foreground,
          fontSize: smSize,
          fontWeight: "700",
        }}
      >
        {snap.name}
      </Text>
    </Pressable>
  );
}

function ProjectListItem({
  projectRef,
  selected,
  onPress,
  theme,
}: {
  projectRef: ProjectRef;
  selected: boolean;
  onPress: () => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({
    name: p.displayName,
    rootPath: p.rootPath,
  }));
  if (!snap) return null;
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        padding: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        gap: 2,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          color: selected ? theme.colors.accent : theme.colors.foreground,
          fontSize: smSize,
          fontWeight: "700",
        }}
      >
        {snap.name}
      </Text>
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {snap.rootPath}
      </Text>
    </Pressable>
  );
}
