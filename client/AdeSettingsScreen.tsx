import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { listProvidersRpc } from "../shared/contracts";
import { type AdeSettings, adeSettings, adeSettingsSchema } from "../shared/settings";
import { StatusBadge, type BadgeTone } from "./components/StatusBadge";
import { spacing } from "./lib/ui-tokens";
import {
  type DocLimitErrors,
  graphifyPathMappingsToText,
  PLAN_FLOW_LABEL,
  PLAN_FLOW_OPTIONS,
  planFlowHint,
  parseGraphifyPathMappingsText,
  SPEED_MODE_LABEL,
  SPEED_MODE_OPTIONS,
  speedModeHint,
  validateAllDocLimits,
  validateDocLimitField,
} from "./lib/ade-helpers";
import { QualityGatesSection } from "./components/QualityGatesPanel";

type FormalTextKey =
  | "anttBinaryPath"
  | "anttCoreBinaryPath"
  | "anttLibPath"
  | "anttSkillPath"
  | "formalDir"
  | "allowedAxioms"
  | "allowedNativeExtensions";

const FORMAL_TEXT_KEYS: FormalTextKey[] = [
  "anttBinaryPath",
  "anttCoreBinaryPath",
  "anttLibPath",
  "anttSkillPath",
  "formalDir",
  "allowedAxioms",
  "allowedNativeExtensions",
];

function formalTextFrom(values: AdeSettings): Record<FormalTextKey, string> {
  return {
    anttBinaryPath: values.anttBinaryPath,
    anttCoreBinaryPath: values.anttCoreBinaryPath,
    anttLibPath: values.anttLibPath,
    anttSkillPath: values.anttSkillPath,
    formalDir: values.formalDir,
    allowedAxioms: values.allowedAxioms.join(", "),
    allowedNativeExtensions: values.allowedNativeExtensions.join(", "),
  };
}

const splitList = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

const PERMISSION_MODE_BADGE: Record<
  AdeSettings["agentPermissionMode"],
  { label: string; tone: BadgeTone }
> = {
  autonomous: { label: "Tự chủ", tone: "accent" },
  guarded: { label: "Có kiểm soát", tone: "warning" },
  provider_default: { label: "Mặc định provider", tone: "neutral" },
};

const GATE_POLICY_BADGE: Record<
  AdeSettings["intakeDefaultGatePolicy"],
  { label: string; tone: BadgeTone }
> = {
  manual: { label: "Cổng: thủ công", tone: "warning" },
  review_plan: { label: "Cổng: duyệt kế hoạch", tone: "accent" },
  auto_if_green: { label: "Cổng: tự động nếu đạt", tone: "success" },
  full_auto: { label: "Cổng: toàn tự động", tone: "success" },
};

const APPROVAL_TIMEOUT_OPTIONS = [
  { label: "Tắt (chờ vô thời hạn)", value: "0" },
  { label: "1 phút", value: "1" },
  { label: "5 phút (mặc định)", value: "5" },
  { label: "10 phút", value: "10" },
  { label: "15 phút", value: "15" },
  { label: "30 phút", value: "30" },
  { label: "60 phút", value: "60" },
  { label: "120 phút", value: "120" },
];

function OverviewRow({
  icon,
  label,
  theme,
  children,
}: {
  icon: string;
  label: string;
  theme: PluginTheme;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.md,
        paddingVertical: spacing.xs,
      }}
    >
      <Icon name={icon} size={14} color={theme.colors.foregroundMuted} />
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: theme.fontSize?.sm ?? 12,
          flex: 1,
        }}
      >
        {label}
      </Text>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: spacing.xs,
          flexShrink: 1,
        }}
      >
        {children}
      </View>
    </View>
  );
}

