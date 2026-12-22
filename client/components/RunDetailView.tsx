import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  AgentChat,
  Icon,
  Markdown,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  approveRunRpc,
  cancelRunRpc,
  cleanupWorktreesRpc,
  type DebateMessage,
  deleteRunRpc,
  firstExecutionTarget,
  isExecutionTarget,
  listRunsRpc,
  type WorkspaceTaskExecution,
} from "../../shared/contracts";
import { isTerminalRunStatus, resolveSourceRunLink } from "../lib/ade-helpers";
import { GATE_POLICY_OPTIONS } from "../lib/queue-helpers";
import { FormalHeaderBadges, FormalPanel } from "./FormalPanel";
import { ForumView } from "./ForumView";
import { runStatusMeta, StatusBadge } from "./StatusBadge";

function formatTimestamp(iso: string): string {
  return `${iso.replace("T", " ").slice(0, 19)} UTC`;
}

type DetailTab = "forum" | "debate" | "execution" | "docs";

const ROLE_LABELS: Record<DebateMessage["role"], string> = {
  proposer: "ĐỀ XUẤT",
  critic: "PHẢN BIỆN",
  synthesizer: "TỔNG HỢP",
};

const TASK_STATUS_LABELS: Record<WorkspaceTaskExecution["status"], string> = {
  pending: "Đang chờ",
  creating_worktree: "Đang tạo worktree",
  executing: "Đang thực thi",
  reviewing: "Đang đánh giá",
  fixing: "Đang sửa",
  completed: "Hoàn thành",
  failed: "Thất bại",
  skipped: "Bỏ qua",
};

const GATE_DECISION_LABELS: Record<string, string> = {
  approved: "đã duyệt",
  auto_approved: "tự động duyệt",
  revise: "yêu cầu sửa",
  canceled: "đã hủy",
  timed_out: "hết thời gian",
};

const INTAKE_SOURCE_LABELS: Record<string, string> = {
  ui: "giao diện",
  agent_tool: "công cụ agent",
  inbox_folder: "thư mục inbox",
  file_import: "file nhập",
  rpc: "RPC",
};

function roleBadgeTone(role: DebateMessage["role"]) {
  if (role === "proposer") return "accent" as const;
  if (role === "critic") return "warning" as const;
  return "success" as const;
}

function verdictTone(verdict: DebateMessage["verdict"]) {
  if (verdict === "CONSENSUS" || verdict === "PLAN_READY") return "success" as const;
  if (verdict === "CONCERNS") return "warning" as const;
  if (verdict === "ERROR") return "danger" as const;
  return "neutral" as const;
}

function taskTone(status: WorkspaceTaskExecution["status"]) {
  if (status === "completed") return "success" as const;
  if (status === "failed") return "danger" as const;
  if (status === "executing" || status === "reviewing" || status === "fixing" || status === "creating_worktree") {
    return "accent" as const;
  }
  return "neutral" as const;
}

