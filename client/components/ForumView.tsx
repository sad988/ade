import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, forumPostRpc } from "../../shared/contracts";
import type { ForumPost, ForumPostKind, ForumThreadKind } from "../../shared/forum";
import { isTerminalRunStatus } from "../lib/ade-helpers";
import { progressRatio } from "../lib/run-board-helpers";
import { radius, rail, spacing } from "../lib/ui-tokens";
import {
  forumRoleLabel,
  forumRoleTone,
  forumThreadStatusLabel,
  forumThreadTone,
  forumVerdictLabel,
  forumVerdictTone,
  layoutThreadPosts,
  pickDefaultThreadId,
  summarizeThreads,
  type ForumThreadSummary,
} from "../lib/forum-helpers";
import { StatusBadge } from "./StatusBadge";
import {
  EmptyState,
  FilterChip,
  MetricPill,
  ProgressBar,
  StatusDot,
  toneColors,
  type UiTone,
} from "./ui-primitives";

type Theme = PluginSurfaceProps["theme"];
type Verbosity = "simple" | "standard" | "detailed";

const VERBOSITY_OPTIONS: readonly { value: Verbosity; label: string }[] = [
  { value: "simple", label: "Đơn giản" },
  { value: "standard", label: "Tiêu chuẩn" },
  { value: "detailed", label: "Chi tiết" },
];

const THREAD_KIND_META: Record<ForumThreadKind, { icon: string; tone: UiTone }> = {
  debate: { icon: "MessagesSquare", tone: "accent" },
  formal: { icon: "ShieldCheck", tone: "success" },
  task: { icon: "Hammer", tone: "accent" },
  general: { icon: "Megaphone", tone: "neutral" },
};

const KIND_META: Record<ForumPostKind, { label: string; icon: string; tone: UiTone }> = {
  proposal: { label: "Đề xuất", icon: "Lightbulb", tone: "accent" },
  critique: { label: "Phản biện", icon: "AlertCircle", tone: "warning" },
  synthesis: { label: "Tổng hợp", icon: "Layers", tone: "success" },
  progress: { label: "Tiến độ", icon: "Activity", tone: "accent" },
  review: { label: "Đánh giá", icon: "ClipboardCheck", tone: "warning" },
  fix: { label: "Sửa lỗi", icon: "Wrench", tone: "warning" },
  reply: { label: "Trả lời", icon: "Reply", tone: "neutral" },
  status: { label: "Trạng thái", icon: "Info", tone: "neutral" },
  proof: { label: "Chứng minh", icon: "ShieldCheck", tone: "success" },
  verification: { label: "Cổng duyệt chứng minh", icon: "BadgeCheck", tone: "success" },
};

function formatTime(iso: string): string {
  return iso.replace("T", " ").slice(5, 19);
}

function runningLabel(count: number): string {
  return count === 1 ? "1 đang soạn" : `${count} đang soạn`;
}

function ThreadListItem({
  summary,
  active,
  theme,
  onPress,
  verbosity,
}: {
  summary: ForumThreadSummary;
  active: boolean;
  theme: Theme;
  onPress: () => void;
  verbosity: Verbosity;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const { thread } = summary;
  const kind = THREAD_KIND_META[thread.kind];
  const kindColors = toneColors(theme, kind.tone);
  const showDetails = verbosity !== "simple";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={({ pressed }) => ({
        padding: spacing.md,
        borderRadius: radius.md,
        gap: spacing.xs,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.sm }}>
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: radius.md,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: kindColors.bg,
            borderWidth: 1,
            borderColor: kindColors.border,
          }}
        >
          <Icon name={kind.icon} size={15} color={kindColors.fg} />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
            {thread.title}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <StatusBadge label={forumThreadStatusLabel(thread.status)} tone={forumThreadTone(thread.status)} theme={theme} />
            {showDetails && summary.partsTotal !== undefined ? (
              <StatusBadge
                label={`Phần ${summary.partsCompleted ?? 0}/${summary.partsTotal}`}
                tone="neutral"
                theme={theme}
              />
            ) : null}
            {showDetails && summary.openIssues > 0 ? (
              <StatusBadge label={`${summary.openIssues} vấn đề còn mở`} tone="warning" theme={theme} />
            ) : null}
            {summary.runningCount > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <StatusDot color={theme.colors.accent} pulse />
                <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
                  {runningLabel(summary.runningCount)}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {summary.postCount} bài viết
        {summary.lastPost ? ` · ${formatTime(summary.lastPost.createdAt)}` : ""}
      </Text>
    </Pressable>
  );
}

