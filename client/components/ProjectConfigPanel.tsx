import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc, useSettings } from "@getpaseo/plugin/client";
import { ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ADE_ROLE_NAMES,
  type AdeRoleName,
  getProjectConfigRpc,
  listProvidersRpc,
  type ProjectMemoryStatus,
  projectMemoryEnsureRpc,
  projectMemoryStatusRpc,
  saveProjectPrefsRpc,
} from "../../shared/contracts";
import { PROJECT_CODE_MAX, projectCode } from "../../shared/improve";
import { adeSettings } from "../../shared/settings";
import {
  criticSwap,
  pickerValueToRoleSelection,
  projectConfigFormFromPrefs,
  projectConfigFormToSaveInput,
  roleSelectionPickerValue,
  sharedPairNote,
  type ProjectConfigFormState,
} from "../lib/project-config-form";
import { summarizeMemoryStatus } from "../lib/memory-status";
import { relativeTime } from "../lib/queue-helpers";
import { spacing } from "../lib/ui-tokens";
import { Dropdown } from "./Dropdown";
import { TopBar } from "./TopBar";
import { ActionButton, fontSizes, inputStyle } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

const ROLE_LABELS: Record<AdeRoleName, string> = {
  proposer: "Đề xuất",
  critic: "Phản biện",
  executor: "Viết code",
  reviewer: "Đánh giá",
};

function Section({ title, hint, theme, children }: { title: string; hint: string; theme: Theme; children: ReactNode }) {
  const { base, lg } = fontSizes(theme);
  return (
    <View style={{ gap: spacing.md }}>
      <View style={{ gap: 2 }}>
        <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: lg, fontWeight: "600" }}>
          {title}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: base }}>{hint}</Text>
      </View>
      {children}
    </View>
  );
}

function ProjectConfigEditor({
  projectRef,
  theme,
  host,
  compact,
  onBack,
  projectList,
}: {
  projectRef: ProjectRef;
  theme: Theme;
  host: PluginHostProps["host"];
  compact: boolean;
  onBack: () => void;
  projectList: ReactNode;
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
  const [changed, setChanged] = useState(false);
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
  const exhausted = providersQuery.data?.exhausted ?? [];
  const settingsState = useSettings(adeSettings);
  const general = settingsState.status === "ready" ? settingsState.values : null;
  const pairNote = sharedPairNote(form, general, providers, exhausted);
  const swap = criticSwap(form, general, providers, exhausted);
  const modelOptions = [
    { value: "auto", label: "Tự động" },
    ...providers.map(({ id, label }) => ({ value: id, label })),
  ];

  const change = (part: Partial<ProjectConfigFormState>) => {
    setForm((was) => ({ ...was, ...part }));
    setChanged(true);
  };
  const setModel = (role: AdeRoleName, id: string) => change({ models: { ...form.models, [role]: pickerValueToRoleSelection(id, providers) } });
  const applySuggestions = () =>
    change({
      models: {
        ...form.models,
        ...Object.fromEntries(suggestions.map(({ role, providerId, provider, model }) => [role, { providerId, provider, model }])),
      },
    });

  const memoryStatus: ProjectMemoryStatus | null = memoryStatusQuery.data?.status ?? null;
  const graphify = memoryStatus?.graphify;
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
      setChanged(false);
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-prefs", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-config", host.id] });
      void queryClient.invalidateQueries({
        queryKey: ["ade", "project-memory-status", host.id],
      });
      toast.show(`Đã lưu cấu hình ${pref.projectName}`, { variant: "success" });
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
      // The line under "Bộ nhớ" tells the details.
      toast.show("Đã kiểm tra bộ nhớ", { variant: res.graphify.status === "ready" ? "success" : "info" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  if (!snap) return null;

  const { sm, base } = fontSizes(theme);
  const notes = [graphify?.status === "ready" ? null : graphify?.hint, memoryStatus?.hindsight?.note].filter(Boolean);

  return (
    <View style={{ flex: 1 }}>
      <TopBar title="Cấu hình dự án" onBack={onBack} theme={theme} touch={compact}>
        <ActionButton
          label={saveMutation.isPending ? "Đang lưu…" : "Lưu cấu hình"}
          variant="primary"
          touch={compact}
          theme={theme}
          disabled={!changed || saveMutation.isPending || configQuery.isError || loadedFor !== projectId}
          onPress={() => saveMutation.mutate()}
        />
      </TopBar>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? spacing.lg : 28, paddingTop: 8, paddingBottom: 40 }}>
        <View style={{ width: "100%", maxWidth: 1080, alignSelf: "center", flexDirection: compact ? "column" : "row", gap: compact ? spacing.lg : 40 }}>
          {projectList}
          <View style={{ flex: compact ? undefined : 1, maxWidth: 620, gap: 28 }}>
            {configQuery.isError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: base }}>
                Không tải được cấu hình đã lưu, nên tạm khóa nút lưu để không ghi đè. Chọn dự án khác rồi quay lại để thử lại.
              </Text>
            ) : null}
            <Section title="Mã dự án" hint={`Tên ngắn trong màn Cải tiến ADE, tối đa ${PROJECT_CODE_MAX} ký tự. Để trống thì ADE tự đặt.`} theme={theme}>
              <TextInput
                value={form.code}
                onChangeText={(code) => change({ code })}
                placeholder={projectCode(projectName)}
                maxLength={PROJECT_CODE_MAX}
                autoCapitalize="characters"
                accessibilityLabel="Mã dự án"
                style={{ ...inputStyle(theme, compact), maxWidth: 200 }}
              />
            </Section>
            <Section title="Tài liệu" hint="ADE đọc các đường dẫn này trước mọi việc của dự án. Mỗi dòng một đường dẫn." theme={theme}>
              <TextInput
                value={form.knowledgeText}
                onChangeText={(knowledgeText) => change({ knowledgeText })}
                multiline
                accessibilityLabel="Đường dẫn tài liệu"
                style={{ ...inputStyle(theme, compact), minHeight: 76, textAlignVertical: "top" }}
              />
            </Section>

            <Section title="Mô hình" hint="Để Tự động nếu bạn không cần chọn riêng." theme={theme}>
              {ADE_ROLE_NAMES.map((role) => {
                const value = roleSelectionPickerValue(form.models[role]);
                // A model that is not offered any more stays visible as what it is.
                const options = modelOptions.some((option) => option.value === value) ? modelOptions : [...modelOptions, { value, label: value }];
                return (
                  <View key={role} style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.md }}>
                    <Text style={{ width: compact ? 84 : 138, paddingTop: 9, color: theme.colors.foreground, fontSize: base }}>{ROLE_LABELS[role]}</Text>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Dropdown label={ROLE_LABELS[role]} value={value} options={options} onChange={(id) => setModel(role, id)} theme={theme} touch={compact} />
                    </View>
                  </View>
                );
              })}
              {pairNote ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{pairNote}</Text> : null}
              {swap ? (
                <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                  <ActionButton label={`Đổi Phản biện sang ${swap.id}`} compact touch={compact} theme={theme} onPress={() => setModel("critic", swap.id)} />
                </View>
              ) : null}
              {suggestions.length > 0 ? (
                <View style={{ flexDirection: "row" }}>
                  <ActionButton label="Dùng mô hình ADE gợi ý" compact touch={compact} theme={theme} onPress={applySuggestions} />
                </View>
              ) : null}
              {!providersQuery.isLoading && providers.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>Chưa có mô hình nào sẵn sàng trong Paseo.</Text>
              ) : null}
            </Section>

            <Section title="Bộ nhớ" hint="Luôn bật. Thiếu phần nào ADE tự tạo trước khi chạy." theme={theme}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.md }}>
                <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 260, gap: 2 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: base }}>{summarizeMemoryStatus(memoryStatus) ?? "Chưa kiểm tra"}</Text>
                  {memoryStatus?.updatedAt ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>Kiểm tra {relativeTime(memoryStatus.updatedAt)}</Text>
                  ) : null}
                  {notes.map((note) => (
                    <Text key={note} style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
                      {note}
                    </Text>
                  ))}
                </View>
                <ActionButton label={ensureMutation.isPending ? "Đang kiểm tra…" : "Kiểm tra lại"} touch={compact} theme={theme} disabled={ensureMutation.isPending} onPress={() => ensureMutation.mutate()} />
              </View>
            </Section>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