function CollapsibleCard({
  title,
  icon,
  headerRight,
  preview,
  defaultExpanded = false,
  theme,
  children,
}: {
  title: string;
  icon?: string;
  headerRight?: ReactNode;
  preview?: string;
  defaultExpanded?: boolean;
  theme: PluginSurfaceProps["theme"];
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

  return (
    <View
      style={{
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((v) => !v)}
        style={{
          padding: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={15}
            color={theme.colors.foregroundMuted}
          />
          {icon ? <Icon name={icon} size={15} color={theme.colors.foreground} /> : null}
          <Text
            numberOfLines={expanded ? undefined : 1}
            style={{
              color: theme.colors.foreground,
              fontSize: baseSize,
              fontWeight: "700",
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
        </View>
        {headerRight ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            {headerRight}
          </View>
        ) : null}
      </Pressable>

      {!expanded && preview ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded(true)}
          style={{ paddingHorizontal: 12, paddingBottom: 10, marginTop: -4 }}
        >
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}
          >
            {preview}
          </Text>
        </Pressable>
      ) : null}

      {expanded ? (
        <View style={{ paddingHorizontal: 12, paddingBottom: 12, gap: 8 }}>{children}</View>
      ) : null}
    </View>
  );
}

function DebateMessageCard({
  msg,
  theme,
  navigation,
  hostId,
}: {
  msg: DebateMessage;
  theme: PluginSurfaceProps["theme"];
  navigation: PluginSurfaceProps["navigation"];
  hostId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

  return (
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
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <StatusBadge label={ROLE_LABELS[msg.role] ?? msg.role.toUpperCase()} tone={roleBadgeTone(msg.role)} theme={theme} />
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
          {msg.title}
        </Text>
        {msg.verdict ? (
          <StatusBadge label={msg.verdict} tone={verdictTone(msg.verdict)} theme={theme} />
        ) : null}
        {msg.status === "running" ? (
          <StatusBadge label="Đang suy nghĩ…" tone="accent" theme={theme} />
        ) : null}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        Mô hình: {msg.provider}
      </Text>

      <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>{msg.summary}</Text>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {msg.fullText ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setExpanded((v) => !v)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              {expanded ? "Ẩn toàn bộ tin nhắn" : "Đọc toàn bộ tin nhắn"}
            </Text>
          </Pressable>
        ) : null}

        {msg.agentId && typeof AgentChat === "function" ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowChat((v) => !v)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
              {showChat ? "Ẩn trò chuyện agent" : "Trò chuyện tại chỗ"}
            </Text>
          </Pressable>
        ) : null}

        {msg.agentId && navigation ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => navigation.openAgent({ agentId: msg.agentId!, serverId: hostId })}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
              Mở tab agent
            </Text>
          </Pressable>
        ) : null}
      </View>

      {expanded && msg.fullText ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Markdown>{msg.fullText}</Markdown>
        </View>
      ) : null}

      {showChat && msg.agentId && typeof AgentChat === "function" ? (
        <View
          style={{
            height: 320,
            borderRadius: 8,
            overflow: "hidden",
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <AgentChat agentId={msg.agentId} hostId={hostId} composer={{ controls: "none" }} />
        </View>
      ) : null}
    </View>
  );
}

