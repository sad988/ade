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
import { StatusBadge } from "./components/StatusBadge";
import { spacing } from "./lib/ui-tokens";
import {
  graphifyPathMappingsToText,
  parseGraphifyPathMappingsText,
} from "./lib/ade-helpers";
import { AutomaticRules } from "./components/AutomaticRules";
import { ModelStats } from "./components/ModelStats";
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
  const [resetCounter, setResetCounter] = useState(0);
  const [formalText, setFormalText] = useState<Record<FormalTextKey, string> | null>(null);
  const formalInputRefs = useRef<Partial<Record<FormalTextKey, SettingsInputHandle | null>>>({});

  const knowledgeInputRef = useRef<SettingsInputHandle>(null);
  const hindsightUrlInputRef = useRef<SettingsInputHandle>(null);
  const graphifyUrlInputRef = useRef<SettingsInputHandle>(null);
  const graphifyMappingsInputRef = useRef<SettingsInputHandle>(null);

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

  const inputScopeKey = `${settingsState.revision}-${resetCounter}`;

  const saveAll = async (next: AdeSettings, successMessage = "Đã lưu cài đặt ADE") => {
    const ok = await settingsState.save(next, settingsState.revision);
    if (ok) {
      toast.show(successMessage, { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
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
      setFormalText(formalTextFrom(defaults));
      setResetCounter((c) => c + 1);

      knowledgeInputRef.current?.replaceText(nextKnowledge);
      hindsightUrlInputRef.current?.replaceText(defaults.hindsightUrl);
      graphifyUrlInputRef.current?.replaceText(defaults.graphifyUrl);
      graphifyMappingsInputRef.current?.replaceText(
        graphifyPathMappingsToText(defaults.graphifyPathMappings),
      );

      toast.show("Đã khôi phục cài đặt ADE về mặc định", { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
  };

  const providerCount = providersQuery.data?.providers.length;
  const graphifyMappingsParsed = parseGraphifyPathMappingsText(graphifyMappingsDraft);

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title="Tổng quan cấu hình">
        <SettingsCard>
          <OverviewRow icon="Layers" label="Chế độ liên tục" theme={theme}>
            <StatusBadge
              label={`Tối đa ${draft.maxActiveRuns} chạy`}
              tone="neutral"
              theme={theme}
            />
          </OverviewRow>
          <OverviewRow icon="BadgeCheck" label="Kiểm chứng AnTT" theme={theme}>
            <StatusBadge
              label={
                draft.verificationMode === "antt"
                  ? "AnTT"
                  : "Tắt"
              }
              tone={draft.verificationMode === "antt" ? "accent" : "neutral"}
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

      <SettingsSection title="ADE tự điều chỉnh theo từng job">
        <SettingsCard>
          <View style={{ padding: spacing.md }}>
            <AutomaticRules theme={theme} />
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Số liệu theo model (chỉ để xem)">
        <SettingsCard>
          <View style={{ padding: spacing.md }}>
            <ModelStats host={host} theme={theme} />
          </View>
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
          </View>
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="Số lượt chạy đồng thời"
            hint="Số lượt chạy ADE được chạy đồng thời (mặc định 6, tối đa 8) — đây là 'hàng chạy' của hàng đợi, không phải số tác vụ bên trong một lượt chạy; số agent trong một lượt chạy do agent phân tích quyết định. Các lượt chạy khác chờ trong hàng đợi; lượt chạy đang chờ bạn trả lời không chiếm chỗ."
            value={String(draft.maxActiveRuns)}
            options={["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({ label: n, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxActiveRuns: Number(v) };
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
        title="Tóm tắt hằng ngày"
        trailing={
          <View style={{ flexDirection: "row", gap: spacing.xs }}>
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
            label="Bản tóm tắt hằng ngày (digest)"
            hint="Một thông báo mỗi ngày về các lượt chạy: hoàn tất, thất bại, đang chạy, đang chờ và chờ bạn trả lời."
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
        title="Kiểm chứng hình thức (AnTT)"
        trailing={
          <StatusBadge
            label={
              draft.verificationMode === "antt"
                ? "AnTT"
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
            hint="AnTT chứng minh các thuộc tính đã thống nhất trên một mô hình nhỏ của thiết kế (không phải chính mã nguồn); mã được gắn với mô hình qua test contract của từng luồng. Cần các tệp thực thi antt và antt-core."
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
            label="Số lần thử chứng minh tối đa"
            hint="Số lượt của agent chứng minh cho mỗi luồng (mỗi lần thử đều qua cổng kiểm tra chứng minh của ADE)."
            value={String(draft.maxProofAttempts)}
            options={["1", "2", "3", "4", "5", "6"].map((n) => ({ label: `${n} lần thử`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxProofAttempts: Number(v) };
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
          <SettingsSwitch
            label="Kiểm tra lại bằng kernel đã chứng minh trước khi hoàn tất"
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
              ["formalDir", "Thư mục mô hình hình thức", "Nằm trong thư mục code của job; mỗi luồng có một mô hình riêng bên trong.", "formal"],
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
        title="Tự cải tiến ADE"
        trailing={<StatusBadge label={draft.autoImprove ? "Bật" : "Tắt"} tone={draft.autoImprove ? "success" : "neutral"} theme={theme} />}
      >
        <SettingsCard>
          <SettingsSwitch
            label="Đọc mỗi job đã xong để cải tiến ADE"
            hint="Một agent chỉ đọc tìm chỗ làm job chậm hoặc sai. Bài học được dùng ngay cho mọi dự án và tự gỡ khi số liệu không tốt lên. Lỗi trong code ADE lặp lại ở 2 job thì ADE tự tạo job sửa, kết quả nằm trên một nhánh ở máy để bạn gộp."
            value={draft.autoImprove}
            onValueChange={(autoImprove) => {
              const next = { ...draft, autoImprove };
              setDraft(next);
              void saveAll(next);
            }}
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
        trailing={<StatusBadge label="Luôn bật" tone="success" theme={theme} />}
      >
        <SettingsCard>
          <SettingsInput
            key={`hindsightUrl-${inputScopeKey}`}
            ref={hindsightUrlInputRef}
            label="Hindsight MCP URL"
            hint="Endpoint MCP Streamable-HTTP. Mỗi dự án dùng ngân hàng riêng trên cùng máy chủ; dự án chưa có thì ADE tạo."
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
            hint="Khôi phục mọi cài đặt ở trên (hàng đợi, AnTT, kiểm tra chất lượng, nhà cung cấp, bộ nhớ, đường dẫn tri thức) về mặc định."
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
