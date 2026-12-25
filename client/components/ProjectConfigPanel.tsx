import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ADE_ROLE_NAMES,
  type AdeRoleName,
  getProjectConfigRpc,
  listProvidersRpc,
  type ProjectMemoryStatus,
  projectMemoryEnsureRpc,
  projectMemoryStatusRpc,
  type RoleSuggestion,
  saveProjectPrefsRpc,
} from "../../shared/contracts";
import {
  pickerValueToRoleSelection,
  projectConfigFormFromPrefs,
  projectConfigFormToSaveInput,
  roleSelectionPickerValue,
  type ProjectConfigFormState,
} from "../lib/project-config-form";
import {
  graphifyStatusMeta,
  hindsightBankCheckMeta,
  summarizeMemoryStatus,
} from "../lib/kanban-helpers";
import { AutomaticRules } from "./AutomaticRules";
import { StatusBadge } from "./StatusBadge";

type Theme = PluginHostProps["theme"];

const ROLE_LABELS: Record<AdeRoleName, string> = {
  proposer: "Người đề xuất",
  critic: "Người phản biện",
  executor: "Người thực thi",
  reviewer: "Người đánh giá",
};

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

  const [form, setForm] = useState<ProjectConfigFormState>(() => projectConfigFormFromPrefs(null));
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
  const configLoadFailed = configQuery.isError;
  const canSave = !saveMutation.isPending && !configLoadFailed;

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
      <Panel
        title="1. Tài liệu chung"
        hint="Được đọc cho mọi job của dự án này, cùng với đường dẫn chung của ADE."
        theme={theme}
      >
        <Field label="Đường dẫn tài liệu (mỗi dòng một đường dẫn)" theme={theme}>
          <TextArea
            value={form.knowledgeText}
            onChangeText={(knowledgeText) => setForm((f) => ({ ...f, knowledgeText }))}
            theme={theme}
          />
        </Field>
      </Panel>

      <Panel title="2. ADE tự điều chỉnh theo từng job" hint="Không cần cấu hình." theme={theme}>
        <AutomaticRules theme={theme} />
      </Panel>

      <Panel
        title="3. Bộ nhớ: Hindsight + Graphify"
        hint="Luôn bật cho mọi agent. Dự án chưa có bank riêng hoặc đồ thị code thì ADE tạo trước khi chạy job."
        theme={theme}
      >
        {memoryEcho ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Bank Hindsight: {memoryEcho.bankUrl || "chưa có, sẽ được tạo"}
            {memoryEcho.sharedBank ? " (chung)" : ""}
          </Text>
        ) : null}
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
                {ensureMutation.isPending ? "Đang chuẩn bị…" : "Kiểm tra và tạo nếu thiếu"}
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

      <Panel
        title="4. Mô hình theo vai trò"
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