function ThreadChipStrip({
  summaries,
  selectedThreadId,
  theme,
  onSelect,
}: {
  summaries: ForumThreadSummary[];
  selectedThreadId: string;
  theme: Theme;
  onSelect: (threadId: string) => void;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0 }}
      contentContainerStyle={{ gap: spacing.sm, paddingRight: spacing.md }}
    >
      {summaries.map((summary) => {
        const { thread } = summary;
        const active = thread.id === selectedThreadId;
        const kind = THREAD_KIND_META[thread.kind];
        const activeTone = kind.tone === "neutral" ? "accent" : kind.tone;
        const colors = toneColors(theme, active ? activeTone : "neutral");
        return (
          <Pressable
            key={thread.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(thread.id)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: spacing.xs,
              maxWidth: 220,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm - 1,
              borderRadius: radius.pill,
              borderWidth: 1,
              borderColor: active ? colors.border : theme.colors.border,
              backgroundColor: active ? colors.bg : theme.colors.surface1,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Icon name={kind.icon} size={13} color={colors.fg} />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: active ? colors.fg : theme.colors.foreground,
                fontSize: smSize,
                fontWeight: active ? "700" : "600",
              }}
            >
              {thread.title}
            </Text>
            {summary.runningCount > 0 ? <StatusDot color={theme.colors.accent} pulse /> : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "700" }}>
              {summary.postCount}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function ThreadMetrics({ summary, theme }: { summary: ForumThreadSummary; theme: Theme }) {
  const smSize = theme.fontSize?.sm ?? 12;
  const partsTotal = summary.partsTotal;
  const partsCompleted = summary.partsCompleted ?? 0;
  const hasParts = partsTotal !== undefined && partsTotal > 0;
  const ratio = hasParts ? progressRatio(partsCompleted, partsTotal) : undefined;
  const progressColor =
    hasParts && partsCompleted >= partsTotal
      ? theme.colors.statusSuccess
      : summary.openIssues > 0
        ? theme.colors.statusWarning
        : theme.colors.accent;

  return (
    <View
      style={{
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.md,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.xs }}>
        <MetricPill icon="FileText" label={`${summary.postCount} bài viết`} theme={theme} />
        {summary.runningCount > 0 ? (
          <MetricPill icon="Activity" label={runningLabel(summary.runningCount)} theme={theme} tone="accent" />
        ) : null}
        {summary.openIssues > 0 ? (
          <MetricPill icon="AlertCircle" label={`${summary.openIssues} vấn đề mở`} theme={theme} tone="warning" />
        ) : null}
        {hasParts ? (
          <MetricPill
            icon="ListChecks"
            label={`Phần ${partsCompleted}/${partsTotal}`}
            theme={theme}
            tone={partsCompleted >= partsTotal ? "success" : "accent"}
          />
        ) : null}
      </View>
      {ratio !== undefined ? (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Tiến độ phần</Text>
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
              {Math.round(ratio * 100)}%
            </Text>
          </View>
          <ProgressBar ratio={ratio} theme={theme} color={progressColor} height={6} />
        </View>
      ) : null}
    </View>
  );
}

function PostCard({
  post,
  depth,
  parent,
  theme,
  canReply,
  onReply,
  onOpenAgent,
  verbosity,
}: {
  post: ForumPost;
  depth: 0 | 1;
  parent?: ForumPost;
  theme: Theme;
  canReply: boolean;
  onReply: (post: ForumPost) => void;
  onOpenAgent?: (agentId: string) => void;
  verbosity: Verbosity;
}) {
  const [expanded, setExpanded] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const kind = KIND_META[post.kind];
  const kindColors = toneColors(theme, kind.tone);
  const railColor = toneColors(theme, forumRoleTone(post.authorRole)).fg;
  const hasMore = post.body.trim().length > 0 && post.body.trim() !== post.summary.trim();
  const showKindText = verbosity !== "simple";

  return (
    <View
      style={{
        marginLeft: depth === 1 ? spacing.xl + spacing.xs : 0,
        borderRadius: radius.lg,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: post.authorRole === "human" ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View style={{ width: rail.width, backgroundColor: railColor }} />
      <View style={{ flex: 1, padding: spacing.md, gap: spacing.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <StatusBadge label={forumRoleLabel(post.authorRole)} tone={forumRoleTone(post.authorRole)} theme={theme} />
          <Icon name={kind.icon} size={13} color={kindColors.fg} />
          {showKindText ? (
            <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
              {kind.label}
              {post.partId ? ` · ${post.partId}` : ""}
            </Text>
          ) : null}
          {post.verdict ? (
            <StatusBadge label={forumVerdictLabel(post.verdict)} tone={forumVerdictTone(post.verdict)} theme={theme} />
          ) : null}
          {post.status === "running" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <StatusDot color={theme.colors.accent} pulse />
              <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>đang soạn…</Text>
            </View>
          ) : null}
          {post.status === "failed" ? <StatusBadge label="thất bại" tone="danger" theme={theme} /> : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{formatTime(post.createdAt)}</Text>
        </View>

        {verbosity === "detailed" ? (
          <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {[
              post.provider ? `Mô hình: ${post.provider}` : null,
              post.agentId ? `Agent: ${post.agentId}` : null,
              post.consumedAt ? `Đã tiếp nhận ${formatTime(post.consumedAt)}` : null,
              `Bài viết: ${post.id}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}

        {parent ? (
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            ↳ trả lời {forumRoleLabel(parent.authorRole).toLowerCase()}: {parent.summary}
          </Text>
        ) : null}

        <Text numberOfLines={verbosity === "simple" ? 2 : undefined} style={{ color: theme.colors.foreground, fontSize: baseSize }}>
          {post.summary || post.body}
        </Text>

        {expanded && hasMore ? (
          <View
            style={{
              padding: spacing.sm,
              borderRadius: radius.md,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Markdown>{post.body}</Markdown>
          </View>
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.md }}>
          {hasMore ? (
            <Pressable accessibilityRole="button" onPress={() => setExpanded((v) => !v)}>
              <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>
                {expanded ? "Thu gọn" : "Xem đầy đủ"}
              </Text>
            </Pressable>
          ) : null}
          {canReply ? (
            <Pressable accessibilityRole="button" onPress={() => onReply(post)}>
              <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>Trả lời</Text>
            </Pressable>
          ) : null}
          {post.agentId && onOpenAgent ? (
            <Pressable accessibilityRole="button" onPress={() => onOpenAgent(post.agentId!)}>
              <Text style={{ color: theme.colors.accent, fontSize: smSize, fontWeight: "600" }}>Mở agent</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

export function ForumView({
  run,
  theme,
  hostId,
  compact,
  navigation,
}: {
  run: AdeRun;
  theme: Theme;
  hostId: string;
  compact: boolean;
  navigation: PluginSurfaceProps["navigation"];
}) {
  const toast = useToast();
  const postReply = useRpc(forumPostRpc);
  const summaries = useMemo(() => summarizeThreads(run), [run]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | undefined>(() =>
    pickDefaultThreadId(summaries),
  );
  const [replyTo, setReplyTo] = useState<ForumPost | null>(null);
  const [draft, setDraft] = useState("");
  const [verbosity, setVerbosity] = useState<Verbosity>("standard");

  useEffect(() => {
    if (!selectedThreadId || !summaries.some((s) => s.thread.id === selectedThreadId)) {
      setSelectedThreadId(pickDefaultThreadId(summaries));
    }
  }, [summaries, selectedThreadId]);

  const canReply = !isTerminalRunStatus(run.status);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const postTotal = summaries.reduce((total, s) => total + s.postCount, 0);
  const runningTotal = summaries.reduce((total, s) => total + s.runningCount, 0);

  const replyMutation = useMutation({
    mutationFn: (input: { threadId: string; parentId?: string; body: string }) =>
      postReply({ runId: run.id, ...input }),
    onSuccess: () => {
      setDraft("");
      setReplyTo(null);
      toast.show("Đã đăng trả lời lên diễn đàn", { variant: "success" });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  if (summaries.length === 0) {
    return (
      <EmptyState
        icon="MessagesSquare"
        title="Chưa có chủ đề diễn đàn"
        message={
          isTerminalRunStatus(run.status)
            ? "Lượt chạy này không có bài viết trên diễn đàn (có thể được tạo trước khi có chế độ diễn đàn)."
            : "Đang chờ các agent mở chủ đề đầu tiên…"
        }
        theme={theme}
      />
    );
  }

  const selected = summaries.find((s) => s.thread.id === selectedThreadId) ?? summaries[0]!;
  const laidOut = layoutThreadPosts(run.forum.posts, selected.thread.id);
  const selectedKind = THREAD_KIND_META[selected.thread.kind];
  const selectedKindColors = toneColors(theme, selectedKind.tone);

  return (
    <View style={{ gap: spacing.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: spacing.sm,
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "800" }}>
            Diễn đàn
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {summaries.length} chủ đề · {postTotal} bài viết
            {runningTotal > 0 ? ` · ${runningLabel(runningTotal)}` : ""}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Mức chi tiết</Text>
          {VERBOSITY_OPTIONS.map((option) => (
            <FilterChip
              key={option.value}
              label={option.label}
              active={verbosity === option.value}
              onPress={() => setVerbosity(option.value)}
              theme={theme}
            />
          ))}
        </View>
      </View>

      <View style={{ flexDirection: compact ? "column" : "row", gap: spacing.md, alignItems: "flex-start" }}>
        {compact ? (
          <View style={{ width: "100%" }}>
            <ThreadChipStrip
              summaries={summaries}
              selectedThreadId={selected.thread.id}
              theme={theme}
              onSelect={(threadId) => {
                setSelectedThreadId(threadId);
                setReplyTo(null);
              }}
            />
          </View>
        ) : (
          <View style={{ width: 260, gap: spacing.sm }}>
            {summaries.map((s) => (
              <ThreadListItem
                key={s.thread.id}
                summary={s}
                active={s.thread.id === selected.thread.id}
                theme={theme}
                verbosity={verbosity}
                onPress={() => {
                  setSelectedThreadId(s.thread.id);
                  setReplyTo(null);
                }}
              />
            ))}
          </View>
        )}

        <View style={{ flex: compact ? undefined : 1, width: compact ? "100%" : undefined, gap: spacing.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.sm }}>
            <Icon name={selectedKind.icon} size={16} color={selectedKindColors.fg} />
            <Text
              numberOfLines={2}
              style={{
                flexShrink: 1,
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.lg ?? 16,
                fontWeight: "800",
              }}
            >
              {selected.thread.title}
            </Text>
            <StatusBadge
              label={forumThreadStatusLabel(selected.thread.status)}
              tone={forumThreadTone(selected.thread.status)}
              theme={theme}
            />
          </View>
          <ThreadMetrics summary={selected} theme={theme} />
          {laidOut.length === 0 ? (
            <EmptyState icon="MessageSquare" title="Chưa có bài viết" theme={theme} />
          ) : (
            laidOut.map(({ post, depth, parent }) => (
              <PostCard
                key={post.id}
                post={post}
                depth={depth}
                {...(parent ? { parent } : {})}
                theme={theme}
                canReply={canReply}
                onReply={setReplyTo}
                verbosity={verbosity}
                {...(navigation
                  ? { onOpenAgent: (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) }
                  : {})}
              />
            ))
          )}

          {canReply ? (
            <View
              style={{
                gap: spacing.xs,
                padding: spacing.md,
                borderRadius: radius.lg,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              {replyTo ? (
                <View style={{ flexDirection: "row", gap: spacing.sm, alignItems: "center" }}>
                  <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: smSize }}>
                    Trả lời {forumRoleLabel(replyTo.authorRole).toLowerCase()}: {replyTo.summary}
                  </Text>
                  <Pressable accessibilityRole="button" onPress={() => setReplyTo(null)}>
                    <Text style={{ color: theme.colors.accent, fontSize: smSize }}>Bỏ</Text>
                  </Pressable>
                </View>
              ) : null}
              <TextInput
                value={draft}
                onChangeText={setDraft}
                multiline
                placeholder="Góp ý cho agent — sẽ được đưa vào lượt làm việc kế tiếp của chủ đề này…"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  minHeight: 60,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: radius.md,
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                  fontSize: baseSize,
                }}
              />
              <Pressable
                accessibilityRole="button"
                disabled={!draft.trim() || replyMutation.isPending}
                onPress={() =>
                  replyMutation.mutate({
                    threadId: selected.thread.id,
                    ...(replyTo ? { parentId: replyTo.id } : {}),
                    body: draft.trim(),
                  })
                }
                style={{
                  alignSelf: "flex-end",
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm - 2,
                  borderRadius: radius.md,
                  backgroundColor: theme.colors.accent,
                  opacity: !draft.trim() || replyMutation.isPending ? 0.5 : 1,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: smSize, fontWeight: "700" }}>
                  {replyMutation.isPending ? "Đang đăng…" : "Đăng"}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
