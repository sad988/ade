import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { AgentChat, copyText, Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  type DebateMessage,
  isExecutionTarget,
  keptText,
  type WorkspaceTaskExecution,
} from "../../shared/contracts";
import { clock } from "../lib/direction-helpers";
import { radius, rail, spacing } from "../lib/ui-tokens";
import { FormalHeaderBadges, FormalPanel } from "./FormalPanel";
import { StatusBadge } from "./StatusBadge";
import { ActionButton, FilterChip, fontSizes, toneColors } from "./ui-primitives";

function formatTimestamp(iso: string): string {
  return `${iso.replace("T", " ").slice(0, 19)} UTC`;
}

type Theme = PluginSurfaceProps["theme"];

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
  self_improvement: "ADE tự cải tiến",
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

function ExecutionCard({
  ex,
  theme,
  hostId,
  navigation,
}: {
  ex: WorkspaceTaskExecution;
  theme: Theme;
  hostId: string;
  navigation: PluginSurfaceProps["navigation"];
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const codeSize = theme.fontSize?.code ?? 13;
  const railColor = toneColors(theme, taskTone(ex.status)).fg;

  return (
    <View
      style={{
        borderRadius: radius.lg,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: ex.status === "failed" ? theme.colors.statusDanger : theme.colors.border,
      }}
    >
      <View style={{ width: rail.width, backgroundColor: railColor }} />
      <View style={{ flex: 1, padding: spacing.md, gap: spacing.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <StatusBadge label={TASK_STATUS_LABELS[ex.status] ?? ex.status} tone={taskTone(ex.status)} theme={theme} />
          <Text
            numberOfLines={2}
            style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: baseSize, fontWeight: "700" }}
          >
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
              padding: spacing.sm,
              borderRadius: radius.md,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="GitPullRequest" size={13} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "700" }}>
                  Thay đổi
                </Text>
              </View>
              {ex.diffFiles?.length ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                  {ex.diffFiles.length} file
                </Text>
              ) : null}
            </View>
            <Text style={{ color: theme.colors.foreground, fontSize: codeSize, fontFamily: "monospace" }}>
              {ex.diffStat}
            </Text>
          </View>
        ) : null}

        {ex.lastExecutorOutput ? (
          <View
            style={{
              padding: spacing.sm,
              borderRadius: radius.md,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Markdown>{ex.lastExecutorOutput}</Markdown>
          </View>
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs }}>
          {ex.executionWorkspaceId && navigation ? (
            <ActionButton
              label="Mở workspace"
              icon="Folder"
              variant="secondary"
              compact
              theme={theme}
              onPress={() =>
                navigation.openWorkspace({
                  workspaceId: ex.executionWorkspaceId!,
                  serverId: hostId,
                })
              }
            />
          ) : null}
          {ex.executorAgentId && navigation ? (
            <ActionButton
              label="Mở người thực thi"
              icon="Bot"
              variant="secondary"
              compact
              theme={theme}
              onPress={() => navigation.openAgent({ agentId: ex.executorAgentId!, serverId: hostId })}
            />
          ) : null}
          {ex.reviewerAgentId && navigation ? (
            <ActionButton
              label="Mở người đánh giá"
              icon="UserCheck"
              variant="secondary"
              compact
              theme={theme}
              onPress={() => navigation.openAgent({ agentId: ex.reviewerAgentId!, serverId: hostId })}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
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

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs }}>
        {msg.fullText ? (
          <ActionButton
            label={expanded ? "Ẩn toàn bộ tin nhắn" : "Đọc toàn bộ tin nhắn"}
            icon={expanded ? "ChevronUp" : "ChevronDown"}
            variant="secondary"
            compact
            theme={theme}
            onPress={() => setExpanded((v) => !v)}
          />
        ) : null}

        {msg.agentId && typeof AgentChat === "function" ? (
          <ActionButton
            label={showChat ? "Ẩn trò chuyện agent" : "Trò chuyện tại chỗ"}
            icon="MessageSquare"
            variant="secondary"
            compact
            theme={theme}
            onPress={() => setShowChat((v) => !v)}
          />
        ) : null}

        {msg.agentId && navigation ? (
          <ActionButton
            label="Mở tab agent"
            icon="ExternalLink"
            variant="secondary"
            compact
            theme={theme}
            onPress={() => navigation.openAgent({ agentId: msg.agentId!, serverId: hostId })}
          />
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

/** What the job was asked for, and what ADE read and wrote down before it started. */
export function JobRequest({ run, theme, onOpenRun, sourceTitle }: { run: AdeRun; theme: Theme; onOpenRun: (runId: string) => void; sourceTitle: string | undefined }) {
  const { sm, base } = fontSizes(theme);
  const muted = { color: theme.colors.foregroundMuted, fontSize: sm } as const;
  const { intake } = run;
  const facts = [
    intake ? `Từ ${INTAKE_SOURCE_LABELS[intake.source] ?? intake.source}${intake.submittedBy ? ` (${intake.submittedBy})` : ""}, ${formatTimestamp(intake.queuedAt)}` : null,
    intake?.templateName ? `Mẫu ${intake.templateName}` : null,
    intake?.commitType ? `Loại commit ${intake.commitType}` : null,
    intake?.inboxFile ? `File ${intake.inboxFile}` : null,
    intake?.externalUrl ?? null,
    run.config.integrationTests ? "Có chạy test tích hợp ở cuối" : null,
    run.resumeCount ? `Đã chạy tiếp ${run.resumeCount} lần sau khi khởi động lại` : null,
    run.inputsUpdatedAt ? `Yêu cầu được sửa sau khi việc kết thúc, ${formatTimestamp(run.inputsUpdatedAt)}` : null,
  ].filter((fact) => fact !== null);
  return (
    <View style={{ gap: spacing.lg, maxWidth: 760 }}>
      <Markdown>{run.goal}</Markdown>
      {run.sourceRunId ? (
        <View style={{ flexDirection: "row" }}>
          {sourceTitle ? (
            <ActionButton label={`Chạy lại từ: ${sourceTitle}`} compact theme={theme} onPress={() => onOpenRun(run.sourceRunId!)} />
          ) : (
            <Text style={muted}>Chạy lại từ {run.sourceRunId}, nay đã bị xóa</Text>
          )}
        </View>
      ) : null}
      {facts.length > 0 ? (
        <View style={{ gap: 3 }}>
          {facts.map((fact) => (
            <Text key={fact} style={muted}>
              {fact}
            </Text>
          ))}
        </View>
      ) : null}
      {run.spec ? (
        <CollapsibleCard title={`Đặc tả: ${run.spec.title}`} theme={theme}>
          <Markdown>{run.spec.markdown}</Markdown>
        </CollapsibleCard>
      ) : null}
      {run.docs.length > 0 ? (
        <CollapsibleCard title={`Tài liệu đã đọc (${run.docs.length})`} theme={theme}>
          {run.docs.map((doc) => (
            <View key={doc.id} style={{ gap: 1 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: base }}>{doc.label}</Text>
              <Text style={doc.error ? { ...muted, color: theme.colors.statusDanger } : muted}>
                {doc.pathOrUrl}
                {doc.error ? `. Lỗi: ${doc.error}` : ""}
              </Text>
            </View>
          ))}
        </CollapsibleCard>
      ) : null}
      {run.targets.length > 0 ? (
        <CollapsibleCard title={`Workspace (${run.targets.length})`} theme={theme}>
          {run.targets.map((target) => (
            <View key={target.workspaceId} style={{ gap: 1 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: base }}>
                {target.projectName}/{target.name}
                {isExecutionTarget(target) ? "" : " (chỉ đọc tài liệu)"}
              </Text>
              <Text style={muted}>{target.cwd}</Text>
            </View>
          ))}
        </CollapsibleCard>
      ) : null}
    </View>
  );
}

const LOG_FILTERS = [
  { value: "all", label: "Tất cả" },
  { value: "warn", label: "Cảnh báo" },
  { value: "error", label: "Lỗi" },
] as const;

/** Who did what: the log, and below it the full records of the agents. */
export function JobLog({ run, theme, hostId, compact, navigation }: { run: AdeRun; theme: Theme; hostId: string; compact: boolean; navigation: PluginSurfaceProps["navigation"] }) {
  const [level, setLevel] = useState<(typeof LOG_FILTERS)[number]["value"]>("all");
  const { sm, base } = fontSizes(theme);
  const logs = run.logs.filter((entry) => level === "all" || entry.level === level).reverse();
  return (
    <View style={{ gap: spacing.lg, maxWidth: 860 }}>
      {run.executions.length > 0 ? (
        <CollapsibleCard title={`Code của từng luồng (${run.executions.length})`} theme={theme}>
          {run.executions.map((ex) => (
            <ExecutionCard key={ex.taskId} ex={ex} theme={theme} hostId={hostId} navigation={navigation} />
          ))}
        </CollapsibleCard>
      ) : null}
      {run.debateMessages.length > 0 ? (
        <CollapsibleCard title={`Phân tích và chia luồng (${run.debateMessages.length})`} theme={theme}>
          {run.agreedPlanSummary ? <Markdown>{run.agreedPlanSummary}</Markdown> : null}
          {run.debateMessages.map((msg) => (
            <DebateMessageCard key={msg.id} msg={msg} theme={theme} navigation={navigation} hostId={hostId} />
          ))}
        </CollapsibleCard>
      ) : null}
      {run.formal ? (
        <CollapsibleCard title="Kiểm chứng hình thức (AnTT)" headerRight={<FormalHeaderBadges formal={run.formal} theme={theme} />} theme={theme}>
          <FormalPanel formal={run.formal} theme={theme} compact={compact} />
        </CollapsibleCard>
      ) : null}
      {run.gateHistory.length > 0 ? (
        <CollapsibleCard title={`Quyết định của bạn (${run.gateHistory.length})`} theme={theme}>
          {run.gateHistory.map((gate, index) => (
            <Text key={index} style={{ color: theme.colors.foreground, fontSize: base }}>
              {gate.resolvedAt ? `${clock(gate.resolvedAt)}  ` : ""}
              {gate.kind === "plan" ? "Kế hoạch" : "Kết quả"}: {gate.decision ? (GATE_DECISION_LABELS[gate.decision] ?? gate.decision) : "đã xử lý"}
              {gate.note ? `. ${gate.note}` : ""}
            </Text>
          ))}
        </CollapsibleCard>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        {LOG_FILTERS.map(({ value, label }) => (
          <FilterChip key={value} label={label} active={level === value} onPress={() => setLevel(value)} theme={theme} touch={compact} />
        ))}
      </View>
      <View style={{ gap: 7 }}>
        {logs.length === 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: base }}>Chưa có dòng nhật ký nào.</Text> : null}
        {logs.map((entry) => (
          <View key={entry.id} style={{ flexDirection: "row", gap: spacing.md }}>
            <Text style={{ width: 42, paddingTop: 1, color: theme.colors.foregroundMuted, fontSize: sm }}>{clock(entry.timestamp)}</Text>
            <Text
              selectable
              style={{
                flex: 1,
                color: entry.level === "error" ? theme.colors.statusDanger : entry.level === "warn" ? theme.colors.statusWarning : theme.colors.foreground,
                fontSize: base,
              }}
            >
              {entry.message}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Where the result of a finished job is, and what was left out of it. */
export function JobResult({ run, theme }: { run: AdeRun; theme: Theme }) {
  const { sm, base } = fontSizes(theme);
  const toast = useToast();
  if (!run.delivery?.length) return null;
  const push = run.delivery.flatMap((entry) => entry.push ?? []).join(" && ");
  const copyPush = () => void copyText(push).then(() => toast.show("Đã sao chép lệnh push"), () => toast.show("Không sao chép được, hãy chọn và chép tay"));
  return (
    <View style={{ gap: spacing.md, paddingHorizontal: spacing.md }}>
      {run.delivery.map(({ cwd, branch, commit, message, error, skipped, excluded, kept, submodules }) => (
        <View key={cwd} style={{ gap: 3 }}>
          {commit ? (
            <>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: base, fontWeight: "600" }}>
                {branch ?? cwd}
              </Text>
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: base }}>
                {commit} {message ?? ""}. Chưa push.
              </Text>
            </>
          ) : (
            <Text style={{ color: error ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: base }}>
              {error ? `Không commit được vào ${branch ?? cwd}: ${error}` : `Không commit: ${skipped ?? "không có thay đổi"}`}
            </Text>
          )}
          {submodules?.map((part) => (
            <Text key={part.path} selectable style={{ color: part.error ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: base }}>
              {part.path}: {part.commit ? `${part.branch} · ${part.commit}${part.error ? `, mới chỉ có trong worktree: ${part.error}` : ""}` : `không commit được: ${part.error}`}
            </Text>
          ))}
          {excluded?.length ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: sm }}>
              Không commit {excluded.length} file nhạy cảm, quá lớn hoặc còn dở: {excluded.slice(0, 5).join(", ")}
            </Text>
          ) : null}
          {kept ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{keptText(kept)}</Text> : null}
        </View>
      ))}
      {push ? (
        <View style={{ gap: spacing.sm, alignItems: "flex-start" }}>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: sm, fontFamily: "monospace" }}>
            {push}
          </Text>
          <ActionButton label="Sao chép lệnh push" icon="Copy" onPress={copyPush} theme={theme} compact />
        </View>
      ) : null}
    </View>
  );
}
