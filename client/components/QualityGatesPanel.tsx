import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  gatesPreflightRpc,
  gatesSessionsListRpc,
  gatesSetupApplyRpc,
  gatesSetupRpc,
  type SetupSession,
  type SetupSessionStatus,
} from "../../shared/contracts";
import type { AdeSettings } from "../../shared/settings";
import { StatusBadge, type BadgeTone } from "./StatusBadge";

type Theme = PluginTheme;

const GATE_TOOL_IDS = ["deslop", "antt", "e2e"] as const;
type GateToolId = (typeof GATE_TOOL_IDS)[number];

const TOOL_LABELS: Record<GateToolId, string> = {
  deslop: "deslop-please",
  antt: "AnTT (chứng minh)",
  e2e: "E2E",
};

const DESLOP_LANG_OPTIONS = [
  { label: "Tự động", value: "auto" },
  { label: "Rust", value: "rust" },
  { label: "TypeScript", value: "typescript" },
  { label: "Go", value: "go" },
  { label: "Python", value: "python" },
  { label: "Swift", value: "swift" },
  { label: "Java", value: "java" },
  { label: "Kotlin", value: "kotlin" },
  { label: "C++", value: "cpp" },
] as const;

const E2E_SOURCE_OPTIONS = [
  { label: "Luôn dùng lệnh trong cài đặt", value: "settings" },
  { label: "Ưu tiên .ade/e2e.json của dự án", value: "manifest" },
] as const;

const STATUS_META: Record<SetupSessionStatus, { label: string; tone: BadgeTone }> = {
  launching: { label: "Đang khởi chạy", tone: "accent" },
  running: { label: "Đang cài đặt", tone: "accent" },
  reported: { label: "Chờ xác nhận", tone: "warning" },
  applied: { label: "Đã áp dụng", tone: "success" },
  failed: { label: "Thất bại", tone: "danger" },
  refused: { label: "Bị từ chối", tone: "neutral" },
};

const PREFLIGHT_TONE: Record<string, BadgeTone> = {
  ok: "success",
  missing: "warning",
  error: "danger",
  skipped: "neutral",
};

/** Parse the e2e command field: a JSON argv array, or a plain command line split on whitespace. */
export function parseE2eCommand(text: string): string[] {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith("[")) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        return parsed as string[];
      }
    } catch {
      // fall through to whitespace split
    }
  }
  return t.split(/\s+/).filter(Boolean);
}

