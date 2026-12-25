import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import {
  useProject,
  useProjects,
  useRpc,
  useSettings,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  type AgentPermissionMode,
  createRunRpc,
  type DocSourceItem,
  firstExecutionTarget,
  listProjectPrefsRpc,
  listProvidersRpc,
  type PlanFlow,
  type ProjectTargetInput,
  type RoleSuggestion,
  type RunConfig,
  saveProjectPrefsRpc,
  scanDocsRpc,
  type SpecMode,
  type SpecSeed,
  type SpeedMode,
  updateRunRpc,
  type WorkspaceTargetInput,
} from "../../shared/contracts";
import { adeSettings } from "../../shared/settings";
import {
  buildMergedMemoryConfig,
  buildSpecSubmission,
  type DocLimitErrors,
  isTerminalRunStatus,
  PLAN_FLOW_LABEL,
  PLAN_FLOW_OPTIONS,
  planFlowHint,
  reconcileProjectTargetsAndPrimary,
  reconcileTargetsAndPrimary,
  SPEED_MODE_LABEL,
  SPEED_MODE_OPTIONS,
  speedModeHint,
  validateAllDocLimits,
  validateDocLimitField,
} from "../lib/ade-helpers";
import { ProjectPicker } from "./ProjectPicker";

export interface NewRunFormProps extends PluginHostProps {
  defaultWorkspaceId?: string;
  defaultProjectId?: string;
  templateRun?: AdeRun | null;
  specSeed?: SpecSeed | null;
  onCreated: (run: AdeRun) => void;
  onUpdated?: (run: AdeRun) => void;
  onCancel?: () => void;
}

const TIMEOUT_STEPS = [0, 1, 5, 10, 15, 30, 60, 120];
const PERMISSION_MODES: { value: AgentPermissionMode; label: string }[] = [
  { value: "autonomous", label: "Tự chủ" },
  { value: "guarded", label: "Có kiểm soát" },
  { value: "provider_default", label: "Mặc định của nhà cung cấp" },
];

interface InitialFormValues {
  title: string;
  goal: string;
  selectedTargets: WorkspaceTargetInput[];
  primaryWorkspaceId: string | undefined;
  knowledgeText: string;
  urlsText: string;
  specTitle: string;
  specMarkdown: string;
  maxRounds: number;
  maxReviewCycles: number;
  requirePlanApproval: boolean;
  requireFinalApproval: boolean;
  approvalTimeoutMinutes: number;
  onPlanTimeout: "auto_approve" | "cancel";
  onFinalTimeout: "auto_approve" | "keep_waiting";
  autoCreateWorktree: boolean;
  proposerProvider: string;
  criticProvider: string;
  synthesizerProvider: string;
  executorProvider: string;
  reviewerProvider: string;
  docMaxFilesText: string;
  docMaxCharsPerFileText: string;
  docTotalMaxCharsText: string;
  maxConcurrentTasks: number;
  scalingMode: "fixed" | "auto";
  maxAutoConcurrency: number;
  specMode: SpecMode;
  planFlow: PlanFlow;
  speedMode: SpeedMode;
  agentPermissionMode: AgentPermissionMode;
  memoryOverride: boolean | null;
  verificationMode: "off" | "antt";
  conformanceMode: "review" | "property_tests" | "differential";
}

const CONFORMANCE_MODES = [
  { value: "review", label: "Đánh giá" },
  { value: "property_tests", label: "Kiểm thử thuộc tính" },
  { value: "differential", label: "Kiểm thử vi sai" },
] as const;

const ROLE_LABELS: Record<RoleSuggestion["role"], string> = {
  proposer: "Người đề xuất",
  critic: "Người phản biện",
  synthesizer: "Người tổng hợp",
  executor: "Người thực thi",
  reviewer: "Người đánh giá",
};

function buildInitialFormValues(
  templateRun?: AdeRun | null,
  specSeed?: SpecSeed | null,
): InitialFormValues {
  if (!templateRun) {
    return {
      title: "",
      goal: "",
      selectedTargets: [],
      primaryWorkspaceId: undefined,
      knowledgeText: "",
      urlsText: "",
      specTitle: specSeed?.title ?? "",
      specMarkdown: specSeed?.markdown ?? "",
      maxRounds: 3,
      maxReviewCycles: 2,
      requirePlanApproval: true,
      requireFinalApproval: true,
      approvalTimeoutMinutes: 5,
      onPlanTimeout: "auto_approve",
      onFinalTimeout: "auto_approve",
      autoCreateWorktree: true,
      proposerProvider: "auto",
      criticProvider: "auto",
      synthesizerProvider: "auto",
      executorProvider: "auto",
      reviewerProvider: "auto",
      docMaxFilesText: "25",
      docMaxCharsPerFileText: "12000",
      docTotalMaxCharsText: "60000",
      maxConcurrentTasks: 3,
      scalingMode: "auto",
      maxAutoConcurrency: 6,
      specMode: "embedded",
      planFlow: "classic",
      speedMode: "standard",
      agentPermissionMode: "autonomous",
      memoryOverride: null,
      verificationMode: "off",
      conformanceMode: "property_tests",
    };
  }

  const reconciled = reconcileTargetsAndPrimary(
    templateRun.targets,
    templateRun.primaryWorkspaceId,
  );

  // A fast run stores the values that mode fixes; the form shows what was configured before.
  const config = { ...templateRun.config, ...templateRun.configBeforeFast };
  return {
    title: templateRun.title,
    goal: templateRun.goal,
    selectedTargets: reconciled.targets,
    primaryWorkspaceId: reconciled.primaryWorkspaceId,
    knowledgeText: templateRun.knowledgePaths.join("\n"),
    urlsText: templateRun.referenceUrls.join("\n"),
    specTitle: specSeed?.title ?? templateRun.spec?.title ?? "",
    specMarkdown: specSeed?.markdown ?? templateRun.spec?.markdown ?? "",
    maxRounds: config.maxDebateRounds,
    maxReviewCycles: config.maxReviewCycles,
    requirePlanApproval: config.requirePlanApproval,
    requireFinalApproval: config.requireFinalApproval,
    approvalTimeoutMinutes: config.approvalTimeoutMinutes ?? 5,
    onPlanTimeout: config.onPlanTimeout ?? "auto_approve",
    onFinalTimeout: config.onFinalTimeout ?? "auto_approve",
    autoCreateWorktree: config.autoCreateWorktree,
    proposerProvider: config.proposerProvider,
    criticProvider: config.criticProvider,
    synthesizerProvider: config.synthesizerProvider,
    executorProvider: config.executorProvider,
    reviewerProvider: config.reviewerProvider,
    docMaxFilesText: String(config.docMaxFiles ?? 25),
    docMaxCharsPerFileText: String(config.docMaxCharsPerFile ?? 12000),
    docTotalMaxCharsText: String(config.docTotalMaxChars ?? 60000),
    maxConcurrentTasks: config.maxConcurrentTasks ?? 3,
    scalingMode: config.scalingMode ?? "fixed",
    maxAutoConcurrency: config.maxAutoConcurrency ?? 6,
    specMode: config.specMode ?? "embedded",
    planFlow: config.planFlow ?? "classic",
    speedMode: config.speedMode ?? "standard",
    agentPermissionMode: config.agentPermissionMode ?? "autonomous",
    memoryOverride: config.memory?.enabled ?? null,
    verificationMode: config.verification?.mode ?? "off",
    conformanceMode: config.verification?.conformanceMode ?? "property_tests",
  };
}

