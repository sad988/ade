import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import {
  useProject,
  useProjects,
  useRpc,
  useSettings,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  type AgentPermissionMode,
  createRunRpc,
  type DocSourceItem,
  firstExecutionTarget,
  listProvidersRpc,
  type RunConfig,
  scanDocsRpc,
  type SpecMode,
  type SpecSeed,
  updateRunRpc,
  type WorkspaceTargetInput,
} from "../../shared/contracts";
import { adeSettings } from "../../shared/settings";
import {
  buildMergedMemoryConfig,
  buildSpecSubmission,
  type DocLimitErrors,
  isTerminalRunStatus,
  reconcileTargetsAndPrimary,
  validateAllDocLimits,
  validateDocLimitField,
} from "../lib/ade-helpers";
import { WorkspacePicker } from "./WorkspacePicker";

export interface NewRunFormProps extends PluginHostProps {
  defaultWorkspaceId?: string;
  templateRun?: AdeRun | null;
  specSeed?: SpecSeed | null;
  onCreated: (run: AdeRun) => void;
  onUpdated?: (run: AdeRun) => void;
  onCancel?: () => void;
}

const TIMEOUT_STEPS = [0, 1, 5, 10, 15, 30, 60, 120];
const PERMISSION_MODES: { value: AgentPermissionMode; label: string }[] = [
  { value: "autonomous", label: "Autonomous" },
  { value: "guarded", label: "Guarded" },
  { value: "provider_default", label: "Provider Default" },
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
  agentPermissionMode: AgentPermissionMode;
  memoryOverride: boolean | null;
}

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
      agentPermissionMode: "autonomous",
      memoryOverride: null,
    };
  }

  const reconciled = reconcileTargetsAndPrimary(
    templateRun.targets,
    templateRun.primaryWorkspaceId,
  );

  return {
    title: templateRun.title,
    goal: templateRun.goal,
    selectedTargets: reconciled.targets,
    primaryWorkspaceId: reconciled.primaryWorkspaceId,
    knowledgeText: templateRun.knowledgePaths.join("\n"),
    urlsText: templateRun.referenceUrls.join("\n"),
    specTitle: specSeed?.title ?? templateRun.spec?.title ?? "",
    specMarkdown: specSeed?.markdown ?? templateRun.spec?.markdown ?? "",
    maxRounds: templateRun.config.maxDebateRounds,
    maxReviewCycles: templateRun.config.maxReviewCycles,
    requirePlanApproval: templateRun.config.requirePlanApproval,
    requireFinalApproval: templateRun.config.requireFinalApproval,
    approvalTimeoutMinutes: templateRun.config.approvalTimeoutMinutes ?? 5,
    onPlanTimeout: templateRun.config.onPlanTimeout ?? "auto_approve",
    onFinalTimeout: templateRun.config.onFinalTimeout ?? "auto_approve",
    autoCreateWorktree: templateRun.config.autoCreateWorktree,
    proposerProvider: templateRun.config.proposerProvider,
    criticProvider: templateRun.config.criticProvider,
    synthesizerProvider: templateRun.config.synthesizerProvider,
    executorProvider: templateRun.config.executorProvider,
    reviewerProvider: templateRun.config.reviewerProvider,
    docMaxFilesText: String(templateRun.config.docMaxFiles ?? 25),
    docMaxCharsPerFileText: String(templateRun.config.docMaxCharsPerFile ?? 12000),
    docTotalMaxCharsText: String(templateRun.config.docTotalMaxChars ?? 60000),
    maxConcurrentTasks: templateRun.config.maxConcurrentTasks ?? 3,
    scalingMode: templateRun.config.scalingMode ?? "fixed",
    maxAutoConcurrency: templateRun.config.maxAutoConcurrency ?? 6,
    specMode: templateRun.config.specMode ?? "embedded",
    agentPermissionMode: templateRun.config.agentPermissionMode ?? "autonomous",
    memoryOverride: templateRun.config.memory?.enabled ?? null,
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
  templateRun,
  specSeed,
  onCreated,
  onUpdated,
  onCancel,
}: NewRunFormProps) {
  const toast = useToast();
  const settingsState = useSettings(adeSettings);
  const projectRefs = useProjects({ hosts: [host.id] });
  const defaultWorkspaceSnap = useWorkspace(defaultWorkspaceId ?? "", (w) => ({
    workspaceId: w.id,
    cwd: w.directory,
    name: w.title ?? w.name,
    projectName: w.projectDisplayName,
    isGit: w.projectKind === "git",
  }));

  const fetchProviders = useRpc(listProvidersRpc);
  const scanDocs = useRpc(scanDocsRpc);
  const createRun = useRpc(createRunRpc);
  const updateRun = useRpc(updateRunRpc);

  const providersQuery = useQuery({
    queryKey: ["ade", "providers", host.id],
    queryFn: () => fetchProviders({}),
  });

  const isTemplateMode = Boolean(templateRun);
  const isTemplateEditable = Boolean(templateRun && isTerminalRunStatus(templateRun.status));

  const initial = buildInitialFormValues(templateRun, specSeed);

  const [title, setTitle] = useState(initial.title);
  const [goal, setGoal] = useState(initial.goal);
  const [selectedTargets, setSelectedTargets] = useState<WorkspaceTargetInput[]>(
    initial.selectedTargets,
  );
  const [primaryWorkspaceId, setPrimaryWorkspaceId] = useState<string | undefined>(
    initial.primaryWorkspaceId,
  );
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
  const [agentPermissionMode, setAgentPermissionMode] = useState<AgentPermissionMode>(
    initial.agentPermissionMode,
  );
  const [memoryOverride, setMemoryOverride] = useState<boolean | null>(initial.memoryOverride);
  const [previewDocs, setPreviewDocs] = useState<{ docs: DocSourceItem[]; totalChars: number } | null>(
    null,
  );
  const [initializedFromSettings, setInitializedFromSettings] = useState(Boolean(templateRun));
  const [pendingAction, setPendingAction] = useState<"save" | "rerun" | "create" | null>(null);

  useEffect(() => {
    if (templateRun) return;
    if (defaultWorkspaceSnap && selectedTargets.length === 0) {
      setSelectedTargets([{ ...defaultWorkspaceSnap, targetRole: "full" }]);
      setPrimaryWorkspaceId(defaultWorkspaceSnap.workspaceId);
    }
  }, [templateRun, defaultWorkspaceSnap, selectedTargets.length]);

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
      setAgentPermissionMode(s.agentPermissionMode);
      setMemoryOverride(null);
      if (s.knowledgePaths.length > 0) {
        setKnowledgeText(s.knowledgePaths.join("\n"));
      }
      setInitializedFromSettings(true);
    }
  }, [templateRun, settingsState, initializedFromSettings]);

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

  const hasFullTarget = Boolean(firstExecutionTarget(selectedTargets));

  const scanMutation = useMutation({
    mutationFn: () => {
      if (!docValidation.valid) {
        setDocLimitErrors(docValidation.errors);
        throw new Error("Fix invalid documentation scan limits before scanning.");
      }
      return scanDocs({
        targets: selectedTargets,
        knowledgePaths: knowledgeList,
        referenceUrls: urlList,
        docMaxFiles: docValidation.values.docMaxFiles,
        docMaxCharsPerFile: docValidation.values.docMaxCharsPerFile,
        docTotalMaxChars: docValidation.values.docTotalMaxChars,
      });
    },
    onSuccess: (res) => {
      setPreviewDocs(res);
      toast.show(`Found ${res.docs.length} docs (${res.totalChars} chars)`, { variant: "info" });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const submitMutation = useMutation({
    mutationFn: async (action: "save" | "rerun" | "create") => {
      if (!docValidation.valid) {
        setDocLimitErrors(docValidation.errors);
        throw new Error("Fix invalid documentation scan limits before submitting.");
      }

      if ((action === "save" || action === "rerun") && (!templateRun || !isTerminalRunStatus(templateRun.status))) {
        throw new Error("Only completed, failed, or canceled runs can be edited or rerun.");
      }

      setPendingAction(action);
      const reconciled = reconcileTargetsAndPrimary(selectedTargets, primaryWorkspaceId);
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
        agentPermissionMode,
        ...(memoryConfig !== undefined ? { memory: memoryConfig } : {}),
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

      const res = await createRun({
        title: title.trim() || undefined,
        goal: goal.trim(),
        targets: reconciled.targets,
        knowledgePaths: knowledgeList,
        referenceUrls: urlList,
        primaryWorkspaceId: reconciled.primaryWorkspaceId,
        ...(action === "rerun" && templateRun ? { sourceRunId: templateRun.id } : {}),
        ...(specSubmission.specSeed ? { specSeed: specSubmission.specSeed } : {}),
        configOverrides,
      });
      return { action, run: res.run };
    },
    onSuccess: ({ action, run }) => {
      setPendingAction(null);
      if (action === "save") {
        toast.show(`Updated ADE run: ${run.title}`, { variant: "success" });
        (onUpdated ?? onCreated)(run);
      } else {
        toast.show(`Started ADE run: ${run.title}`, { variant: "success" });
        onCreated(run);
      }
    },
    onError: (err) => {
      setPendingAction(null);
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const providerPickerOptions = [
    { id: "auto", label: "Auto (Diverse Providers)" },
    ...(providersQuery.data?.providers.map((p) => ({ id: p.id, label: p.label })) ?? []),
  ];

  const memoryEnabledEffective =
    memoryOverride ??
    (settingsState.status === "ready" ? settingsState.values.memoryEnabled : false);

  const baseSize = theme.fontSize?.base ?? 14;
  const smSize = theme.fontSize?.sm ?? 12;
  const lgSize = theme.fontSize?.lg ?? 16;

  const heading = isTemplateMode ? "Edit / Rerun Debate Run" : "New Autonomous Debate Run";
  const canSubmit =
    Boolean(goal.trim()) &&
    selectedTargets.length > 0 &&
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
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>Cancel</Text>
            </Pressable>
          ) : null}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          {templateRun
            ? `Editing template from "${templateRun.title}" (${templateRun.id}). Save changes patches stored inputs/spec without starting agents; Save & rerun starts a linked run.`
            : "Agents read workspace & central docs, debate the plan across rounds, execute in isolated worktrees, and pause at semi-auto approval gates."}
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
            Run "{templateRun.title}" is currently "{templateRun.status}". Only completed, failed,
            or canceled runs can be edited.
          </Text>
        </View>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Run Title (optional)
        </Text>
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder="e.g. Implement auth sync across memory & ade"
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
          Goal & Requirements *
        </Text>
        <TextInput
          value={goal}
          onChangeText={setGoal}
          multiline
          numberOfLines={4}
          placeholder="Describe what the agents should analyze, debate, implement, and verify..."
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

      <WorkspacePicker
        host={host}
        theme={theme}
        selectedTargets={selectedTargets}
        primaryWorkspaceId={primaryWorkspaceId}
        onChange={({ targets, primaryWorkspaceId: nextPrimary }) => {
          setSelectedTargets(targets);
          setPrimaryWorkspaceId(nextPrimary);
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
            Specification Seed / Spec Document (optional)
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Provide an initial specification or edit the run spec. Leaving markdown empty keeps spec
            unset (null).
          </Text>
        </View>
        <TextInput
          value={specTitle}
          onChangeText={setSpecTitle}
          placeholder="Spec title (optional)"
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
          placeholder="# Specification&#10;- Requirements, invariants, acceptance criteria..."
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
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Knowledge Base / Central Docs Paths
        </Text>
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
          placeholder="/Users/.../memory (one path per line)"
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
          Reference URLs (optional)
        </Text>
        <TextInput
          value={urlsText}
          onChangeText={setUrlsText}
          multiline
          placeholder="https://... (one URL per line)"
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
          Debate Loop, Execution & Semi-Auto Gates
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <TogglePill
            label="Approve Plan Before Exec"
            value={requirePlanApproval}
            onPress={() => setRequirePlanApproval((v) => !v)}
            theme={theme}
          />
          <TogglePill
            label="Final Review Gate"
            value={requireFinalApproval}
            onPress={() => setRequireFinalApproval((v) => !v)}
            theme={theme}
          />
          <TogglePill
            label="Git Worktree Isolation"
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
              Debate Rounds: {maxRounds}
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
              Review Cycles: {maxReviewCycles}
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
              {scalingMode === "auto" ? "Fixed pool (unused): " : "Concurrency: "}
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
              Scaling: {scalingMode === "auto" ? "Auto" : "Fixed"}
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
                Auto cap: {maxAutoConcurrency}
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
              Spec Mode: {specMode === "embedded" ? "Embedded" : "Off"}
            </Text>
          </Pressable>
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
              Permissions: {currentPermissionLabel}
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
              No-Reply Timeout: {approvalTimeoutMinutes === 0 ? "Off" : `${approvalTimeoutMinutes}m`}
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
                  Plan Timeout: {onPlanTimeout === "auto_approve" ? "Auto-Execute" : "Cancel"}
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
                  Final Timeout: {onFinalTimeout === "auto_approve" ? "Auto-Complete" : "Keep Waiting"}
                </Text>
              </Pressable>
            </>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ProviderPicker
            label="Proposer"
            value={proposerProvider}
            options={providerPickerOptions}
            onChange={setProposerProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Critic"
            value={criticProvider}
            options={providerPickerOptions}
            onChange={setCriticProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Synthesizer"
            value={synthesizerProvider}
            options={providerPickerOptions}
            onChange={setSynthesizerProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Executor"
            value={executorProvider}
            options={providerPickerOptions}
            onChange={setExecutorProvider}
            theme={theme}
          />
          <ProviderPicker
            label="Reviewer"
            value={reviewerProvider}
            options={providerPickerOptions}
            onChange={setReviewerProvider}
            theme={theme}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <TogglePill
            label="Memory: hindsight + graphify"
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
          Documentation Scan Limits (Per-Run)
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
          <View style={{ flexGrow: 1, minWidth: 140, gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              Max Files (5–100)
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
              Max Chars / File (1000–40000)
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
              Total Max Chars (5000–150000)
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
            Previewed Docs ({previewDocs.docs.length} sources · {previewDocs.totalChars} chars)
          </Text>
          {previewDocs.docs.slice(0, 10).map((d) => (
            <Text
              key={d.id}
              style={{
                color: d.error ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                fontSize: smSize,
              }}
            >
              • [{d.sourceType}] {d.label} ({d.error ? d.error : `${d.sizeChars} chars`})
            </Text>
          ))}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10, paddingBottom: 12 }}>
        <Pressable
          accessibilityRole="button"
          disabled={selectedTargets.length === 0 || !docValidation.valid || scanMutation.isPending}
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
              selectedTargets.length === 0 || !docValidation.valid || scanMutation.isPending
                ? 0.5
                : 1,
          }}
        >
          <Icon name="FileText" size={15} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
            {scanMutation.isPending ? "Scanning Docs..." : "Preview Docs"}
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
                {pendingAction === "save" ? "Saving..." : "Save changes"}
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
                {pendingAction === "rerun" ? "Starting rerun..." : "Save & rerun"}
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
              {pendingAction === "create" ? "Starting..." : "Start Debate Run"}
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}