export function RunDetailView({
  run,
  theme,
  host,
  layout,
  navigation,
  onDeleted,
  onBack,
  onEditRun,
  onSelectRun,
}: PluginSurfaceProps & {
  run: AdeRun;
  onDeleted: () => void;
  onBack?: () => void;
  onEditRun?: (run: AdeRun) => void;
  onSelectRun?: (runId: string) => void;
}) {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<DetailTab>(() =>
    (run.forum?.posts.length ?? 0) > 0 || !isTerminalRunStatus(run.status) ? "forum" : "debate",
  );
  const [gateNote, setGateNote] = useState("");
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);

  const listRuns = useRpc(listRunsRpc);
  const approveRun = useRpc(approveRunRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const deleteRun = useRpc(deleteRunRpc);
  const cleanupWorktrees = useRpc(cleanupWorktreesRpc);

  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
    enabled: Boolean(run.sourceRunId),
  });

  useEffect(() => {
    setSelectedTaskIds(run.tasksPlan.map((t) => t.id));
  }, [run.id, run.tasksPlan]);

  useEffect(() => {
    const expiresAt = run.pendingGate?.expiresAt;
    if (!expiresAt) {
      setRemainingSeconds(null);
      return;
    }
    const update = () => {
      const diff = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000));
      setRemainingSeconds(diff);
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [run.pendingGate?.expiresAt]);

  useEffect(() => {
    if (run.status === "executing" || run.status === "awaiting_final_approval") {
      // The forum already follows execution live; only jump away from the debate tab.
      setActiveTab((prev) => (prev === "debate" ? "execution" : prev));
    }
  }, [run.status]);

  const approveMutation = useMutation({
    mutationFn: (decision: "approve" | "revise" | "cancel") =>
      approveRun({
        runId: run.id,
        decision,
        note: gateNote.trim() || undefined,
        selectedTaskIds:
          run.pendingGate?.kind === "plan" && selectedTaskIds.length > 0
            ? selectedTaskIds
            : undefined,
      }),
    onSuccess: (_res, decision) => {
      setGateNote("");
      toast.show(`Đã gửi quyết định: ${decision === "approve" ? "Duyệt" : decision === "revise" ? "Yêu cầu sửa" : "Hủy"}`, { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: () => cancelRun({ runId: run.id }),
    onSuccess: () => toast.show("Đã hủy lượt chạy", { variant: "info" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteRun({ runId: run.id }),
    onSuccess: () => {
      toast.show("Đã xóa lượt chạy", { variant: "info" });
      onDeleted();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cleanupMutation = useMutation({
    mutationFn: () => cleanupWorktrees({ runId: run.id, force: true }),
    onSuccess: (res) => {
      if (res.errors.length > 0) {
        toast.error(res.errors.join("; "));
      } else {
        toast.show(`Đã lưu trữ ${res.archivedWorkspaceIds.length} worktree`, {
          variant: "success",
        });
      }
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const statusMeta = runStatusMeta(run.status);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const lgSize = theme.fontSize?.lg ?? 16;
  const codeSize = theme.fontSize?.code ?? 13;

  const isRunning =
    run.status === "queued" ||
    run.status === "reading_docs" ||
    run.status === "debating" ||
    run.status === "executing";
  const isTerminal = isTerminalRunStatus(run.status);
  const hasWorktrees = run.executions.some((e) => e.isWorktree && e.executionWorkspaceId);
  const primaryTargetId = run.primaryWorkspaceId ?? firstExecutionTarget(run.targets)?.workspaceId;
  const sourceResolution = resolveSourceRunLink(run.sourceRunId, runsQuery.data?.runs);

  const toggleTaskSelected = (taskId: string) => {
    setSelectedTaskIds((prev) =>
      prev.includes(taskId) ? prev.filter((id) => id !== taskId) : [...prev, taskId],
    );
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 14 : 20, gap: 14 }}
    >
      {/* Header */}
      <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {onBack ? (
            <Pressable
              accessibilityRole="button"
              onPress={onBack}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>← Lượt chạy</Text>
            </Pressable>
          ) : null}
          <StatusBadge label={statusMeta.label} tone={statusMeta.tone} theme={theme} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Vòng {run.currentRound}/{run.config.maxDebateRounds} ·{" "}
            {run.consensusReached ? "Đã đồng thuận" : "Đang tranh luận / tổng hợp"}
          </Text>
        </View>

        {sourceResolution.kind !== "none" ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            {sourceResolution.kind === "available" && onSelectRun ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onSelectRun(sourceResolution.runId)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                }}
              >
                <Icon name="GitFork" size={13} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
                  Chạy lại từ "{sourceResolution.title}" ({sourceResolution.runId})
                </Text>
              </Pressable>
            ) : (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Icon name="GitFork" size={13} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  {sourceResolution.kind === "available"
                    ? `Chạy lại từ "${sourceResolution.title}" (${sourceResolution.runId})`
                    : sourceResolution.kind === "loading"
                      ? `Chạy lại từ ${sourceResolution.runId}`
                      : `Chạy lại từ ${sourceResolution.runId} (lượt chạy gốc đã bị xóa hoặc loại bỏ)`}
                </Text>
              </View>
            )}
          </View>
        ) : null}

        {run.inputsUpdatedAt ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
            }}
          >
            <Icon name="AlertCircle" size={14} color={theme.colors.statusWarning} />
            <Text style={{ color: theme.colors.statusWarning, fontSize: smSize, fontWeight: "600" }}>
              Đầu vào đã được sửa sau khi lượt chạy kết thúc ({formatTimestamp(run.inputsUpdatedAt)})
            </Text>
          </View>
        ) : null}

        {run.intake || run.resumeCount || run.interruptedAt || run.delivery?.length ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Icon name="Inbox" size={14} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, flexShrink: 1 }}>
              {[
                run.intake
                  ? `Xếp hàng từ ${INTAKE_SOURCE_LABELS[run.intake.source] ?? run.intake.source.replace(/_/g, " ")}${run.intake.submittedBy ? ` bởi ${run.intake.submittedBy}` : ""} (${formatTimestamp(run.intake.queuedAt)})`
                  : null,
                run.intake ? `độ ưu tiên ${run.intake.priority}` : null,
                run.intake?.gatePolicy ? `chế độ duyệt ${GATE_POLICY_OPTIONS.find((o) => o.value === run.intake?.gatePolicy)?.label ?? run.intake.gatePolicy}` : null,
                run.startedAt ? `bắt đầu ${formatTimestamp(run.startedAt)}` : run.status === "queued" ? "đang chờ lượt trống" : null,
                run.resumeCount ? `tiếp tục ${run.resumeCount}× sau khi khởi động lại` : null,
                run.interruptedAt ? "bị gián đoạn — đang tiếp tục" : null,
                run.intake?.inboxFile ? `tệp inbox ${run.intake.inboxFile}` : null,
                run.intake?.externalUrl ? `tham chiếu ${run.intake.externalUrl}` : null,
                run.intake?.templateName || run.intake?.templateId ? `mẫu ${run.intake.templateName ?? run.intake.templateId}` : null,
                run.intake?.commitType ? `loại commit ${run.intake.commitType}` : null,
                ...(run.delivery ?? []).map((d) =>
                  d.excluded?.length ? `không commit ${d.excluded.length} file nhạy cảm/quá lớn: ${d.excluded.slice(0, 5).join(", ")}` : null,
                ),
                ...(run.delivery ?? []).map((d) =>
                  d.error
                    ? `lỗi commit (${d.branch ?? d.cwd}): ${d.error}`
                    : d.commit
                      ? `đã commit tại máy ${d.branch ?? ""} ${d.commit}${d.message ? ` "${d.message}"` : ""} — chưa push`
                      : d.skipped
                        ? `bỏ qua commit: ${d.skipped}`
                        : null,
                ),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
        ) : null}

        <Text style={{ color: theme.colors.foreground, fontSize: lgSize, fontWeight: "700" }}>
          {run.title}
        </Text>
        <CollapsibleCard
          key={`input-${run.id}`}
          title="Đầu vào (mục tiêu)"
          icon="AlignLeft"
          preview={run.goal.replace(/\s+/g, " ").trim()}
          headerRight={
            <StatusBadge label={`${run.goal.length} ký tự`} tone="neutral" theme={theme} />
          }
          theme={theme}
        >
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>{run.goal}</Text>
          </View>
        </CollapsibleCard>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {isTerminal && onEditRun ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onEditRun(run)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.accent,
              }}
            >
              <Icon name="Pencil" size={14} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
                Sửa lượt chạy
              </Text>
            </Pressable>
          ) : null}

          {isRunning ? (
            <Pressable
              accessibilityRole="button"
              disabled={cancelMutation.isPending}
              onPress={() => cancelMutation.mutate()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Icon name="XCircle" size={14} color={theme.colors.statusDanger} />
              <Text style={{ color: theme.colors.statusDanger, fontSize: smSize, fontWeight: "600" }}>
                Hủy lượt chạy
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              disabled={deleteMutation.isPending}
              onPress={() => deleteMutation.mutate()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Xóa</Text>
            </Pressable>
          )}

          {hasWorktrees && !isRunning ? (
            <Pressable
              accessibilityRole="button"
              disabled={cleanupMutation.isPending}
              onPress={() => cleanupMutation.mutate()}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Icon name="GitBranch" size={14} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                {cleanupMutation.isPending ? "Đang lưu trữ…" : "Lưu trữ worktree ADE"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {run.error ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: smSize, fontWeight: "700" }}>
            Lỗi: {run.error}
          </Text>
        </View>
      ) : null}

      {/* Target Workspaces & Roles */}
      <CollapsibleCard
        key={`targets-${run.id}`}
        title={`Workspace đích (${run.targets.length})`}
        icon="Folder"
        theme={theme}
      >
        <View style={{ gap: 6 }}>
          {run.targets.map((target) => {
            const isFull = isExecutionTarget(target);
            const isPrimary = isFull && target.workspaceId === primaryTargetId;
            return (
              <View
                key={target.workspaceId}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                  padding: 8,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: isPrimary ? theme.colors.statusSuccess : theme.colors.border,
                }}
              >
                <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}
                  >
                    {target.projectName}/{target.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}
                  >
                    {target.cwd}
                  </Text>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <StatusBadge
                    label={isFull ? "Mục tiêu đầy đủ" : "Chỉ tài liệu"}
                    tone={isFull ? "accent" : "warning"}
                    theme={theme}
                  />
                  {isPrimary ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: 999,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: theme.colors.statusSuccess,
                      }}
                    >
                      <Icon name="Star" size={11} color={theme.colors.statusSuccess} />
                      <Text
                        style={{
                          color: theme.colors.statusSuccess,
                          fontSize: 11,
                          fontWeight: "700",
                        }}
                      >
                        Chính
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      </CollapsibleCard>

      {/* Specification */}
      <CollapsibleCard
        key={`spec-${run.id}`}
        title={`Đặc tả${run.spec ? `: ${run.spec.title}` : ""}`}
        icon="FileText"
        headerRight={
          run.spec ? (
            <>
              <StatusBadge
                label={run.spec.status === "ready" ? "SẴN SÀNG" : "BẢN NHÁP"}
                tone={run.spec.status === "ready" ? "success" : "warning"}
                theme={theme}
              />
              <StatusBadge label={`v${run.spec.version}`} tone="neutral" theme={theme} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Cập nhật {formatTimestamp(run.spec.updatedAt)} ·{" "}
                {run.spec.source === "generated" ? "tự sinh" : run.spec.source === "user" ? "người dùng" : "đã chỉnh sửa"}
              </Text>
            </>
          ) : undefined
        }
        theme={theme}
      >
        {run.spec ? (
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Markdown>{run.spec.markdown}</Markdown>
          </View>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            Lượt chạy này không có đặc tả (chế độ đặc tả tắt hoặc trống).
          </Text>
        )}
      </CollapsibleCard>

      {/* Formal verification (AnTT model proofs) */}
      {run.formal ? (
        <CollapsibleCard
          key={`formal-${run.id}`}
          title="Kiểm chứng hình thức (AnTT)"
          icon="ShieldCheck"
          headerRight={<FormalHeaderBadges formal={run.formal} theme={theme} />}
          preview={`${run.formal.properties.length} thuộc tính về mô hình · mục tiêu tuân thủ ${run.formal.conformanceMode}`}
          defaultExpanded={run.pendingGate !== null}
          theme={theme}
        >
          <FormalPanel formal={run.formal} theme={theme} compact={Boolean(layout.compact)} />
        </CollapsibleCard>
      ) : null}

      {/* Semi-auto Approval Gate */}
      {run.pendingGate ? (
        <View
          style={{
            padding: 14,
            borderRadius: 10,
            backgroundColor: theme.colors.surface1,
            borderWidth: 2,
            borderColor: theme.colors.statusWarning,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="AlertCircle" size={18} color={theme.colors.statusWarning} />
              <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                {run.pendingGate.kind === "plan"
                  ? "Cổng duyệt 1: Duyệt kế hoạch đã thống nhất trước khi thực thi"
                  : "Cổng duyệt 2: Duyệt kết quả trước khi hoàn thành"}
              </Text>
            </View>
            {remainingSeconds !== null ? (
              <StatusBadge
                label={`${run.pendingGate.timeoutAction === "cancel" ? "Tự động hủy" : "Tự động tiếp tục"} sau ${String(Math.floor(remainingSeconds / 60)).padStart(2, "0")}:${String(remainingSeconds % 60).padStart(2, "0")}`}
                tone="warning"
                theme={theme}
              />
            ) : null}
          </View>
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>
            {run.pendingGate.summary}
          </Text>

          {run.pendingGate.kind === "plan" && run.tasksPlan.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                Chọn tác vụ để thực thi ({selectedTaskIds.length}/{run.tasksPlan.length}):
              </Text>
              {run.tasksPlan.map((task) => {
                const checked = selectedTaskIds.includes(task.id);
                return (
                  <Pressable
                    key={task.id}
                    accessibilityRole="button"
                    onPress={() => toggleTaskSelected(task.id)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      padding: 8,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: checked ? theme.colors.accent : theme.colors.border,
                    }}
                  >
                    <Icon
                      name={checked ? "CheckCircle2" : "Circle"}
                      size={15}
                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                        {task.title}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                        {task.targetCwd} {task.useWorktree ? `(worktree: ${task.branchName})` : "(tại máy)"}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <TextInput
            value={gateNote}
            onChangeText={setGateNote}
            placeholder="Góp ý hoặc hướng dẫn chỉnh sửa (tùy chọn)…"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              fontSize: smSize,
            }}
          />

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={approveMutation.isPending}
              onPress={() => approveMutation.mutate("approve")}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: smSize, fontWeight: "700" }}>
                {run.pendingGate.kind === "plan" ? "Duyệt và thực thi" : "Duyệt và hoàn thành"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={approveMutation.isPending}
              onPress={() => approveMutation.mutate("revise")}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                Yêu cầu sửa
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={approveMutation.isPending}
              onPress={() => approveMutation.mutate("cancel")}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: smSize, fontWeight: "600" }}>
                Hủy
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Section Tabs */}
      <View style={{ flexDirection: "row", gap: 8 }}>
        {(
          [
            { id: "forum", label: `Diễn đàn (${run.forum?.posts.length ?? 0})` },
            { id: "debate", label: `Tranh luận (${run.debateMessages.length})` },
            { id: "execution", label: `Thực thi (${run.executions.length || run.tasksPlan.length})` },
            { id: "docs", label: `Tài liệu (${run.docs.length}) & nhật ký` },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="button"
              onPress={() => setActiveTab(tab.id)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                borderWidth: 1,
                borderColor: active ? theme.colors.accent : theme.colors.border,
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: smSize,
                  fontWeight: "600",
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Forum Tab */}
      {activeTab === "forum" ? (
        <ForumView
          run={run}
          theme={theme}
          hostId={host.id}
          compact={Boolean(layout.compact)}
          navigation={navigation}
        />
      ) : null}

      {/* Debate Tab */}
      {activeTab === "debate" ? (
        <View style={{ gap: 10 }}>
          {run.debateMessages.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
              Đang chờ vòng tranh luận bắt đầu…
            </Text>
          ) : (
            run.debateMessages.map((msg) => (
              <DebateMessageCard
                key={msg.id}
                msg={msg}
                theme={theme}
                navigation={navigation}
                hostId={host.id}
              />
            ))
          )}
        </View>
      ) : null}

      {/* Execution Tab */}
      {activeTab === "execution" ? (
        <View style={{ gap: 10 }}>
          {run.agreedPlanSummary ? (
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
                Kế hoạch thực thi đã thống nhất
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>
                {run.agreedPlanSummary}
              </Text>
            </View>
          ) : null}

          {run.executions.length > 0 ? (
            run.executions.map((ex) => (
              <View
                key={ex.taskId}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <StatusBadge label={TASK_STATUS_LABELS[ex.status] ?? ex.status} tone={taskTone(ex.status)} theme={theme} />
                  {ex.partsTotal !== undefined && ex.partsTotal > 1 ? (
                    <StatusBadge
                      label={`Phần ${ex.partsCompleted ?? 0}/${ex.partsTotal}`}
                      tone="neutral"
                      theme={theme}
                    />
                  ) : null}
                  {ex.openIssues ? (
                    <StatusBadge label={`${ex.openIssues} vấn đề còn mở`} tone="warning" theme={theme} />
                  ) : null}
                  {ex.lastReviewVerdict ? (
                    <StatusBadge
                      label={`Đánh giá: ${ex.lastReviewVerdict}`}
                      tone={ex.lastReviewVerdict === "APPROVED" ? "success" : "warning"}
                      theme={theme}
                    />
                  ) : null}
                  <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                    {ex.title}
                  </Text>
                </View>

                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  CWD: {ex.executionCwd ?? ex.targetCwd}
                  {ex.isWorktree && ex.branchName ? ` · Nhánh: ${ex.branchName}` : ""}
                </Text>

                {ex.executorProvider ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                    Người thực thi: {ex.executorProvider}
                    {ex.reviewerProvider ? ` · Người đánh giá: ${ex.reviewerProvider} (số chu kỳ: ${ex.reviewCycles})` : ""}
                  </Text>
                ) : null}

                {ex.error ? (
                  <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>{ex.error}</Text>
                ) : null}

                {ex.diffStat ? (
                  <View
                    style={{
                      padding: 8,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: codeSize,
                      }}
                    >
                      {ex.diffStat}
                    </Text>
                  </View>
                ) : null}

                {ex.lastExecutorOutput ? (
                  <View
                    style={{
                      padding: 8,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Markdown>{ex.lastExecutorOutput}</Markdown>
                  </View>
                ) : null}

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {ex.executionWorkspaceId && navigation ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        navigation.openWorkspace({
                          workspaceId: ex.executionWorkspaceId!,
                          serverId: host.id,
                        })
                      }
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                      }}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
                        Mở workspace
                      </Text>
                    </Pressable>
                  ) : null}
                  {ex.executorAgentId && navigation ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        navigation.openAgent({ agentId: ex.executorAgentId!, serverId: host.id })
                      }
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                      }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                        Mở người thực thi
                      </Text>
                    </Pressable>
                  ) : null}
                  {ex.reviewerAgentId && navigation ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        navigation.openAgent({ agentId: ex.reviewerAgentId!, serverId: host.id })
                      }
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                      }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                        Mở người đánh giá
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            ))
          ) : (
            run.tasksPlan.map((task) => (
              <View
                key={task.id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 4,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                  {task.title}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  {task.targetCwd} {task.useWorktree ? `(worktree: ${task.branchName})` : ""}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  {task.description}
                </Text>
              </View>
            ))
          )}
        </View>
      ) : null}

      {/* Docs & Logs Tab */}
      {activeTab === "docs" ? (
        <View style={{ gap: 12 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
              Nguồn tài liệu ({run.docs.length})
            </Text>
            {run.docs.map((doc) => (
              <View
                key={doc.id}
                style={{
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  gap: 3,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                  [{doc.sourceType.toUpperCase()}] {doc.label}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  {doc.pathOrUrl} · {doc.error ? `Lỗi: ${doc.error}` : `${doc.sizeChars} ký tự`}
                </Text>
              </View>
            ))}
          </View>

          {run.gateHistory.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
                Lịch sử cổng duyệt ({run.gateHistory.length})
              </Text>
              {run.gateHistory.map((gate, idx) => (
                <View
                  key={`${gate.kind}-${idx}`}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    gap: 4,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <StatusBadge
                      label={`${gate.kind === "plan" ? "KẾ HOẠCH" : "KẾT QUẢ"}: ${gate.decision ? (GATE_DECISION_LABELS[gate.decision] ?? gate.decision) : "đã xử lý"}`}
                      tone={
                        gate.decision === "approved" || gate.decision === "auto_approved"
                          ? "success"
                          : gate.decision === "revise"
                            ? "warning"
                            : "danger"
                      }
                      theme={theme}
                    />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                      {gate.resolvedAt?.slice(11, 19) ?? ""}
                    </Text>
                  </View>
                  {gate.note ? (
                    <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                      {gate.note}
                    </Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}>
              Nhật ký hoạt động ({run.logs.length})
            </Text>
            <View
              style={{
                padding: 10,
                borderRadius: 8,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
                gap: 4,
              }}
            >
              {run.logs.map((entry) => (
                <Text
                  key={entry.id}
                  style={{
                    color:
                      entry.level === "error"
                        ? theme.colors.statusDanger
                        : entry.level === "warn"
                          ? theme.colors.statusWarning
                          : theme.colors.foregroundMuted,
                    fontSize: smSize,
                  }}
                >
                  [{entry.timestamp.slice(11, 19)}] {entry.message}
                </Text>
              ))}
            </View>
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