/** What a person can set per project; everything else ADE decides by itself. */
export function ProjectConfigPanel({
  theme,
  host,
  compact,
  onBack,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  compact: boolean;
  onBack: () => void;
}) {
  const projectRefs = useProjects({ hosts: [host.id] });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = projectRefs.find(({ id }) => id === selectedId) ?? projectRefs[0];

  if (!selected) {
    return (
      <View style={{ flex: 1 }}>
        <TopBar title="Cấu hình dự án" onBack={onBack} theme={theme} touch={compact} />
        <Text style={{ paddingHorizontal: 28, color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).base }}>
          Máy này chưa có dự án nào. Thêm dự án trong Paseo trước.
        </Text>
      </View>
    );
  }
  const projectList = (
    <View style={compact ? { flexDirection: "row", flexWrap: "wrap", gap: 4 } : { width: 190, gap: 2 }}>
      {projectRefs.map((ref) => (
        <ProjectItem key={ref.key} projectRef={ref} selected={ref.id === selected.id} onPress={() => setSelectedId(ref.id)} theme={theme} touch={compact} />
      ))}
    </View>
  );
  return <ProjectConfigEditor key={selected.id} projectRef={selected} theme={theme} host={host} compact={compact} onBack={onBack} projectList={projectList} />;
}

function ProjectItem({ projectRef, selected, onPress, theme, touch }: { projectRef: ProjectRef; selected: boolean; onPress: () => void; theme: Theme; touch: boolean }) {
  const name = useProject(projectRef, ({ displayName }) => displayName);
  if (!name) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: touch ? 44 : 36,
        justifyContent: "center",
        paddingHorizontal: spacing.md,
        borderRadius: 8,
        backgroundColor: selected ? theme.colors.surface2 : pressed ? theme.colors.surface1 : "transparent",
      })}
    >
      <Text numberOfLines={1} style={{ color: selected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: fontSizes(theme).base, fontWeight: selected ? "600" : "400" }}>
        {name}
      </Text>
    </Pressable>
  );
}