function KnowledgeProjectChip({
  projectRef,
  activePaths,
  onTogglePath,
  theme,
}: {
  projectRef: ProjectRef;
  activePaths: readonly string[];
  onTogglePath: (path: string) => void;
  theme: PluginHostProps["theme"];
}) {
  const proj = useProject(projectRef, (p) => ({
    name: p.displayName,
    rootPath: p.rootPath,
  }));
  if (!proj) return null;
  const active = activePaths.includes(proj.rootPath);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onTogglePath(proj.rootPath)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      <Icon
        name="BookOpen"
        size={13}
        color={active ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.sm ?? 12,
        }}
      >
        {proj.name}
      </Text>
    </Pressable>
  );
}

function ProviderPicker({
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
  theme: PluginHostProps["theme"];
}) {
  const [open, setOpen] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const resolvedOptions =
    value === "auto" || options.some((o) => o.id === value)
      ? options
      : [...options, { id: value, label: value }];
  const current = resolvedOptions.find((o) => o.id === value);

  return (
    <View style={{ gap: 4, minWidth: 200, flexGrow: 1 }}>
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
          style={{
            color: theme.colors.foreground,
            fontSize: smSize,
            fontWeight: "600",
            flexShrink: 1,
          }}
        >
          {current?.label ?? value}
        </Text>
        <Icon
          name={open ? "ChevronUp" : "ChevronDown"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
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
            {resolvedOptions.map((opt) => {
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

function TogglePill({
  label,
  value,
  onPress,
  theme,
}: {
  label: string;
  value: boolean;
  onPress: () => void;
  theme: PluginHostProps["theme"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: value ? theme.colors.accent : theme.colors.border,
        backgroundColor: value ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      <Icon
        name={value ? "CheckCircle2" : "Circle"}
        size={14}
        color={value ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function NewRunForm({
  theme,
  host,
  layout,
  defaultWorkspaceId,
  defaultProjectId,
  templateRun,
  specSeed,
  onCreated,
  onUpdated,
  onCancel,
}: NewRunFormProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settingsState = useSettings(adeSettings);
  const projectRefs = useProjects({ hosts: [host.id] });
  const defaultWorkspaceProjectId = useWorkspace(defaultWorkspaceId ?? "", (w) => w.projectId);

  const fetchProviders = useRpc(listProvidersRpc);
  const fetchProjectPrefs = useRpc(listProjectPrefsRpc);
  const saveProjectPrefs = useRpc(saveProjectPrefsRpc);
  const scanDocs = useRpc(scanDocsRpc);
  const createRun = useRpc(createRunRpc);
  const updateRun = useRpc(updateRunRpc);

  const providersQuery = useQuery({
    queryKey: ["ade", "providers", host.id],
    queryFn: () => fetchProviders({}),
  });

  const projectPrefsQuery = useQuery({
    queryKey: ["ade", "project-prefs", host.id],
    queryFn: () => fetchProjectPrefs({}),
  });

  const isTemplateMode = Boolean(templateRun);
  const isTemplateEditable = Boolean(templateRun && isTerminalRunStatus(templateRun.status));

  const initial = buildInitialFormValues(templateRun, specSeed);

  const [title, setTitle] = useState(initial.title);
  const [goal, setGoal] = useState(initial.goal);
  const [selectedTargets] = useState<WorkspaceTargetInput[]>(initial.selectedTargets);
  const [primaryWorkspaceId] = useState<string | undefined>(initial.primaryWorkspaceId);
  const [selectedProjects, setSelectedProjects] = useState<ProjectTargetInput[]>([]);
  const [primaryProjectId, setPrimaryProjectId] = useState<string | undefined>(undefined);
  const [resolvedProjects, setResolvedProjects] = useState<Record<string, ProjectTargetInput>>({});
  const [loadedPrefsProjectId, setLoadedPrefsProjectId] = useState<string | null>(null);
  const [knowledgeText, setKnowledgeText] = useState(initial.knowledgeText);
  const [urlsText, setUrlsText] = useState(initial.urlsText);
  const [specTitle, setSpecTitle] = useState(initial.specTitle);
  const [specMarkdown, setSpecMarkdown] = useState(initial.specMarkdown);
  const [maxRounds, setMaxRounds] = useState(initial.maxRounds);
  const [maxReviewCycles, setMaxReviewCycles] = useState(initial.maxReviewCycles);
  const [requirePlanApproval, setRequirePlanApproval] = useState(initial.requirePlanApproval);
  const [requireFinalApproval, setRequireFinalApproval] = useState(initial.requireFinalApproval);
  const [approvalTimeoutMinutes, setApprovalTimeoutMinutes] = useState(
    initial.approvalTimeoutMinutes,
  );
  const [onPlanTimeout, setOnPlanTimeout] = useState<"auto_approve" | "cancel">(
    initial.onPlanTimeout,
  );
  const [onFinalTimeout, setOnFinalTimeout] = useState<"auto_approve" | "keep_waiting">(
    initial.onFinalTimeout,
  );
  const [autoCreateWorktree, setAutoCreateWorktree] = useState(initial.autoCreateWorktree);
  const [proposerProvider, setProposerProvider] = useState(initial.proposerProvider);
  const [criticProvider, setCriticProvider] = useState(initial.criticProvider);
  const [synthesizerProvider, setSynthesizerProvider] = useState(initial.synthesizerProvider);
  const [executorProvider, setExecutorProvider] = useState(initial.executorProvider);
  const [reviewerProvider, setReviewerProvider] = useState(initial.reviewerProvider);
  const [docMaxFilesText, setDocMaxFilesText] = useState(initial.docMaxFilesText);
  const [docMaxCharsPerFileText, setDocMaxCharsPerFileText] = useState(
    initial.docMaxCharsPerFileText,
  );
  const [docTotalMaxCharsText, setDocTotalMaxCharsText] = useState(initial.docTotalMaxCharsText);
  const [docLimitErrors, setDocLimitErrors] = useState<DocLimitErrors>({});
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(initial.maxConcurrentTasks);
  const [scalingMode, setScalingMode] = useState<"fixed" | "auto">(initial.scalingMode);
  const [maxAutoConcurrency, setMaxAutoConcurrency] = useState(initial.maxAutoConcurrency);
  const [specMode, setSpecMode] = useState<SpecMode>(initial.specMode);
  const [planFlow, setPlanFlow] = useState<PlanFlow>(initial.planFlow);
  const [speedMode, setSpeedMode] = useState<SpeedMode>(initial.speedMode);
  const [agentPermissionMode, setAgentPermissionMode] = useState<AgentPermissionMode>(
    initial.agentPermissionMode,
  );
  const [memoryOverride, setMemoryOverride] = useState<boolean | null>(initial.memoryOverride);
  const [verificationMode, setVerificationMode] = useState<"off" | "antt">(initial.verificationMode);
  const [conformanceMode, setConformanceMode] = useState<InitialFormValues["conformanceMode"]>(
    initial.conformanceMode,
  );
  const [previewDocs, setPreviewDocs] = useState<{ docs: DocSourceItem[]; totalChars: number } | null>(
    null,
  );
  const [initializedFromSettings, setInitializedFromSettings] = useState(Boolean(templateRun));
  const [pendingAction, setPendingAction] = useState<"save" | "rerun" | "create" | null>(null);

  const handleProjectResolved = useCallback((project: ProjectTargetInput) => {
    setResolvedProjects((prev) => {
      const existing = prev[project.projectId];
      if (
        existing &&
        existing.projectName === project.projectName &&
        existing.rootPath === project.rootPath &&
        existing.isGit === project.isGit
      ) {
        return prev;
      }
      return { ...prev, [project.projectId]: project };
    });
  }, []);

  const savedPrefsByProjectId = useMemo(() => {
    const map = new Map<
      string,
      { knowledgePaths: string[]; referenceUrls: string[]; projectName: string; rootPath: string }
    >();
    for (const pref of projectPrefsQuery.data?.prefs ?? []) {
      map.set(pref.projectId, pref);
    }
    return map;
  }, [projectPrefsQuery.data?.prefs]);

  const savedDocsProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pref of projectPrefsQuery.data?.prefs ?? []) {
      if (pref.knowledgePaths.length > 0 || pref.referenceUrls.length > 0) {
        ids.add(pref.projectId);
      }
    }
    return ids;
  }, [projectPrefsQuery.data?.prefs]);

  const effectiveDefaultProjectId = defaultProjectId ?? defaultWorkspaceProjectId ?? undefined;

  // Auto-select default project (for new runs) or match templateRun projects (for reruns)
  useEffect(() => {
    if (selectedProjects.length > 0) return;
    if (templateRun) {
      const allResolved = Object.values(resolvedProjects);
      if (allResolved.length === 0) return;
      const matched: ProjectTargetInput[] = [];
      const seen = new Set<string>();
      for (const t of templateRun.targets) {
        const match = allResolved.find(
          (p) => p.projectName === t.projectName || t.cwd.startsWith(p.rootPath),
        );
        if (match && !seen.has(match.projectId)) {
          seen.add(match.projectId);
          matched.push({ ...match, targetRole: t.targetRole ?? "full" });
        }
      }
      if (matched.length > 0) {
        const reconciled = reconcileProjectTargetsAndPrimary(matched, matched[0]?.projectId);
        setSelectedProjects(reconciled.projects);
        setPrimaryProjectId(reconciled.primaryProjectId);
      }
      return;
    }

    if (effectiveDefaultProjectId && resolvedProjects[effectiveDefaultProjectId]) {
      const proj = resolvedProjects[effectiveDefaultProjectId]!;
      setSelectedProjects([{ ...proj, targetRole: "full" }]);
      setPrimaryProjectId(proj.projectId);
    }
  }, [templateRun, effectiveDefaultProjectId, resolvedProjects, selectedProjects.length]);

  const activePrimaryProject = useMemo(() => {
    if (primaryProjectId) {
      return selectedProjects.find((p) => p.projectId === primaryProjectId) ?? null;
    }
    return firstExecutionTarget(selectedProjects) ?? selectedProjects[0] ?? null;
  }, [primaryProjectId, selectedProjects]);

  // Auto-load saved document paths & URLs when selecting/switching primary project (create mode)
  useEffect(() => {
    if (templateRun) return;
    if (!activePrimaryProject) return;
    if (projectPrefsQuery.isLoading) return;
    if (loadedPrefsProjectId === activePrimaryProject.projectId) return;

    const saved = savedPrefsByProjectId.get(activePrimaryProject.projectId);
    if (saved) {
      setKnowledgeText(saved.knowledgePaths.join("\n"));
      setUrlsText(saved.referenceUrls.join("\n"));
    } else if (settingsState.status === "ready") {
      setKnowledgeText(settingsState.values.knowledgePaths.join("\n"));
      setUrlsText("");
    }
    setLoadedPrefsProjectId(activePrimaryProject.projectId);
  }, [
    templateRun,
    activePrimaryProject,
    projectPrefsQuery.isLoading,
    savedPrefsByProjectId,
    loadedPrefsProjectId,
    settingsState,
  ]);

  useEffect(() => {
    if (templateRun) return;
    if (settingsState.status === "ready" && !initializedFromSettings) {
      const s = settingsState.values;
      setMaxRounds(s.defaultMaxDebateRounds);
      setMaxReviewCycles(s.defaultMaxReviewCycles);
      setRequirePlanApproval(s.requirePlanApproval);
      setRequireFinalApproval(s.requireFinalApproval);
      setApprovalTimeoutMinutes(s.approvalTimeoutMinutes);
      setOnPlanTimeout(s.onPlanTimeout);
      setOnFinalTimeout(s.onFinalTimeout);
      setAutoCreateWorktree(s.autoCreateWorktree);
      setProposerProvider(s.proposerProvider);
      setCriticProvider(s.criticProvider);
      setSynthesizerProvider(s.synthesizerProvider);
      setExecutorProvider(s.executorProvider);
      setReviewerProvider(s.reviewerProvider);
      setDocMaxFilesText(String(s.docMaxFiles));
      setDocMaxCharsPerFileText(String(s.docMaxCharsPerFile));
      setDocTotalMaxCharsText(String(s.docTotalMaxChars));
      setMaxConcurrentTasks(s.defaultMaxConcurrentTasks);
      setScalingMode(s.defaultScalingMode);
      setMaxAutoConcurrency(s.defaultMaxAutoConcurrency);
      setSpecMode(s.specMode);
      setPlanFlow(s.defaultPlanFlow);
      setSpeedMode(s.defaultSpeedMode);
      setAgentPermissionMode(s.agentPermissionMode);
      setMemoryOverride(null);
      setVerificationMode(s.verificationMode);
      setConformanceMode(s.conformanceMode);
      if (!loadedPrefsProjectId && s.knowledgePaths.length > 0) {
        setKnowledgeText(s.knowledgePaths.join("\n"));
      }
      setInitializedFromSettings(true);
    }
  }, [templateRun, settingsState, initializedFromSettings, loadedPrefsProjectId]);

  const knowledgeList = knowledgeText
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const urlList = urlsText
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  const toggleKnowledgePath = (p: string) => {
    setKnowledgeText((prev) => {
      const items = prev
        .split(/[\n,]/)
        .map((x) => x.trim())
        .filter(Boolean);
      const next = items.includes(p) ? items.filter((x) => x !== p) : [...items, p];
      return next.join("\n");
    });
  };

  const docValidation = validateAllDocLimits({
    docMaxFiles: docMaxFilesText,
    docMaxCharsPerFile: docMaxCharsPerFileText,
    docTotalMaxChars: docTotalMaxCharsText,
  });

  const hasFullProject = Boolean(firstExecutionTarget(selectedProjects));
  const hasFullTarget = isTemplateMode
    ? hasFullProject || Boolean(firstExecutionTarget(selectedTargets))
    : hasFullProject;

  const scanTargets: WorkspaceTargetInput[] =
    selectedProjects.length > 0
      ? selectedProjects.map((p) => ({
          workspaceId: `proj:${p.projectId}`,
          cwd: p.rootPath,
          name: p.projectName,
          projectName: p.projectName,
          isGit: p.isGit,
          targetRole: p.targetRole ?? "full",
        }))
      : selectedTargets;

  const savePrefsMutation = useMutation({
    mutationFn: () => {
      if (!activePrimaryProject) {
        throw new Error("Hãy chọn dự án trước khi lưu đường dẫn tài liệu.");
      }
      return saveProjectPrefs({
        projectId: activePrimaryProject.projectId,
        projectName: activePrimaryProject.projectName,
        rootPath: activePrimaryProject.rootPath,
        knowledgePaths: knowledgeList,
        referenceUrls: urlList,
      });
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-prefs", host.id] });
      toast.show(`Đã lưu đường dẫn tài liệu cho "${res.pref.projectName}"`, { variant: "success" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const scanMutation = useMutation({
    mutationFn: () => {
      if (!docValidation.valid) {
        setDocLimitErrors(docValidation.errors);
        throw new Error("Hãy sửa giới hạn quét tài liệu không hợp lệ trước khi quét.");
      }
      return scanDocs({
        targets: scanTargets,
        knowledgePaths: knowledgeList,
        referenceUrls: urlList,
        docMaxFiles: docValidation.values.docMaxFiles,
        docMaxCharsPerFile: docValidation.values.docMaxCharsPerFile,
        docTotalMaxChars: docValidation.values.docTotalMaxChars,
      });
    },
    onSuccess: (res) => {
      setPreviewDocs(res);
      toast.show(`Tìm thấy ${res.docs.length} tài liệu (${res.totalChars} ký tự)`, { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const submitMutation = useMutation({
    mutationFn: async (action: "save" | "rerun" | "create") => {
      if (!docValidation.valid) {
        setDocLimitErrors(docValidation.errors);
        throw new Error("Hãy sửa giới hạn quét tài liệu không hợp lệ trước khi gửi.");
      }

      if ((action === "save" || action === "rerun") && (!templateRun || !isTerminalRunStatus(templateRun.status))) {
        throw new Error("Chỉ có thể sửa hoặc chạy lại lượt chạy đã hoàn thành, thất bại hoặc đã hủy.");
      }

      setPendingAction(action);
      const reconciled = reconcileTargetsAndPrimary(selectedTargets, primaryWorkspaceId);
      const reconciledProjects = reconcileProjectTargetsAndPrimary(
        selectedProjects,
        primaryProjectId,
      );
      const memoryConfig = buildMergedMemoryConfig(templateRun?.config.memory, memoryOverride);
      const configOverrides: Partial<RunConfig> = {
        maxDebateRounds: maxRounds,
        maxReviewCycles: maxReviewCycles,
        requirePlanApproval,
        requireFinalApproval,
        approvalTimeoutMinutes,
        onPlanTimeout,
        onFinalTimeout,
        autoCreateWorktree,
        proposerProvider,
        criticProvider,
        synthesizerProvider,
        executorProvider,
        reviewerProvider,
        docMaxFiles: docValidation.values.docMaxFiles,
        docMaxCharsPerFile: docValidation.values.docMaxCharsPerFile,
        docTotalMaxChars: docValidation.values.docTotalMaxChars,
        maxConcurrentTasks,
        scalingMode,
        maxAutoConcurrency,
        specMode,
        planFlow,
        // The other fields go out as chosen; the engine overrides what fast mode fixes.
        speedMode,
        agentPermissionMode,
        ...(memoryConfig !== undefined ? { memory: memoryConfig } : {}),
        verification: { mode: verificationMode, conformanceMode },
      };

      const specSubmission = buildSpecSubmission({
        runTitle: title,
        specTitle,
        specMarkdown,
        existingSpec: action === "save" ? templateRun?.spec : null,
      });

      if (action === "save" && templateRun) {
        const res = await updateRun({
          runId: templateRun.id,
          title: title.trim() || undefined,
          goal: goal.trim(),
          targets: reconciled.targets,
          knowledgePaths: knowledgeList,
          referenceUrls: urlList,
          primaryWorkspaceId: reconciled.primaryWorkspaceId ?? null,
          spec: specSubmission.spec,
          configOverrides,
        });
        return { action, run: res.run };
      }

      const useProjectTargets = reconciledProjects.projects.length > 0;
      const res = await createRun({
        title: title.trim() || undefined,
        goal: goal.trim(),
        targets: useProjectTargets ? [] : reconciled.targets,
        ...(useProjectTargets
          ? {
              projectTargets: reconciledProjects.projects,
              primaryProjectId: reconciledProjects.primaryProjectId,
            }
          : { primaryWorkspaceId: reconciled.primaryWorkspaceId }),
        knowledgePaths: knowledgeList,
        referenceUrls: urlList,
        ...(action === "rerun" && templateRun ? { sourceRunId: templateRun.id } : {}),
        ...(specSubmission.specSeed ? { specSeed: specSubmission.specSeed } : {}),
        configOverrides,
      });
      return { action, run: res.run };
    },
    onSuccess: ({ action, run }) => {
      setPendingAction(null);
      void queryClient.invalidateQueries({ queryKey: ["ade", "project-prefs", host.id] });
      if (action === "save") {
        toast.show(`Đã cập nhật lượt chạy ADE: ${run.title}`, { variant: "success" });
        (onUpdated ?? onCreated)(run);
      } else {
        toast.show(`Đã bắt đầu lượt chạy ADE: ${run.title}`, { variant: "success" });
        onCreated(run);
      }
    },
    onError: (err) => {
      setPendingAction(null);
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const roleSuggestions: RoleSuggestion[] = providersQuery.data?.suggestions ?? [];
  const applySuggestion = (s: RoleSuggestion) => {
    if (s.role === "proposer") setProposerProvider(s.providerId);
    else if (s.role === "critic") setCriticProvider(s.providerId);
    else if (s.role === "synthesizer") setSynthesizerProvider(s.providerId);
    else if (s.role === "executor") setExecutorProvider(s.providerId);
    else if (s.role === "reviewer") setReviewerProvider(s.providerId);
  };
  const applyAllSuggestions = () => {
    for (const s of roleSuggestions) applySuggestion(s);
    toast.show("Đã áp dụng mô hình gợi ý cho mọi vai trò", { variant: "success" });
  };
  const currentValueForRole = (role: RoleSuggestion["role"]) => {
    if (role === "proposer") return proposerProvider;
    if (role === "critic") return criticProvider;
    if (role === "synthesizer") return synthesizerProvider;
    if (role === "executor") return executorProvider;
    return reviewerProvider;
  };

  const providerPickerOptions = [
    { id: "auto", label: "Tự động (đa dạng nhà cung cấp)" },
    ...(providersQuery.data?.providers.map((p) => ({ id: p.id, label: p.label })) ?? []),
  ];

  const memoryEnabledEffective =
    memoryOverride ??
    (settingsState.status === "ready" ? settingsState.values.memoryEnabled : true);

  const baseSize = theme.fontSize?.base ?? 14;
  const smSize = theme.fontSize?.sm ?? 12;
  const lgSize = theme.fontSize?.lg ?? 16;

  const heading = isTemplateMode ? "Sửa / Chạy lại lượt tranh luận" : "Lượt tranh luận tự động mới";
  const hasTargetsSelected = isTemplateMode
    ? selectedProjects.length > 0 || selectedTargets.length > 0
    : selectedProjects.length > 0;
  const canSubmit =
    Boolean(goal.trim()) &&
    hasTargetsSelected &&
    hasFullTarget &&
    docValidation.valid &&
    !submitMutation.isPending &&
    (!isTemplateMode || isTemplateEditable);

  const currentPermissionLabel =
    PERMISSION_MODES.find((m) => m.value === agentPermissionMode)?.label ?? agentPermissionMode;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 20, gap: 16 }}
    >
      <View style={{ gap: 4 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: lgSize, fontWeight: "700" }}>
            {heading}
          </Text>
          {onCancel ? (
            <Pressable
              accessibilityRole="button"
              onPress={onCancel}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>Hủy</Text>
            </Pressable>
          ) : null}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {templateRun
            ? `Đang sửa mẫu từ "${templateRun.title}" (${templateRun.id}). "Lưu thay đổi" cập nhật dữ liệu đầu vào/đặc tả đã lưu mà không khởi chạy agent; "Lưu & chạy lại" bắt đầu một lượt chạy liên kết.`
            : "Các agent đọc tài liệu của workspace và tài liệu chung, tranh luận kế hoạch qua nhiều vòng, thực thi trong các worktree tách biệt và dừng lại ở các cổng duyệt bán tự động."}
        </Text>
      </View>

      {templateRun && !isTemplateEditable ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "600" }}>
            Lượt chạy "{templateRun.title}" đang ở trạng thái "{templateRun.status}". Chỉ có thể sửa
            lượt chạy đã hoàn thành, thất bại hoặc đã hủy.
          </Text>
        </View>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Tiêu đề lượt chạy (tùy chọn)
        </Text>
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder="VD: Triển khai đồng bộ xác thực giữa memory và ade"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            fontSize: baseSize,
          }}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Mục tiêu & yêu cầu *
        </Text>
        <TextInput
          value={goal}
          onChangeText={setGoal}
          multiline
          numberOfLines={4}
          placeholder="Mô tả những gì các agent cần phân tích, tranh luận, triển khai và kiểm chứng..."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: 96,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            fontSize: baseSize,
            textAlignVertical: "top",
          }}
        />
      </View>

      <ProjectPicker
        host={host}
        theme={theme}
        selectedProjects={selectedProjects}
        primaryProjectId={primaryProjectId}
        savedDocsProjectIds={savedDocsProjectIds}
        onProjectsResolved={handleProjectResolved}
        onChange={({ projects, primaryProjectId: nextPrimary }) => {
          setSelectedProjects(projects);
          setPrimaryProjectId(nextPrimary);
        }}
      />

      <View
        style={{
          padding: 12,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: 8,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
            Đặc tả ban đầu / Tài liệu đặc tả (tùy chọn)
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Cung cấp đặc tả ban đầu hoặc sửa đặc tả của lượt chạy. Để trống nội dung Markdown thì
            đặc tả sẽ không được đặt (null).
          </Text>
        </View>
        <TextInput
          value={specTitle}
          onChangeText={setSpecTitle}
          placeholder="Tiêu đề đặc tả (tùy chọn)"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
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
        <TextInput
          value={specMarkdown}
          onChangeText={setSpecMarkdown}
          multiline
          numberOfLines={4}
          placeholder="# Đặc tả&#10;- Yêu cầu, bất biến, tiêu chí chấp nhận..."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: 84,
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            fontSize: smSize,
            textAlignVertical: "top",
          }}
        />
      </View>

      <View style={{ gap: 8 }}>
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
              Cơ sở tri thức / Đường dẫn tài liệu chung
            </Text>
            {activePrimaryProject ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {savedDocsProjectIds.has(activePrimaryProject.projectId)
                  ? `Đã tự động lưu cho dự án "${activePrimaryProject.projectName}"`
                  : `Sẽ được lưu cho dự án "${activePrimaryProject.projectName}" khi bạn bắt đầu hoặc lưu`}
              </Text>
            ) : null}
          </View>
          {activePrimaryProject ? (
            <Pressable
              accessibilityRole="button"
              disabled={savePrefsMutation.isPending}
              onPress={() => savePrefsMutation.mutate()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 9,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
                opacity: savePrefsMutation.isPending ? 0.6 : 1,
              }}
            >
              <Icon name="Save" size={12} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
                {savePrefsMutation.isPending ? "Đang lưu..." : "Lưu tài liệu cho dự án"}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {projectRefs.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {projectRefs.map((ref) => (
              <KnowledgeProjectChip
                key={ref.key}
                projectRef={ref}
                activePaths={knowledgeList}
                onTogglePath={toggleKnowledgePath}
                theme={theme}
              />
            ))}
          </View>
        ) : null}
        <TextInput
          value={knowledgeText}
          onChangeText={setKnowledgeText}
          multiline
          placeholder="/Users/.../memory (mỗi dòng một đường dẫn)"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: 58,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            fontSize: smSize,
            textAlignVertical: "top",
          }}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          URL tham khảo (tùy chọn)
        </Text>
        <TextInput
          value={urlsText}
          onChangeText={setUrlsText}
          multiline
          placeholder="https://... (mỗi dòng một URL)"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: 54,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            fontSize: smSize,
            textAlignVertical: "top",
          }}
        />
      </View>

      <View
        style={{
          padding: 12,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: 10,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
          Vòng tranh luận, thực thi & cổng duyệt bán tự động
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <TogglePill
            label="Duyệt kế hoạch trước khi thực thi"
            value={requirePlanApproval}
            onPress={() => setRequirePlanApproval((v) => !v)}
            theme={theme}
          />
          <TogglePill
            label="Cổng duyệt kết quả"
            value={requireFinalApproval}
            onPress={() => setRequireFinalApproval((v) => !v)}
            theme={theme}
          />
          <TogglePill
            label="Tách biệt bằng git worktree"
            value={autoCreateWorktree}
            onPress={() => setAutoCreateWorktree((v) => !v)}
            theme={theme}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setMaxRounds((r) => (r >= 6 ? 1 : r + 1))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Số vòng tranh luận: {maxRounds}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setMaxReviewCycles((c) => (c >= 4 ? 0 : c + 1))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Số chu kỳ đánh giá: {maxReviewCycles}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setMaxConcurrentTasks((n) => (n >= 8 ? 1 : n + 1))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              {scalingMode === "auto" ? "Số luồng cố định (không dùng): " : "Số tác vụ song song: "}
              {maxConcurrentTasks}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setScalingMode((m) => (m === "auto" ? "fixed" : "auto"))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Mở rộng: {scalingMode === "auto" ? "Tự động" : "Cố định"}
            </Text>
          </Pressable>
          {scalingMode === "auto" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setMaxAutoConcurrency((n) => (n >= 16 ? 1 : n + 1))}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                Giới hạn tự động: {maxAutoConcurrency}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => setSpecMode((m) => (m === "embedded" ? "off" : "embedded"))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Chế độ đặc tả: {specMode === "embedded" ? "Nhúng" : "Tắt"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityHint={speedModeHint(speedMode, planFlow, verificationMode)}
            onPress={() => setSpeedMode((m) => (m === "fast" ? "standard" : "fast"))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: speedMode === "fast" ? theme.colors.accent : theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text
              style={{
                color: speedMode === "fast" ? theme.colors.accentForeground : theme.colors.foreground,
                fontSize: smSize,
              }}
            >
              {SPEED_MODE_LABEL}: {SPEED_MODE_OPTIONS.find((o) => o.value === speedMode)?.label}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityHint={planFlowHint(planFlow, specMode)}
            onPress={() => setPlanFlow((m) => (m === "staged" ? "classic" : "staged"))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              {PLAN_FLOW_LABEL}: {PLAN_FLOW_OPTIONS.find((o) => o.value === planFlow)?.label}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityHint="Chứng minh các thuộc tính đã thống nhất trên mô hình của thiết kế bằng AnTT"
            onPress={() => setVerificationMode((m) => (m === "antt" ? "off" : "antt"))}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: verificationMode === "antt" ? theme.colors.accent : theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text
              style={{
                color: verificationMode === "antt" ? theme.colors.accentForeground : theme.colors.foreground,
                fontSize: smSize,
              }}
            >
              Chứng minh hình thức: {verificationMode === "antt" ? "Mô hình AnTT" : "Tắt"}
            </Text>
          </Pressable>
          {verificationMode === "antt" ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const idx = CONFORMANCE_MODES.findIndex((m) => m.value === conformanceMode);
                const next = CONFORMANCE_MODES[(idx + 1) % CONFORMANCE_MODES.length];
                if (next) setConformanceMode(next.value);
              }}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                Độ khớp mã: {CONFORMANCE_MODES.find((m) => m.value === conformanceMode)?.label}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const idx = PERMISSION_MODES.findIndex((m) => m.value === agentPermissionMode);
              const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length];
              if (next) setAgentPermissionMode(next.value);
            }}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Quyền: {currentPermissionLabel}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const idx = TIMEOUT_STEPS.indexOf(approvalTimeoutMinutes);
              setApprovalTimeoutMinutes(TIMEOUT_STEPS[(idx + 1) % TIMEOUT_STEPS.length] ?? 5);
            }}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              Hết giờ chờ phản hồi: {approvalTimeoutMinutes === 0 ? "Tắt" : `${approvalTimeoutMinutes} phút`}
            </Text>
          </Pressable>
          {approvalTimeoutMinutes > 0 ? (
            <>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setOnPlanTimeout((v) => (v === "auto_approve" ? "cancel" : "auto_approve"))
                }
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  Hết giờ duyệt kế hoạch: {onPlanTimeout === "auto_approve" ? "Tự động thực thi" : "Hủy"}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setOnFinalTimeout((v) =>
                    v === "auto_approve" ? "keep_waiting" : "auto_approve",
                  )
                }
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  Hết giờ duyệt kết quả: {onFinalTimeout === "auto_approve" ? "Tự động hoàn thành" : "Tiếp tục chờ"}
                </Text>
              </Pressable>
            </>
          ) : null}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {speedModeHint(speedMode, planFlow, verificationMode)}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {planFlowHint(planFlow, specMode)}
        </Text>

        {roleSuggestions.length > 0 ? (
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Sparkles" size={14} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
                  Mô hình đề xuất (từ CLI cục bộ)
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={applyAllSuggestions}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: 11,
                    fontWeight: "700",
                  }}
                >
                  Áp dụng tất cả gợi ý
                </Text>
              </Pressable>
            </View>

            <View style={{ gap: 4 }}>
              {roleSuggestions.map((s) => {
                const applied = currentValueForRole(s.role) === s.providerId;
                const roleLabel = ROLE_LABELS[s.role];
                return (
                  <Pressable
                    key={s.role}
                    accessibilityRole="button"
                    onPress={() => applySuggestion(s)}
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 5,
                      borderRadius: 6,
                      backgroundColor: applied ? theme.colors.surface2 : theme.colors.surface1,
                      borderWidth: 1,
                      borderColor: applied ? theme.colors.accent : theme.colors.border,
                    }}
                  >
                    <View style={{ flexShrink: 1, gap: 1 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                        <Text style={{ fontWeight: "700" }}>{roleLabel}:</Text> {s.label}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                        {s.reason}
                      </Text>
                    </View>
                    <Text
                      style={{
                        color: applied ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "600",
                      }}
                    >
                      {applied ? "Đã áp dụng" : "Dùng"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ProviderPicker
            label="Người đề xuất"
            value={proposerProvider}
            options={providerPickerOptions}
            onChange={setProposerProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Người phản biện"
            value={criticProvider}
            options={providerPickerOptions}
            onChange={setCriticProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Người tổng hợp"
            value={synthesizerProvider}
            options={providerPickerOptions}
            onChange={setSynthesizerProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Người thực thi"
            value={executorProvider}
            options={providerPickerOptions}
            onChange={setExecutorProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Người đánh giá"
            value={reviewerProvider}
            options={providerPickerOptions}
            onChange={setReviewerProvider}
            theme={theme}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <TogglePill
            label="Bộ nhớ: hindsight + graphify"
            value={memoryEnabledEffective}
            onPress={() => setMemoryOverride((prev) => !(prev ?? memoryEnabledEffective))}
            theme={theme}
          />
        </View>
      </View>

      <View
        style={{
          padding: 12,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
          Giới hạn quét tài liệu (theo lượt chạy)
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <View style={{ flexGrow: 1, minWidth: 140, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Số tệp tối đa (5–100)
            </Text>
            <TextInput
              value={docMaxFilesText}
              onChangeText={(text) => {
                setDocMaxFilesText(text);
                const res = validateDocLimitField("docMaxFiles", text);
                setDocLimitErrors((cur) => ({
                  ...cur,
                  docMaxFiles: res.valid ? undefined : res.error,
                }));
              }}
              placeholder="25"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: docLimitErrors.docMaxFiles
                  ? theme.colors.statusDanger
                  : theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                fontSize: smSize,
              }}
            />
            {docLimitErrors.docMaxFiles ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                {docLimitErrors.docMaxFiles}
              </Text>
            ) : null}
          </View>

          <View style={{ flexGrow: 1, minWidth: 160, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Ký tự tối đa / tệp (1000–40000)
            </Text>
            <TextInput
              value={docMaxCharsPerFileText}
              onChangeText={(text) => {
                setDocMaxCharsPerFileText(text);
                const res = validateDocLimitField("docMaxCharsPerFile", text);
                setDocLimitErrors((cur) => ({
                  ...cur,
                  docMaxCharsPerFile: res.valid ? undefined : res.error,
                }));
              }}
              placeholder="12000"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: docLimitErrors.docMaxCharsPerFile
                  ? theme.colors.statusDanger
                  : theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                fontSize: smSize,
              }}
            />
            {docLimitErrors.docMaxCharsPerFile ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                {docLimitErrors.docMaxCharsPerFile}
              </Text>
            ) : null}
          </View>

          <View style={{ flexGrow: 1, minWidth: 160, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Tổng ký tự tối đa (5000–150000)
            </Text>
            <TextInput
              value={docTotalMaxCharsText}
              onChangeText={(text) => {
                setDocTotalMaxCharsText(text);
                const res = validateDocLimitField("docTotalMaxChars", text);
                setDocLimitErrors((cur) => ({
                  ...cur,
                  docTotalMaxChars: res.valid ? undefined : res.error,
                }));
              }}
              placeholder="60000"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: docLimitErrors.docTotalMaxChars
                  ? theme.colors.statusDanger
                  : theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                fontSize: smSize,
              }}
            />
            {docLimitErrors.docTotalMaxChars ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                {docLimitErrors.docTotalMaxChars}
              </Text>
            ) : null}
          </View>
        </View>
      </View>

      {previewDocs ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
            Tài liệu xem trước ({previewDocs.docs.length} nguồn · {previewDocs.totalChars} ký tự)
          </Text>
          {previewDocs.docs.slice(0, 10).map((d) => (
            <Text
              key={d.id}
              style={{
                color: d.error ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                fontSize: smSize,
              }}
            >
              • [{d.sourceType}] {d.label} ({d.error ? d.error : `${d.sizeChars} ký tự`})
            </Text>
          ))}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, paddingBottom: 12 }}>
        <Pressable
          accessibilityRole="button"
          disabled={scanTargets.length === 0 || !docValidation.valid || scanMutation.isPending}
          onPress={() => scanMutation.mutate()}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            opacity:
              scanTargets.length === 0 || !docValidation.valid || scanMutation.isPending
                ? 0.5
                : 1,
          }}
        >
          <Icon name="FileText" size={15} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
            {scanMutation.isPending ? "Đang quét tài liệu..." : "Xem trước tài liệu"}
          </Text>
        </Pressable>

        {isTemplateMode ? (
          <>
            <Pressable
              accessibilityRole="button"
              disabled={!canSubmit}
              onPress={() => submitMutation.mutate("save")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
                opacity: !canSubmit ? 0.5 : 1,
              }}
            >
              <Icon name="Save" size={15} color={theme.colors.foreground} />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: baseSize,
                  fontWeight: "600",
                }}
              >
                {pendingAction === "save" ? "Đang lưu..." : "Lưu thay đổi"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={!canSubmit}
              onPress={() => submitMutation.mutate("rerun")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 16,
                paddingVertical: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
                opacity: !canSubmit ? 0.5 : 1,
              }}
            >
              <Icon name="RotateCcw" size={15} color={theme.colors.accentForeground} />
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: baseSize,
                  fontWeight: "700",
                }}
              >
                {pendingAction === "rerun" ? "Đang chạy lại..." : "Lưu & chạy lại"}
              </Text>
            </Pressable>
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            disabled={!canSubmit}
            onPress={() => submitMutation.mutate("create")}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 16,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: !canSubmit ? 0.5 : 1,
            }}
          >
            <Icon name="Play" size={15} color={theme.colors.accentForeground} />
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: baseSize,
                fontWeight: "700",
              }}
            >
              {pendingAction === "create" ? "Đang bắt đầu..." : "Bắt đầu lượt tranh luận"}
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}