function formatE2eCommand(command: readonly string[]): string {
  return command.length === 0 ? "" : JSON.stringify(command);
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const diff = Date.now() - then;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "vừa xong";
  if (mins < 60) return `${mins} phút trước`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} giờ trước`;
  return `${Math.floor(hours / 24)} ngày trước`;
}

function SessionCard({
  session,
  theme,
  applying,
  onApply,
}: {
  session: SetupSession;
  theme: Theme;
  applying: boolean;
  onApply: () => void;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const meta = STATUS_META[session.status];
  const reportPaths = session.report?.paths ?? [];
  const showApply = session.status === "reported" && reportPaths.length > 0;
  return (
    <View
      style={{
        gap: 6,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <StatusBadge label={meta.label} tone={meta.tone} theme={theme} />
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600", flexShrink: 1 }}>
          {session.projectPath}
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {session.tools.join(", ") || "tất cả"} · {relativeTime(session.updatedAt)}
        {session.provider ? ` · ${session.provider}${session.model ? `/${session.model}` : ""}` : ""}
      </Text>
      {session.error ? (
        <Text style={{ color: theme.colors.statusDanger ?? "#dc2626", fontSize: smSize }}>{session.error}</Text>
      ) : null}
      {reportPaths.length > 0 ? (
        <View style={{ gap: 4 }}>
          {reportPaths.map((p, i) => (
            <View key={`${p.setting}-${i}`} style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <StatusBadge
                label={
                  p.verified && p.inRoots !== false
                    ? "hợp lệ"
                    : p.inRoots === false
                      ? "ngoài vùng cho phép"
                      : "chưa xác minh"
                }
                tone={p.verified && p.inRoots !== false ? "success" : p.inRoots === false ? "warning" : "danger"}
                theme={theme}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }} numberOfLines={1}>
                {p.setting} → {p.path}
                {p.detail ? ` (${p.detail})` : ""}
              </Text>
            </View>
          ))}
          {session.report?.notes ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{session.report.notes}</Text>
          ) : null}
        </View>
      ) : null}
      {showApply ? (
        <SettingsAction
          label="Xác nhận & áp dụng các đường dẫn đã xác minh"
          actionLabel={applying ? "Đang áp dụng…" : "Xác nhận áp dụng"}
          disabled={applying}
          onPress={onApply}
        />
      ) : null}
      {session.audit.length > 0 ? (
        <View style={{ gap: 2, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 6 }}>
          {[...session.audit].reverse().slice(0, 8).map((a, i) => (
            <Text key={i} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }} numberOfLines={2}>
              {a.at.replace("T", " ").slice(0, 16)} · {a.kind}
              {a.verdict ? `/${a.verdict}` : ""} · {a.summary}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function QualityGatesSection({
  hostId,
  draft,
  saving,
  theme,
  onChange,
}: {
  hostId: string;
  draft: AdeSettings;
  saving: boolean;
  theme: Theme;
  onChange: (next: AdeSettings) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchPreflight = useRpc(gatesPreflightRpc);
  const fetchSessions = useRpc(gatesSessionsListRpc);
  const launchSetup = useRpc(gatesSetupRpc);
  const applySetup = useRpc(gatesSetupApplyRpc);

  const [deslopBinDraft, setDeslopBinDraft] = useState(draft.qualityGates.deslop.binaryPath);
  const [e2eCommandDraft, setE2eCommandDraft] = useState(() => formatE2eCommand(draft.qualityGates.e2e.command));
  const [rootsDraft, setRootsDraft] = useState(() => draft.setupAllowedRoots.join(", "));
  const [projectPathDraft, setProjectPathDraft] = useState("");
  const [sandboxHomeDraft, setSandboxHomeDraft] = useState("");
  const [toolPicks, setToolPicks] = useState<Record<GateToolId, boolean>>({ deslop: true, antt: true, e2e: true });
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const deslopBinInputRef = useRef<SettingsInputHandle>(null);
  const e2eInputRef = useRef<SettingsInputHandle>(null);
  const rootsInputRef = useRef<SettingsInputHandle>(null);
  const projectInputRef = useRef<SettingsInputHandle>(null);
  const sandboxInputRef = useRef<SettingsInputHandle>(null);
  const smSize = theme.fontSize?.sm ?? 12;

  const preflight = useMutation({ mutationFn: () => fetchPreflight({}) });
  const sessionsQuery = useQuery({
    queryKey: ["ade", "gates", "sessions", hostId],
    queryFn: () => fetchSessions({}),
    refetchInterval: 5000,
  });
  const launch = useMutation({
    mutationFn: (input: { projectPath: string; tools: string[]; sandboxHome?: string }) => launchSetup(input),
    onSuccess: (res) => {
      toast.show(`Đã khởi chạy agent cài đặt (trạng thái: ${res.session.status})`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["ade", "gates", "sessions", hostId] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });
  const apply = useMutation({
    mutationFn: (sessionId: string) => applySetup({ sessionId }),
    onSuccess: (res) => {
      toast.show(res.applied ? "Đã áp dụng cài đặt" : `Chưa áp dụng: ${res.reason ?? "cần xác nhận"}`, {
        variant: res.applied ? "success" : "warning",
      });
      void queryClient.invalidateQueries({ queryKey: ["ade", "gates", "sessions", hostId] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
    onSettled: () => setApplyingId(null),
  });

  // Keep text drafts in sync when settings change elsewhere (e.g. installer auto-apply).
  useEffect(() => {
    const bin = draft.qualityGates.deslop.binaryPath;
    const e2e = formatE2eCommand(draft.qualityGates.e2e.command);
    const roots = draft.setupAllowedRoots.join(", ");
    setDeslopBinDraft(bin);
    setE2eCommandDraft(e2e);
    setRootsDraft(roots);
    deslopBinInputRef.current?.replaceText(bin);
    e2eInputRef.current?.replaceText(e2e);
    rootsInputRef.current?.replaceText(roots);
  }, [draft.qualityGates.deslop.binaryPath, draft.qualityGates.e2e.command, draft.setupAllowedRoots]);

  const saveDeslopBin = () => {
    const next: AdeSettings = {
      ...draft,
      qualityGates: {
        ...draft.qualityGates,
        deslop: { ...draft.qualityGates.deslop, binaryPath: deslopBinDraft.trim() || "deslop-please" },
      },
    };
    onChange(next);
  };

  const saveE2eCommand = () => {
    const command = parseE2eCommand(e2eCommandDraft);
    const next: AdeSettings = {
      ...draft,
      qualityGates: { ...draft.qualityGates, e2e: { ...draft.qualityGates.e2e, command } },
    };
    onChange(next);
  };

  const saveRoots = () => {
    const next: AdeSettings = {
      ...draft,
      setupAllowedRoots: rootsDraft.split(",").map((r) => r.trim()).filter(Boolean),
    };
    onChange(next);
  };

  const runPreflightAndPick = async () => {
    try {
      const res = await preflight.mutateAsync();
      // Default the tool selection to whatever preflight found missing or erroring.
      const failing = new Set(
        res.checks.filter((c) => c.status === "missing" || c.status === "error").map((c) => c.id),
      );
      setToolPicks({
        deslop: failing.has("deslop"),
        antt: failing.has("antt") || failing.has("antt-core"),
        e2e: failing.has("e2e"),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const launchSelected = () => {
    const projectPath = projectPathDraft.trim();
    if (!projectPath) {
      toast.error("Nhập đường dẫn dự án trước khi khởi chạy agent cài đặt.");
      return;
    }
    const tools = GATE_TOOL_IDS.filter((t) => toolPicks[t]);
    if (tools.length === 0) {
      toast.error("Chọn ít nhất một công cụ để cài đặt.");
      return;
    }
    launch.mutate({
      projectPath,
      tools,
      ...(sandboxHomeDraft.trim() ? { sandboxHome: sandboxHomeDraft.trim() } : {}),
    });
  };

  const sessions = sessionsQuery.data?.sessions ?? [];
  const checks = preflight.data?.checks ?? [];
  const activeSessions = sessions.filter((s) => s.status === "launching" || s.status === "running");

  return (
    <SettingsSection
      title="Cổng chất lượng (quality gates)"
      info={
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          Các cổng kiểm thử đầu ra chạy trong vòng đánh giá. Khi một công cụ còn thiếu, Kiểm tra sẽ liệt kê và bạn có
          thể khởi chạy agent cài đặt — agent chỉ được ghi trong các thư mục gốc cho phép, và mọi đường dẫn nó báo cáo
          đều qua xác minh của ADE trước khi được ghi vào cài đặt.
        </Text>
      }
    >
      <SettingsCard>
        <SettingsSwitch
          label="Cổng deslop-please"
          hint="Không thêm nợ lint mới so với nền của tác vụ."
          value={draft.qualityGates.deslop.enabled}
          onValueChange={(enabled) => {
            const next: AdeSettings = {
              ...draft,
              qualityGates: { ...draft.qualityGates, deslop: { ...draft.qualityGates.deslop, enabled } },
            };
            onChange(next);
          }}
        />
        <SettingsSelect
          label="Ngôn ngữ deslop"
          value={draft.qualityGates.deslop.lang}
          options={DESLOP_LANG_OPTIONS.map((o) => ({ label: o.label, value: o.value }))}
          onValueChange={(lang) => {
            const next: AdeSettings = {
              ...draft,
              qualityGates: {
                ...draft.qualityGates,
                deslop: {
                  ...draft.qualityGates.deslop,
                  lang: lang as AdeSettings["qualityGates"]["deslop"]["lang"],
                },
              },
            };
            onChange(next);
          }}
        />
        <SettingsInput
          ref={deslopBinInputRef}
          label="Đường dẫn deslop-please"
          hint="Tên trong PATH hoặc đường dẫn tuyệt đối (~/… được hỗ trợ)."
          initialValue={draft.qualityGates.deslop.binaryPath}
          placeholder="deslop-please"
          onChangeText={setDeslopBinDraft}
        />
        <SettingsAction
          label="Lưu đường dẫn deslop"
          actionLabel={saving ? "Đang lưu…" : "Lưu"}
          disabled={saving}
          onPress={saveDeslopBin}
        />

        <SettingsSwitch
          label="Cổng e2e"
          hint="Chạy lệnh kiểm thử đầu cuối trong thư mục thực thi của từng tác vụ sau khi đánh giá duyệt."
          value={draft.qualityGates.e2e.enabled}
          onValueChange={(enabled) => {
            const next: AdeSettings = {
              ...draft,
              qualityGates: { ...draft.qualityGates, e2e: { ...draft.qualityGates.e2e, enabled } },
            };
            onChange(next);
          }}
        />
        <SettingsSelect
          label="Nguồn lệnh e2e"
          value={draft.qualityGates.e2e.commandSource}
          options={E2E_SOURCE_OPTIONS.map((o) => ({ label: o.label, value: o.value }))}
          onValueChange={(commandSource) => {
            const next: AdeSettings = {
              ...draft,
              qualityGates: {
                ...draft.qualityGates,
                e2e: { ...draft.qualityGates.e2e, commandSource: commandSource as "settings" | "manifest" },
              },
            };
            onChange(next);
          }}
        />
        <SettingsInput
          ref={e2eInputRef}
          label="Lệnh e2e"
          hint='Mảng argv JSON, ví dụ ["npm","run","e2e"], hoặc dòng lệnh thường (tách bằng khoảng trắng).'
          initialValue={formatE2eCommand(draft.qualityGates.e2e.command)}
          placeholder='["npm", "run", "e2e"]'
          onChangeText={setE2eCommandDraft}
        />
        <SettingsAction
          label="Lưu lệnh e2e"
          actionLabel={saving ? "Đang lưu…" : "Lưu"}
          disabled={saving}
          onPress={saveE2eCommand}
        />

        <SettingsSelect
          label="Số lần thử cổng chất lượng tối đa"
          hint="Chu kỳ đánh giá bổ sung chỉ dành cho lỗi cổng (1–6)."
          value={String(draft.maxGateAttempts)}
          options={["1", "2", "3", "4", "5", "6"].map((n) => ({ label: `${n} lần thử`, value: n }))}
          onValueChange={(v) => {
            const next: AdeSettings = { ...draft, maxGateAttempts: Number(v) };
            onChange(next);
          }}
        />

        <SettingsInput
          ref={rootsInputRef}
          label="Thư mục gốc được phép cho agent cài đặt"
          hint="Đường dẫn tuyệt đối, phân tách bằng dấu phẩy. Agent cài đặt chỉ được ghi trong các thư mục này và thư mục dự án; để trống = tính năng cài đặt không khả dụng."
          initialValue={draft.setupAllowedRoots.join(", ")}
          placeholder="/home/you/tools, /opt/ade"
          onChangeText={setRootsDraft}
        />
        <SettingsAction
          label="Lưu thư mục gốc"
          actionLabel={saving ? "Đang lưu…" : "Lưu"}
          disabled={saving}
          onPress={saveRoots}
        />
        <SettingsSelect
          label="Thời gian chờ quyền cài đặt"
          hint="Yêu cầu quyền cần người duyệt (needs_bypass) bị từ chối sau khoảng thời gian này."
          value={String(draft.setupPermissionTimeoutMinutes)}
          options={["5", "15", "30", "60", "120"].map((n) => ({ label: `${n} phút`, value: n }))}
          onValueChange={(v) => {
            const next: AdeSettings = { ...draft, setupPermissionTimeoutMinutes: Number(v) };
            onChange(next);
          }}
        />
        <SettingsSwitch
          label="Tự động áp dụng báo cáo cài đặt"
          hint="Áp dụng ngay khi mọi đường dẫn báo cáo đều qua xác minh; tắt = luôn chờ bạn bấm Xác nhận."
          value={draft.setupAutoApply}
          onValueChange={(setupAutoApply) => {
            const next: AdeSettings = { ...draft, setupAutoApply };
            onChange(next);
          }}
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsAction
          label="Kiểm tra công cụ cổng chất lượng"
          hint="Chạy deslop -V, antt check trên fixture và probe lệnh e2e theo cài đặt hiện tại."
          actionLabel={preflight.isPending ? "Đang kiểm tra…" : "Kiểm tra"}
          disabled={preflight.isPending}
          onPress={() => void runPreflightAndPick()}
        />
        {checks.length > 0 ? (
          <View style={{ gap: 6 }}>
            {checks.map((c) => (
              <View key={c.id} style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <StatusBadge label={c.status} tone={PREFLIGHT_TONE[c.status] ?? "neutral"} theme={theme} />
                <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>{c.label}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, flexShrink: 1 }} numberOfLines={2}>
                  {c.detail}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </SettingsCard>

      <SettingsCard>
        <SettingsInput
          ref={projectInputRef}
          label="Dự án cho agent cài đặt"
          hint="Đường dẫn tuyệt đối của dự án cần cài công cụ cổng."
          initialValue={projectPathDraft}
          placeholder="/path/to/project"
          onChangeText={setProjectPathDraft}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {GATE_TOOL_IDS.map((id) => (
            <Pressable
              key={id}
              onPress={() => setToolPicks((cur) => ({ ...cur, [id]: !cur[id] }))}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: toolPicks[id] ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: toolPicks[id] ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                  fontSize: smSize,
                  fontWeight: "600",
                }}
              >
                {TOOL_LABELS[id]}
              </Text>
            </Pressable>
          ))}
        </View>
        <SettingsInput
          ref={sandboxInputRef}
          label="HOME sandbox (tùy chọn)"
          hint="Nếu đặt, agent cài đặt chạy với HOME trỏ tới thư mục này."
          initialValue={sandboxHomeDraft}
          placeholder="/path/to/scratch-home"
          onChangeText={setSandboxHomeDraft}
        />
        <SettingsAction
          label="Khởi chạy agent cài đặt"
          hint="Agent chạy ở chế độ hỏi (asking): lệnh an toàn được tự duyệt, lệnh rủi ro chờ bạn hoặc bị từ chối sau thời gian chờ."
          actionLabel={launch.isPending ? "Đang khởi chạy…" : "Khởi chạy"}
          disabled={launch.isPending || draft.setupAllowedRoots.length === 0}
          onPress={launchSelected}
        />
        {draft.setupAllowedRoots.length === 0 ? (
          <Text style={{ color: theme.colors.statusWarning ?? "#b45309", fontSize: smSize }}>
            Đặt ít nhất một thư mục gốc được phép ở trên để bật agent cài đặt.
          </Text>
        ) : null}
      </SettingsCard>

      <SettingsCard>
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          Phiên cài đặt{activeSessions.length > 0 ? ` (${activeSessions.length} đang chạy)` : ""}
        </Text>
        {sessions.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Chưa có phiên cài đặt nào.
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {sessions.map((s) => (
              <SessionCard
                key={s.id}
                session={s}
                theme={theme}
                applying={applyingId === s.id}
                onApply={() => {
                  setApplyingId(s.id);
                  apply.mutate(s.id);
                }}
              />
            ))}
          </View>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