export function AdeSettingsScreen({ host, theme }: PluginSurfaceProps) {
  const toast = useToast();
  const settingsState = useSettings(adeSettings);
  const fetchProviders = useRpc(listProvidersRpc);

  const providersQuery = useQuery({
    queryKey: ["ade", "providers", host.id],
    queryFn: () => fetchProviders({}),
  });

  const [draft, setDraft] = useState<AdeSettings | null>(null);
  const [knowledgeDraft, setKnowledgeDraft] = useState("");
  const [inboxRootsDraft, setInboxRootsDraft] = useState("");
  const inboxRootsInputRef = useRef<SettingsInputHandle>(null);
  const [hindsightUrlDraft, setHindsightUrlDraft] = useState("");
  const [graphifyUrlDraft, setGraphifyUrlDraft] = useState("");
  const [graphifyMappingsDraft, setGraphifyMappingsDraft] = useState("");
  const [docMaxFilesDraft, setDocMaxFilesDraft] = useState("25");
  const [docMaxCharsPerFileDraft, setDocMaxCharsPerFileDraft] = useState("12000");
  const [docTotalMaxCharsDraft, setDocTotalMaxCharsDraft] = useState("60000");
  const [docErrors, setDocErrors] = useState<DocLimitErrors>({});
  const [resetCounter, setResetCounter] = useState(0);
  const [formalText, setFormalText] = useState<Record<FormalTextKey, string> | null>(null);
  const formalInputRefs = useRef<Partial<Record<FormalTextKey, SettingsInputHandle | null>>>({});

  const knowledgeInputRef = useRef<SettingsInputHandle>(null);
  const hindsightUrlInputRef = useRef<SettingsInputHandle>(null);
  const graphifyUrlInputRef = useRef<SettingsInputHandle>(null);
  const graphifyMappingsInputRef = useRef<SettingsInputHandle>(null);
  const docMaxFilesInputRef = useRef<SettingsInputHandle>(null);
  const docMaxCharsPerFileInputRef = useRef<SettingsInputHandle>(null);
  const docTotalMaxCharsInputRef = useRef<SettingsInputHandle>(null);

  const lastSyncedRevisionRef = useRef<string | null>(null);
  const lastSavedValuesRef = useRef<AdeSettings | null>(null);

  const readyRevision = settingsState.status === "ready" ? settingsState.revision : null;
  const readyValues = settingsState.status === "ready" ? settingsState.values : null;

  useEffect(() => {
    if (!readyRevision || !readyValues) return;
    if (lastSyncedRevisionRef.current === readyRevision) return;

    const prev = lastSavedValuesRef.current;
    lastSyncedRevisionRef.current = readyRevision;
    lastSavedValuesRef.current = readyValues;
    setDraft(readyValues);

    const nextKnowledge = readyValues.knowledgePaths.join(", ");
    if (!prev || prev.knowledgePaths.join(", ") !== nextKnowledge) {
      setKnowledgeDraft(nextKnowledge);
      knowledgeInputRef.current?.replaceText(nextKnowledge);
    }

    const nextInboxRoots = readyValues.inboxProjectRoots.join(", ");
    if (!prev || prev.inboxProjectRoots.join(", ") !== nextInboxRoots) {
      setInboxRootsDraft(nextInboxRoots);
      inboxRootsInputRef.current?.replaceText(nextInboxRoots);
    }

    if (!prev || prev.hindsightUrl !== readyValues.hindsightUrl) {
      setHindsightUrlDraft(readyValues.hindsightUrl);
      hindsightUrlInputRef.current?.replaceText(readyValues.hindsightUrl);
    }

    if (!prev || prev.graphifyUrl !== readyValues.graphifyUrl) {
      setGraphifyUrlDraft(readyValues.graphifyUrl);
      graphifyUrlInputRef.current?.replaceText(readyValues.graphifyUrl);
    }

    const nextMappings = graphifyPathMappingsToText(readyValues.graphifyPathMappings);
    const prevMappings = prev ? graphifyPathMappingsToText(prev.graphifyPathMappings) : null;
    if (prevMappings !== nextMappings) {
      setGraphifyMappingsDraft(nextMappings);
      graphifyMappingsInputRef.current?.replaceText(nextMappings);
    }

    const nextFormal = formalTextFrom(readyValues);
    const prevFormal = prev ? formalTextFrom(prev) : null;
    setFormalText((cur) => {
      const merged = { ...(cur ?? nextFormal) };
      for (const key of FORMAL_TEXT_KEYS) {
        if (!prevFormal || prevFormal[key] !== nextFormal[key]) {
          merged[key] = nextFormal[key];
          formalInputRefs.current[key]?.replaceText(nextFormal[key]);
        }
      }
      return merged;
    });

    if (!prev || prev.docMaxFiles !== readyValues.docMaxFiles) {
      const next = String(readyValues.docMaxFiles);
      setDocMaxFilesDraft(next);
      docMaxFilesInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docMaxFiles: undefined }));
    }

    if (!prev || prev.docMaxCharsPerFile !== readyValues.docMaxCharsPerFile) {
      const next = String(readyValues.docMaxCharsPerFile);
      setDocMaxCharsPerFileDraft(next);
      docMaxCharsPerFileInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docMaxCharsPerFile: undefined }));
    }

    if (!prev || prev.docTotalMaxChars !== readyValues.docTotalMaxChars) {
      const next = String(readyValues.docTotalMaxChars);
      setDocTotalMaxCharsDraft(next);
      docTotalMaxCharsInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docTotalMaxChars: undefined }));
    }
  }, [readyRevision, readyValues]);

  if (settingsState.status === "loading" || !draft) {
    return <Loading />;
  }

  if (settingsState.status === "error" || settingsState.status === "invalid") {
    return (
      <View style={{ padding: 16, gap: 10 }}>
        <Text style={{ color: theme.colors.statusDanger }}>
          Lỗi cài đặt: {settingsState.error}
        </Text>
        <SettingsAction
          label="Đặt lại cài đặt"
          actionLabel="Khôi phục mặc định"
          onPress={() => void settingsState.reset()}
        />
      </View>
    );
  }

  const baseProviderOptions = [
    { label: "Tự động (đa dạng nhà cung cấp)", value: "auto" },
    ...(providersQuery.data?.providers.map((p) => ({
      label: p.label,
      value: p.id,
    })) ?? []),
  ];

  const optionsWithCurrent = (current: string) => {
    if (current === "auto" || baseProviderOptions.some((o) => o.value === current)) {
      return baseProviderOptions;
    }
    return [...baseProviderOptions, { label: current, value: current }];
  };

  const timeoutValue = String(draft.approvalTimeoutMinutes);
  const timeoutOptions = APPROVAL_TIMEOUT_OPTIONS.some((o) => o.value === timeoutValue)
    ? APPROVAL_TIMEOUT_OPTIONS
    : [...APPROVAL_TIMEOUT_OPTIONS, { label: `${draft.approvalTimeoutMinutes} phút`, value: timeoutValue }];

  const inputScopeKey = `${settingsState.revision}-${resetCounter}`;

  const saveAll = async (next: AdeSettings, successMessage = "Đã lưu cài đặt ADE") => {
    const ok = await settingsState.save(next, settingsState.revision);
    if (ok) {
      toast.show(successMessage, { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
  };

  const handleSaveDocLimits = async () => {
    const result = validateAllDocLimits({
      docMaxFiles: docMaxFilesDraft,
      docMaxCharsPerFile: docMaxCharsPerFileDraft,
      docTotalMaxChars: docTotalMaxCharsDraft,
    });
    setDocErrors(result.errors);
    if (!result.valid) {
      toast.error("Hãy sửa các giới hạn quét tài liệu không hợp lệ trước khi lưu.");
      return;
    }
    const next: AdeSettings = {
      ...draft,
      ...result.values,
    };
    setDraft(next);
    await saveAll(next, "Đã lưu giới hạn quét tài liệu");
  };

  const handleReset = async () => {
    const ok = await settingsState.reset();
    if (ok) {
      const defaults = adeSettingsSchema.parse({});
      lastSavedValuesRef.current = defaults;
      setDraft(defaults);

      const nextKnowledge = defaults.knowledgePaths.join(", ");
      setKnowledgeDraft(nextKnowledge);
      setInboxRootsDraft("");
      inboxRootsInputRef.current?.replaceText("");
      setHindsightUrlDraft(defaults.hindsightUrl);
      setGraphifyUrlDraft(defaults.graphifyUrl);
      setGraphifyMappingsDraft(graphifyPathMappingsToText(defaults.graphifyPathMappings));
      setDocMaxFilesDraft(String(defaults.docMaxFiles));
      setDocMaxCharsPerFileDraft(String(defaults.docMaxCharsPerFile));
      setDocTotalMaxCharsDraft(String(defaults.docTotalMaxChars));
      setDocErrors({});
      setFormalText(formalTextFrom(defaults));
      setResetCounter((c) => c + 1);

      knowledgeInputRef.current?.replaceText(nextKnowledge);
      hindsightUrlInputRef.current?.replaceText(defaults.hindsightUrl);
      graphifyUrlInputRef.current?.replaceText(defaults.graphifyUrl);
      graphifyMappingsInputRef.current?.replaceText(
        graphifyPathMappingsToText(defaults.graphifyPathMappings),
      );
      docMaxFilesInputRef.current?.replaceText(String(defaults.docMaxFiles));
      docMaxCharsPerFileInputRef.current?.replaceText(String(defaults.docMaxCharsPerFile));
      docTotalMaxCharsInputRef.current?.replaceText(String(defaults.docTotalMaxChars));

      toast.show("Đã khôi phục cài đặt ADE về mặc định", { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
  };

  const providerCount = providersQuery.data?.providers.length;
  const memoryIntegrationCount =
    (draft.hindsightEnabled ? 1 : 0) + (draft.graphifyEnabled ? 1 : 0);
  const conformanceShort =
    draft.conformanceMode === "property_tests"
      ? "kiểm thử thuộc tính"
      : draft.conformanceMode === "differential"
        ? "kiểm thử vi sai"
        : "đánh giá";
  const graphifyMappingsParsed = parseGraphifyPathMappingsText(graphifyMappingsDraft);

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title="Tổng quan cấu hình">
        <SettingsCard>
          <OverviewRow icon="ShieldCheck" label="Cổng duyệt an toàn" theme={theme}>
            <StatusBadge
              label={`Kế hoạch: ${draft.requirePlanApproval ? "bật" : "tắt"}`}
              tone={draft.requirePlanApproval ? "accent" : "neutral"}
              theme={theme}
            />
            <StatusBadge
              label={`Kết quả: ${draft.requireFinalApproval ? "bật" : "tắt"}`}
              tone={draft.requireFinalApproval ? "accent" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="Layers" label="Chế độ liên tục" theme={theme}>
            <StatusBadge
              label={`Tối đa ${draft.maxActiveRuns} chạy`}
              tone="neutral"
              theme={theme}
            />
            <StatusBadge
              label={
                draft.deliveryMode === "commit" ? "Commit tại máy" : "Để chưa commit"
              }
              tone={draft.deliveryMode === "commit" ? "accent" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="MessagesSquare" label="Tranh luận & đặc tả" theme={theme}>
            <StatusBadge
              label={`${draft.defaultMaxDebateRounds} vòng · ${draft.defaultMaxReviewCycles} đánh giá`}
              tone="neutral"
              theme={theme}
            />
            <StatusBadge
              label={
                draft.defaultScalingMode === "auto"
                  ? `Tự động ≤${draft.defaultMaxAutoConcurrency}`
                  : `Cố định ${draft.defaultMaxConcurrentTasks}`
              }
              tone="accent"
              theme={theme}
            />
            <StatusBadge
              label={draft.specMode === "embedded" ? "Đặc tả nhúng" : "Đặc tả tắt"}
              tone={draft.specMode === "embedded" ? "accent" : "neutral"}
              theme={theme}
            />
            <StatusBadge
              label={draft.defaultSpeedMode === "fast" ? "Chạy nhanh" : "Chạy chuẩn"}
              tone={draft.defaultSpeedMode === "fast" ? "accent" : "neutral"}
              theme={theme}
            />
            <StatusBadge
              label={draft.defaultPlanFlow === "staged" ? "Kế hoạch theo chặng" : "Kế hoạch một khối"}
              tone={draft.defaultPlanFlow === "staged" ? "accent" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="BadgeCheck" label="Kiểm chứng AnTT" theme={theme}>
            <StatusBadge
              label={
                draft.verificationMode === "antt"
                  ? `AnTT · ${conformanceShort}`
                  : "Tắt"
              }
              tone={draft.verificationMode === "antt" ? "accent" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="Brain" label="Bộ nhớ & đồ thị" theme={theme}>
            <StatusBadge
              label={
                draft.memoryEnabled
                  ? `Bật · ${memoryIntegrationCount}/2 tích hợp`
                  : "Tắt"
              }
              tone={draft.memoryEnabled ? "success" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="Bot" label="Nhà cung cấp" theme={theme}>
            <StatusBadge
              label={
                providerCount === undefined
                  ? "Đang tải…"
                  : `${providerCount} nhà cung cấp`
              }
              tone={providerCount ? "accent" : "neutral"}
              theme={theme}
            />
          </OverviewRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Tự chủ & cổng duyệt an toàn"
        trailing={
          <View style={{ flexDirection: "row", gap: spacing.xs }}>
            <StatusBadge
              label={PERMISSION_MODE_BADGE[draft.agentPermissionMode].label}
              tone={PERMISSION_MODE_BADGE[draft.agentPermissionMode].tone}
              theme={theme}
            />
            <StatusBadge
              label={`${(draft.requirePlanApproval ? 1 : 0) + (draft.requireFinalApproval ? 1 : 0)}/2 cổng`}
              tone={draft.requirePlanApproval && draft.requireFinalApproval ? "neutral" : "warning"}
              theme={theme}
            />
          </View>
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="Duyệt kế hoạch trước khi thực thi"
            hint="Tạm dừng khi vòng tranh luận đạt đồng thuận để bạn kiểm tra các tác vụ trước khi worktree bị chỉnh sửa."
            value={draft.requirePlanApproval}
            onValueChange={(requirePlanApproval) => {
              const next = { ...draft, requirePlanApproval };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Cổng duyệt cuối trước khi hoàn tất"
            hint="Tạm dừng sau khi thực thi và đánh giá mã để bạn xem diff trước khi đánh dấu hoàn tất."
            value={draft.requireFinalApproval}
            onValueChange={(requireFinalApproval) => {
              const next = { ...draft, requireFinalApproval };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Thời gian chờ phản hồi (bán tự động)"
            hint="Nếu bạn không phản hồi tại cổng duyệt trong khoảng thời gian này, ADE sẽ áp dụng cách xử lý khi hết thời gian chờ bên dưới."
            value={timeoutValue}
            options={timeoutOptions}
            onValueChange={(val) => {
              const next = { ...draft, approvalTimeoutMinutes: Number(val) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Khi cổng duyệt kế hoạch hết thời gian chờ"
            value={draft.onPlanTimeout}
            options={[
              { label: "Tự động duyệt & bắt đầu thực thi", value: "auto_approve" },
              { label: "Hủy lượt chạy", value: "cancel" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                onPlanTimeout: val as AdeSettings["onPlanTimeout"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Khi cổng duyệt cuối hết thời gian chờ"
            value={draft.onFinalTimeout}
            options={[
              { label: "Tự động hoàn tất (giữ nguyên worktree)", value: "auto_approve" },
              { label: "Tiếp tục chờ vô thời hạn", value: "keep_waiting" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                onFinalTimeout: val as AdeSettings["onFinalTimeout"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Cô lập tác vụ git trong worktree"
            hint="Tạo một git worktree Paseo riêng cho mỗi tác vụ khi nhắm tới kho git."
            value={draft.autoCreateWorktree}
            onValueChange={(autoCreateWorktree) => {
              const next = { ...draft, autoCreateWorktree };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chế độ quyền của agent"
            hint="Tự chủ: ưu tiên chế độ chạy không cần giám sát cho người thực thi và chỉ tự động duyệt các yêu cầu công cụ trong phạm vi, không phá hủy; các lệnh phá hủy vẫn bị chặn."
            value={draft.agentPermissionMode}
            options={[
              { label: "Tự chủ (không giám sát + tự động duyệt trong phạm vi)", value: "autonomous" },
              { label: "Có kiểm soát (duyệt thủ công, chặn lệnh phá hủy)", value: "guarded" },
              { label: "Mặc định nhà cung cấp (giữ thiết lập của nhà cung cấp)", value: "provider_default" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                agentPermissionMode: val as AdeSettings["agentPermissionMode"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Tự động duyệt quyền công cụ an toàn"
            hint="Khi bật chế độ tự chủ, tự động duyệt các yêu cầu kind='tool' trong phạm vi và không phá hủy; các mẫu lệnh phá hủy vẫn bị từ chối khi bật bảo vệ."
            value={draft.autoApprovePermissions}
            onValueChange={(autoApprovePermissions) => {
              const next = { ...draft, autoApprovePermissions };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Chặn lệnh phá hủy (bán tự động)"
            hint="Tự động từ chối các mẫu lệnh shell nguy hiểm (vd. rm -rf /, git push --force) trên các agent ADE."
            value={draft.autoGuardPermissions}
            onValueChange={(autoGuardPermissions) => {
              const next = { ...draft, autoGuardPermissions };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Chế độ liên tục (Hàng đợi & tiếp nhận)"
        trailing={
          <View style={{ flexDirection: "row", gap: spacing.xs }}>
            <StatusBadge
              label={`≤${draft.maxActiveRuns} chạy song song`}
              tone="neutral"
              theme={theme}
            />
            <StatusBadge
              label={GATE_POLICY_BADGE[draft.intakeDefaultGatePolicy].label}
              tone={GATE_POLICY_BADGE[draft.intakeDefaultGatePolicy].tone}
              theme={theme}
            />
          </View>
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Số lượt chạy đồng thời"
            hint="Số lượt chạy ADE được chạy đồng thời (mặc định 6, tối đa 8) — đây là 'hàng chạy' của hàng đợi, không phải số tác vụ bên trong một lượt chạy; số tác vụ song song trong một lượt chạy do 'Mức trần tự động mở rộng' giới hạn. Các lượt chạy khác chờ trong hàng đợi; lượt chạy đang dừng ở cổng duyệt không chiếm chỗ."
            value={String(draft.maxActiveRuns)}
            options={["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({ label: n, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxActiveRuns: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chế độ duyệt cho công việc trong hàng đợi"
            hint="Áp dụng cho Thêm nhanh, công cụ agent ade_submit_job và các tệp inbox không tự đặt chế độ duyệt."
            value={draft.intakeDefaultGatePolicy}
            options={[
              { label: "Thủ công (duyệt kế hoạch và kết quả)", value: "manual" },
              { label: "Duyệt kế hoạch (kết quả tự động duyệt khi đạt)", value: "review_plan" },
              { label: "Tự động nếu đạt (không có cổng duyệt kế hoạch)", value: "auto_if_green" },
              { label: "Tự động hoàn toàn (không có cổng duyệt)", value: "full_auto" },
            ]}
            onValueChange={(v) => {
              const next = { ...draft, intakeDefaultGatePolicy: v as AdeSettings["intakeDefaultGatePolicy"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chế độ duyệt tự động nhất cho việc từ agent, file và inbox"
            hint="Công việc do agent gửi (ade_submit_job, ade_import_jobs), nhập từ file hay thả vào inbox không được tự động hơn mức này; yêu cầu cao hơn bị hạ xuống và ghi vào nhật ký. Thêm nhanh trong giao diện không bị giới hạn."
            value={draft.intakeMaxGatePolicy}
            options={[
              { label: "Thủ công", value: "manual" },
              { label: "Duyệt kế hoạch (khuyên dùng)", value: "review_plan" },
              { label: "Tự động nếu đạt", value: "auto_if_green" },
              { label: "Tự động hoàn toàn (không giới hạn)", value: "full_auto" },
            ]}
            onValueChange={(v) => {
              const next = { ...draft, intakeMaxGatePolicy: v as AdeSettings["intakeMaxGatePolicy"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Tạm dừng hàng đợi sau nhiều lần thất bại liên tiếp"
            hint="Ngắt mạch: ngừng khởi chạy công việc mới khi có chừng này lượt chạy thất bại liên tiếp (nhà cung cấp gặp sự cố, cấu hình sai)."
            value={String(draft.pauseQueueAfterFailures)}
            options={["0", "2", "3", "5", "10"].map((n) => ({ label: n === "0" ? "Không bao giờ" : `${n} lần thất bại`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, pauseQueueAfterFailures: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Tiếp tục lượt chạy bị gián đoạn"
            hint="Sau khi daemon/plugin khởi động lại, lượt chạy tiếp tục từ giai đoạn đang dở. Bỏ qua sau chừng này lần khởi động lại của cùng một lượt chạy."
            value={String(draft.maxResumeAttempts)}
            options={["0", "1", "3", "5", "10"].map((n) => ({ label: n === "0" ? "Không tiếp tục (đánh dấu thất bại)" : `Tối đa ${n} lần`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxResumeAttempts: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Công cụ ade_submit_job cho mọi agent"
            hint="Cho phép mọi agent Paseo đưa công việc vào hàng đợi của ADE (và kiểm tra bằng ade_job_status). Các agent của chính ADE không bao giờ có công cụ này."
            value={draft.submitToolScope === "all_agents"}
            onValueChange={(on) => {
              const next = { ...draft, submitToolScope: (on ? "all_agents" : "off") as AdeSettings["submitToolScope"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Theo dõi thư mục inbox của dự án"
            hint="Đưa vào hàng đợi các tệp Markdown được thả vào <project>/.ade/inbox/ của mọi dự án Paseo (thêm .ade/ vào .gitignore)."
            value={draft.inboxFolderEnabled}
            onValueChange={(inboxFolderEnabled) => {
              const next = { ...draft, inboxFolderEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chu kỳ quét inbox"
            value={String(draft.inboxPollSeconds)}
            options={["10", "30", "60", "300", "900"].map((n) => ({ label: Number(n) < 60 ? `${n} giây` : `${Number(n) / 60} phút`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, inboxPollSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`inboxRoots-${inputScopeKey}`}
            ref={inboxRootsInputRef}
            label="Thư mục gốc inbox bổ sung"
            hint="Các thư mục cần theo dõi ngoài dự án Paseo, phân tách bằng dấu phẩy (công việc vẫn phải thuộc về một dự án Paseo)."
            initialValue={inboxRootsDraft}
            onChangeText={setInboxRootsDraft}
            placeholder="/path/to/project"
          />
          <SettingsAction
            label="Lưu thư mục gốc inbox"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu thư mục gốc"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, inboxProjectRoots: splitList(inboxRootsDraft) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Lưu trữ worktree của lượt chạy đã xong sau"
            hint="Mỗi giờ quét các worktree do ADE tạo của lượt chạy đã xong. Lưu trữ có thể làm mất thay đổi chưa commit: chỉ bật nếu kết quả đã được commit hoặc merge trước thời điểm đó. Lần lưu trữ thất bại sẽ được thử lại ở lượt quét sau."
            value={String(draft.autoArchiveWorktreesDays)}
            options={["0", "3", "7", "14", "30"].map((n) => ({ label: n === "0" ? "Không bao giờ (lưu trữ thủ công)" : `${n} ngày`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, autoArchiveWorktreesDays: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Commit & tóm tắt"
        trailing={
          <View style={{ flexDirection: "row", gap: spacing.xs }}>
            <StatusBadge
              label={draft.deliveryMode === "commit" ? "Commit tại máy" : "Nhánh ade/*"}
              tone={draft.deliveryMode === "commit" ? "accent" : "neutral"}
              theme={theme}
            />
            <StatusBadge
              label={draft.dailyDigestHour >= 0 ? `Digest ${draft.dailyDigestHour}:00` : "Digest tắt"}
              tone="neutral"
              theme={theme}
            />
          </View>
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Lượt chạy đã hoàn tất"
            hint='Chỉ áp dụng cho worktree do ADE tạo trên nhánh ade/*. Commit được tạo tại máy, đặt tên theo kiểu Conventional Commits ("feat: …", "fix: …", "chore: …"; loại lấy từ công việc, từ mẫu của nó, hoặc được đoán). ADE không bao giờ push: việc push và merge do bạn quyết định.'
            value={draft.deliveryMode}
            options={[
              { label: "Commit tại máy trên nhánh ADE (mặc định)", value: "commit" },
              { label: "Để thay đổi chưa commit", value: "branch" },
            ]}
            onValueChange={(v) => {
              const next = { ...draft, deliveryMode: v as AdeSettings["deliveryMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Hoãn tự động duyệt khi xung đột tệp"
            hint="Cổng duyệt cuối dù đạt vẫn chờ bạn khi một lượt chạy ADE khác trong dự án đã thay đổi cùng các tệp."
            value={draft.blockAutoApproveOnConflicts}
            onValueChange={(blockAutoApproveOnConflicts) => {
              const next = { ...draft, blockAutoApproveOnConflicts };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Bản tóm tắt hằng ngày (digest)"
            hint="Một thông báo mỗi ngày về các lượt chạy: hoàn tất, thất bại, đang chạy, đang chờ và chờ duyệt."
            value={String(draft.dailyDigestHour)}
            options={[{ label: "Tắt", value: "-1" }, ...["8", "12", "17", "18", "20"].map((h) => ({ label: `Lúc ${h}:00`, value: h }))].concat(
              ["-1", "8", "12", "17", "18", "20"].includes(String(draft.dailyDigestHour))
                ? []
                : [{ label: `Lúc ${draft.dailyDigestHour}:00`, value: String(draft.dailyDigestHour) }],
            )}
            onValueChange={(v) => {
              const next = { ...draft, dailyDigestHour: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Tranh luận, đặc tả & kiểm chứng"
        trailing={
          <View style={{ flexDirection: "row", gap: spacing.xs }}>
            <StatusBadge
              label={`${draft.defaultMaxDebateRounds} vòng · ${draft.defaultMaxReviewCycles} đánh giá`}
              tone="neutral"
              theme={theme}
            />
            <StatusBadge
              label={draft.specMode === "embedded" ? "Đặc tả nhúng" : "Đặc tả tắt"}
              tone={draft.specMode === "embedded" ? "accent" : "neutral"}
              theme={theme}
            />
          </View>
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Số vòng tranh luận tối đa mặc định"
            hint="Số vòng giữa người đề xuất và người phản biện trước khi người tổng hợp hợp nhất kết quả (1–6)."
            value={String(draft.defaultMaxDebateRounds)}
            options={["1", "2", "3", "4", "5", "6"].map((n) => ({
              label: `${n} vòng`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxDebateRounds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Số chu kỳ đánh giá mặc định"
            hint="Số lần sửa tối đa giữa người thực thi và người đánh giá cho mỗi tác vụ (0–4)."
            value={String(draft.defaultMaxReviewCycles)}
            options={["0", "1", "2", "3", "4"].map((n) => ({
              label: `${n} chu kỳ`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxReviewCycles: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Số tác vụ đồng thời tối đa mặc định"
            hint="Giới hạn số worker chạy song song khi thực thi tác vụ (1–8)."
            value={String(draft.defaultMaxConcurrentTasks)}
            options={["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({
              label: `${n} tác vụ song song`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxConcurrentTasks: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chế độ mở rộng mặc định"
            hint="Tự động: mở rộng nhóm worker cho mọi tác vụ có thể chạy song song (trong giới hạn mức trần tự động); Cố định: dùng số tác vụ đồng thời tối đa."
            value={draft.defaultScalingMode}
            options={[
              { label: "Tự động mở rộng theo việc song song", value: "auto" },
              { label: "Cố định kích thước nhóm", value: "fixed" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, defaultScalingMode: val as AdeSettings["defaultScalingMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Mức trần tự động mở rộng"
            hint="Giới hạn trên số tác vụ song song khi chế độ mở rộng là Tự động (1–16)."
            value={String(draft.defaultMaxAutoConcurrency)}
            options={Array.from({ length: 16 }, (_, i) => String(i + 1)).map((n) => ({
              label: `Tối đa ${n} tác vụ`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxAutoConcurrency: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Chế độ quy trình theo đặc tả"
            hint="Nhúng: tạo SpecDocument có cấu trúc từ tranh luận và áp dụng xuyên suốt quá trình thực thi và đánh giá."
            value={draft.specMode}
            options={[
              { label: "Nhúng (tạo & áp dụng SpecDocument)", value: "embedded" },
              { label: "Tắt (chỉ kế hoạch tác vụ)", value: "off" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, specMode: val as AdeSettings["specMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label={SPEED_MODE_LABEL}
            hint={speedModeHint(draft.defaultSpeedMode, draft.defaultPlanFlow, draft.verificationMode)}
            value={draft.defaultSpeedMode}
            options={SPEED_MODE_OPTIONS}
            onValueChange={(val) => {
              const next = { ...draft, defaultSpeedMode: val as AdeSettings["defaultSpeedMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label={PLAN_FLOW_LABEL}
            hint={planFlowHint(draft.defaultPlanFlow, draft.specMode)}
            value={draft.defaultPlanFlow}
            options={PLAN_FLOW_OPTIONS}
            onValueChange={(val) => {
              const next = { ...draft, defaultPlanFlow: val as AdeSettings["defaultPlanFlow"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Kiểm chứng hình thức (AnTT)"
        trailing={
          <StatusBadge
            label={
              draft.verificationMode === "antt"
                ? `AnTT · ${conformanceShort}`
                : "Tắt"
            }
            tone={draft.verificationMode === "antt" ? "accent" : "neutral"}
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Kiểm chứng hình thức"
            hint="AnTT chứng minh các thuộc tính đã thống nhất trên một mô hình nhỏ của thiết kế (không phải chính mã nguồn); mã được gắn với mô hình qua đánh giá và kiểm thử. Cần các tệp thực thi antt và antt-core."
            value={draft.verificationMode}
            options={[
              { label: "Tắt", value: "off" },
              { label: "Chứng minh mô hình AnTT", value: "antt" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, verificationMode: val as AdeSettings["verificationMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Mức kiểm tra mã khớp mô hình"
            hint="Chỉ đánh giá: người đánh giá LLM so sánh mã với mô hình. Kiểm thử thuộc tính: ADE chạy các kiểm thử thuộc tính của tác vụ. Kiểm thử vi sai: so sánh thêm đầu ra của mã với dạng chuẩn của mô hình (antt nf)."
            value={draft.conformanceMode}
            options={[
              { label: "Chỉ đánh giá", value: "review" },
              { label: "Kiểm thử thuộc tính (mặc định)", value: "property_tests" },
              { label: "Kiểm thử vi sai", value: "differential" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, conformanceMode: val as AdeSettings["conformanceMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Số lần thử chứng minh tối đa"
            hint="Số lượt của agent chứng minh trước khi tác vụ hình thức thất bại (mỗi lần thử đều qua cổng kiểm tra chứng minh của ADE)."
            value={String(draft.maxProofAttempts)}
            options={["1", "2", "3", "4", "5", "6"].map((n) => ({ label: `${n} lần thử`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxProofAttempts: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Cổng đặc tả AnTT (Spec.antt)"
            hint="Sau khi thống nhất, một agent chỉ-đọc (chế độ plan) viết các thuộc tính đã duyệt thành khai báo AnTT có lỗ hổng trong module Spec; ADE kiểm tra với --allow-holes, ghim chữ ký và bắt buộc mọi định lý nằm trong <lib>.Spec trước cổng duyệt kế hoạch. Cần provider có chế độ plan."
            value={draft.formalSpecGate}
            onValueChange={(formalSpecGate) => {
              const next = { ...draft, formalSpecGate };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Thời gian chờ kiểm tra AnTT"
            value={String(draft.anttCheckTimeoutSeconds)}
            options={Array.from(new Set(["60", "300", "600", "1200", "3600", String(draft.anttCheckTimeoutSeconds)])).map((n) => ({
              label: `${Math.round(Number(n) / 60) || 1} phút`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, anttCheckTimeoutSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Thời gian chờ lệnh kiểm tra khớp mô hình"
            value={String(draft.conformanceTimeoutSeconds)}
            options={Array.from(new Set(["60", "300", "600", "1800", String(draft.conformanceTimeoutSeconds)])).map((n) => ({
              label: `${Math.round(Number(n) / 60) || 1} phút`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, conformanceTimeoutSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Kiểm tra lại bằng kernel đã chứng minh tại cổng duyệt cuối"
            hint="Chạy lại toàn bộ bước kiểm tra với bộ nhớ đệm trống và để antt-core (kernel đã chứng minh) kiểm tra lại mọi định lý."
            value={draft.finalKernelRecheck}
            onValueChange={(finalKernelRecheck) => {
              const next = { ...draft, finalKernelRecheck };
              setDraft(next);
              void saveAll(next);
            }}
          />
          {(
            [
              ["anttBinaryPath", "Tệp thực thi antt", "Đường dẫn tới tệp thực thi antt (hoặc tên có trong PATH).", "antt"],
              ["anttCoreBinaryPath", "Tệp thực thi antt-core", "Đường dẫn tới antt-core (trình kiểm tra lại bằng kernel đã chứng minh).", "antt-core"],
              ["anttLibPath", "Thư viện chuẩn AnTT", "Thư mục ANTT/lib (sao chép bằng cp -rL); gắn thành std và native.", "/path/to/antt/lib"],
              ["anttSkillPath", "Tệp skill AnTT", "SKILL.md tùy chọn, đưa cho agent chứng minh làm tài liệu tham khảo (rattle/skills/antt/SKILL.md).", "/path/to/skills/antt/SKILL.md"],
              ["formalDir", "Thư mục mô hình hình thức", "Tương đối so với workspace chính (hoặc đường dẫn tuyệt đối).", "formal"],
              ["allowedAxioms", "Tiên đề được phép", "Tên đầy đủ, phân tách bằng dấu phẩy, vd. Prim.Axiom.lem. Để trống = không có.", ""],
              ["allowedNativeExtensions", "Phần mở rộng native", "Phân tách bằng dấu phẩy; omega và grind cần nat.", "nat"],
            ] as const
          ).map(([key, label, hint, placeholder]) => (
            <SettingsInput
              key={`${key}-${inputScopeKey}`}
              ref={(handle) => {
                formalInputRefs.current[key] = handle;
              }}
              label={label}
              hint={hint}
              initialValue={formalText?.[key] ?? ""}
              onChangeText={(text) => setFormalText((cur) => ({ ...(cur ?? formalTextFrom(draft)), [key]: text }))}
              placeholder={placeholder}
            />
          ))}
          <SettingsAction
            label="Lưu đường dẫn & danh sách AnTT"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu"}
            disabled={settingsState.saving || !formalText}
            onPress={() => {
              if (!formalText) return;
              const next: AdeSettings = {
                ...draft,
                anttBinaryPath: formalText.anttBinaryPath.trim() || "antt",
                anttCoreBinaryPath: formalText.anttCoreBinaryPath.trim() || "antt-core",
                anttLibPath: formalText.anttLibPath.trim(),
                anttSkillPath: formalText.anttSkillPath.trim(),
                formalDir: formalText.formalDir.trim() || "formal",
                allowedAxioms: splitList(formalText.allowedAxioms),
                allowedNativeExtensions: splitList(formalText.allowedNativeExtensions),
              };
              setDraft(next);
              void saveAll(next, "Đã lưu cài đặt AnTT");
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <QualityGatesSection
        hostId={host.id}
        draft={draft}
        saving={settingsState.saving}
        theme={theme}
        onChange={(next) => {
          setDraft(next);
          void saveAll(next);
        }}
      />

      <SettingsSection
        title="Quét tài liệu"
        trailing={
          <StatusBadge
            label={`${draft.docMaxFiles} tệp · ${Math.round(draft.docTotalMaxChars / 1000)}k ký tự`}
            tone="neutral"
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`docMaxFiles-${inputScopeKey}`}
            ref={docMaxFilesInputRef}
            label="Số tệp tối đa mỗi lần quét"
            hint="Số nguyên từ 5 đến 100 (mặc định 25)."
            error={docErrors.docMaxFiles ?? null}
            initialValue={docMaxFilesDraft}
            onChangeText={(text) => {
              setDocMaxFilesDraft(text);
              const res = validateDocLimitField("docMaxFiles", text);
              setDocErrors((cur) => ({ ...cur, docMaxFiles: res.valid ? undefined : res.error }));
            }}
            placeholder="25"
          />
          <SettingsInput
            key={`docMaxCharsPerFile-${inputScopeKey}`}
            ref={docMaxCharsPerFileInputRef}
            label="Số ký tự tối đa mỗi tệp"
            hint="Số nguyên từ 1000 đến 40000 (mặc định 12000)."
            error={docErrors.docMaxCharsPerFile ?? null}
            initialValue={docMaxCharsPerFileDraft}
            onChangeText={(text) => {
              setDocMaxCharsPerFileDraft(text);
              const res = validateDocLimitField("docMaxCharsPerFile", text);
              setDocErrors((cur) => ({
                ...cur,
                docMaxCharsPerFile: res.valid ? undefined : res.error,
              }));
            }}
            placeholder="12000"
          />
          <SettingsInput
            key={`docTotalMaxChars-${inputScopeKey}`}
            ref={docTotalMaxCharsInputRef}
            label="Tổng số ký tự tối đa mỗi lần quét"
            hint="Số nguyên từ 5000 đến 150000 (mặc định 60000)."
            error={docErrors.docTotalMaxChars ?? null}
            initialValue={docTotalMaxCharsDraft}
            onChangeText={(text) => {
              setDocTotalMaxCharsDraft(text);
              const res = validateDocLimitField("docTotalMaxChars", text);
              setDocErrors((cur) => ({
                ...cur,
                docTotalMaxChars: res.valid ? undefined : res.error,
              }));
            }}
            placeholder="60000"
          />
          <SettingsAction
            label="Lưu giới hạn quét tài liệu"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu giới hạn"}
            disabled={settingsState.saving}
            onPress={() => void handleSaveDocLimits()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Nhà cung cấp mặc định theo vai trò"
        trailing={
          <StatusBadge
            label={
              providerCount === undefined
                ? "Đang tải…"
                : `${providerCount} nhà cung cấp`
            }
            tone={providerCount ? "accent" : "neutral"}
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Người đề xuất (kiến trúc sư chính)"
            value={draft.proposerProvider}
            options={optionsWithCurrent(draft.proposerProvider)}
            onValueChange={(proposerProvider) => {
              const next = { ...draft, proposerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Người phản biện (chất vấn)"
            value={draft.criticProvider}
            options={optionsWithCurrent(draft.criticProvider)}
            onValueChange={(criticProvider) => {
              const next = { ...draft, criticProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Người tổng hợp (hợp nhất)"
            hint="Dùng khi người đề xuất và người phản biện đi hết các vòng mà không đạt đồng thuận."
            value={draft.synthesizerProvider}
            options={optionsWithCurrent(draft.synthesizerProvider)}
            onValueChange={(synthesizerProvider) => {
              const next = { ...draft, synthesizerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Người thực thi (triển khai)"
            value={draft.executorProvider}
            options={optionsWithCurrent(draft.executorProvider)}
            onValueChange={(executorProvider) => {
              const next = { ...draft, executorProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Người đánh giá (kiểm chứng)"
            value={draft.reviewerProvider}
            options={optionsWithCurrent(draft.reviewerProvider)}
            onValueChange={(reviewerProvider) => {
              const next = { ...draft, reviewerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsAction
            label="Nhà cung cấp đã phát hiện"
            hint={
              providersQuery.isFetching
                ? "Đang làm mới các nhà cung cấp đã bật từ daemon của máy chủ…"
                : `Có ${providersQuery.data?.providers.length ?? 0} tùy chọn nhà cung cấp/mô hình`
            }
            actionLabel={providersQuery.isFetching ? "Đang làm mới…" : "Làm mới nhà cung cấp"}
            disabled={providersQuery.isFetching}
            onPress={() => void providersQuery.refetch()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Dự phòng khi hết hạn mức (quota)"
        trailing={
          <StatusBadge
            label={draft.quotaFallbackEnabled ? `Bật · tối đa ${draft.maxModelFallbacks} lần đổi` : "Tắt"}
            tone={draft.quotaFallbackEnabled ? "success" : "neutral"}
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="Tự động chuyển sang model khác khi hết hạn mức"
            hint="Khi nhà cung cấp báo hết quota/rate limit, ADE thử lại lượt đó của agent trên model phù hợp khác cho cùng vai trò (ưu tiên nhà cung cấp khác), kèm ghi chú bàn giao cho agent mới. Lỗi tràn context (context length) không được coi là hết hạn mức."
            value={draft.quotaFallbackEnabled}
            onValueChange={(quotaFallbackEnabled) => {
              const next = { ...draft, quotaFallbackEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Số lần đổi model tối đa mỗi lượt của agent"
            hint="Giới hạn số lần đổi model cho một lượt của agent (0–5, mặc định 3). Hết ngân sách đổi thì ADE chờ thời gian reset (tối đa 10 phút) hoặc báo lỗi rõ ràng nếu không còn model nào khả dụng."
            value={String(draft.maxModelFallbacks)}
            options={["0", "1", "2", "3", "4", "5"].map((n) => ({
              label: `${n} lần`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, maxModelFallbacks: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Thời gian chờ model sau khi hết hạn mức"
            hint="Số phút một model bị coi là hết hạn mức khi nhà cung cấp không nêu giờ reset (1–240, mặc định 30). Danh sách model hết hạn mức chỉ giữ trong bộ nhớ và mất khi daemon khởi động lại."
            value={String(draft.quotaCooldownMinutes)}
            options={Array.from(new Set(["1", "5", "15", "30", "60", "120", "240", String(draft.quotaCooldownMinutes)])).map((n) => ({
              label: `${n} phút`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, quotaCooldownMinutes: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Bộ nhớ & đồ thị tri thức (hindsight + graphify)"
        trailing={
          <StatusBadge
            label={
              draft.memoryEnabled
                ? `Bật · ${memoryIntegrationCount}/2 tích hợp`
                : "Tắt"
            }
            tone={draft.memoryEnabled ? "success" : "neutral"}
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsSwitch
            label="Bật tích hợp bộ nhớ"
            hint="Gắn máy chủ MCP hindsight (chỉ đọc) và graphify vào các agent ADE, đồng thời đưa bộ nhớ truy hồi được vào ngữ cảnh tranh luận."
            value={draft.memoryEnabled}
            onValueChange={(memoryEnabled) => {
              const next = { ...draft, memoryEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Bộ nhớ Hindsight (chỉ đọc)"
            hint="Gọi hindsight recall trước khi tranh luận. ADE không ghi vào Hindsight; ghi nhớ lâu dài đi qua mem promote."
            value={draft.hindsightEnabled}
            onValueChange={(hindsightEnabled) => {
              const next = { ...draft, hindsightEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`hindsightUrl-${inputScopeKey}`}
            ref={hindsightUrlInputRef}
            label="Hindsight MCP URL"
            hint="Endpoint MCP Streamable-HTTP cho bộ nhớ hindsight."
            initialValue={hindsightUrlDraft}
            onChangeText={setHindsightUrlDraft}
            placeholder="http://localhost:8888/mcp/memory/"
          />
          <SettingsAction
            label="Lưu URL hindsight"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu URL"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, hindsightUrl: hindsightUrlDraft.trim() };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Ngân hàng Hindsight"
            hint="Mặc định 'Theo dự án': mỗi dự án dùng ngân hàng riêng suy từ thư mục gốc (cùng bank với phiên tương tác). Chọn 'Chung' để mọi dự án dùng URL trên, tách biệt bằng thẻ project:<id>."
            value={draft.hindsightBankMode}
            options={[
              { label: "Theo dự án (mặc định)", value: "per_project" },
              { label: "Chung cho mọi dự án", value: "shared" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                hindsightBankMode: val === "shared" ? ("shared" as const) : ("per_project" as const),
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Đồ thị tri thức Graphify"
            hint="Gắn máy chủ MCP graphify để agent có thể truy vấn đồ thị mã/tài liệu."
            value={draft.graphifyEnabled}
            onValueChange={(graphifyEnabled) => {
              const next = { ...draft, graphifyEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`graphifyUrl-${inputScopeKey}`}
            ref={graphifyUrlInputRef}
            label="Graphify MCP URL"
            hint="Endpoint MCP cho graphify (Streamable HTTP; URL tuỳ chỉnh đuôi /sse vẫn dùng SSE)."
            initialValue={graphifyUrlDraft}
            onChangeText={setGraphifyUrlDraft}
            placeholder="http://localhost:8889/mcp"
          />
          <SettingsAction
            label="Lưu URL graphify"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu URL"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, graphifyUrl: graphifyUrlDraft.trim() };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`graphifyMappings-${inputScopeKey}`}
            ref={graphifyMappingsInputRef}
            label="Ánh xạ đường dẫn Graphify (host → phía server)"
            hint="Mỗi cặp 'đường-dẫn-host=đường-dẫn-phía-server', cách nhau bởi dấu phẩy. Graphify server chạy trong container và nhìn thấy thư mục dự án trên host dưới một mount point khác; dùng để đổi thư mục gốc dự án (vd. ~/projects/TCI_CLM) sang đường dẫn phía server (vd. /workspace/TCI_CLM) khi gợi ý project_path cho agent."
            initialValue={graphifyMappingsDraft}
            onChangeText={setGraphifyMappingsDraft}
            placeholder="~/projects=/workspace"
          />
          <SettingsAction
            label="Lưu ánh xạ đường dẫn graphify"
            hint={
              graphifyMappingsParsed.invalid.length > 0
                ? `${graphifyMappingsParsed.invalid.length} mục không đúng dạng 'host=server' — sửa trước khi lưu`
                : undefined
            }
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu ánh xạ"}
            disabled={settingsState.saving}
            onPress={() => {
              const { mappings, invalid } = graphifyMappingsParsed;
              if (invalid.length > 0) {
                toast.error(`Chưa lưu: ${invalid.length} mục ánh xạ không đúng dạng 'host=server': ${invalid.slice(0, 3).join(", ")}`);
                return;
              }
              const next = { ...draft, graphifyPathMappings: mappings };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Phạm vi bộ nhớ"
            hint="Những vai trò ADE được gắn máy chủ MCP hindsight/graphify."
            value={draft.memoryScope}
            options={[
              { label: "Mọi vai trò (tranh luận + thực thi)", value: "all_roles" },
              { label: "Chỉ vai trò tranh luận (đề xuất/phản biện/tổng hợp)", value: "debate_only" },
              { label: "Chỉ vai trò thực thi (người thực thi/người đánh giá)", value: "execution_only" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                memoryScope: val as AdeSettings["memoryScope"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Đường dẫn tri thức chung"
        trailing={
          <StatusBadge
            label={`${draft.knowledgePaths.length} đường dẫn`}
            tone={draft.knowledgePaths.length > 0 ? "accent" : "neutral"}
            theme={theme}
          />
        }
      >
        <SettingsCard>
          <SettingsInput
            key={`knowledgePaths-${inputScopeKey}`}
            ref={knowledgeInputRef}
            label="Thư mục tri thức mặc định"
            hint="Các đường dẫn tuyệt đối, phân tách bằng dấu phẩy (vd. /Users/longnguyen/projects/memory)"
            initialValue={knowledgeDraft}
            onChangeText={setKnowledgeDraft}
            placeholder="/path/to/docs, /path/to/memory"
          />
          <SettingsAction
            label="Lưu đường dẫn tri thức"
            actionLabel={settingsState.saving ? "Đang lưu…" : "Lưu đường dẫn"}
            disabled={settingsState.saving}
            onPress={() => {
              const knowledgePaths = knowledgeDraft
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean);
              const next = { ...draft, knowledgePaths };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Đặt lại"
        trailing={
          <StatusBadge label="Mặc định" tone="neutral" theme={theme} />
        }
      >
        <SettingsCard>
          <SettingsAction
            label="Đặt lại cài đặt ADE"
            hint="Khôi phục mọi cài đặt ở trên (cổng duyệt, quyền, giới hạn tài liệu, nhà cung cấp, bộ nhớ, đường dẫn tri thức) về mặc định."
            actionLabel={settingsState.saving ? "Đang đặt lại…" : "Khôi phục mặc định"}
            disabled={settingsState.saving}
            onPress={() => void handleReset()}
          />
          {settingsState.saveError ? (
            <SettingsRow label="Lỗi khi lưu" error={settingsState.saveError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
