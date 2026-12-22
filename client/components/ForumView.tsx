import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRun, forumPostRpc } from "../../shared/contracts";
import type { ForumPost } from "../../shared/forum";
import { isTerminalRunStatus } from "../lib/ade-helpers";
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

type Theme = PluginSurfaceProps["theme"];

function formatTime(iso: string): string {
  return iso.replace("T", " ").slice(5, 19);
}

const KIND_LABEL: Record<ForumPost["kind"], string> = {
  proposal: "Đề xuất",
  critique: "Phản biện",
  synthesis: "Tổng hợp",
  progress: "Tiến độ",
  review: "Đánh giá",
  fix: "Sửa lỗi",
  reply: "Trả lời",
  status: "Trạng thái",
  proof: "Chứng minh",
  verification: "Cổng duyệt chứng minh",
};

function ThreadListItem({
  summary,
  active,
  theme,
  onPress,
}: {
  summary: ForumThreadSummary;
  active: boolean;
  theme: Theme;
  onPress: () => void;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const { thread } = summary;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        padding: 10,
        borderRadius: 8,
        gap: 4,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
      }}
    >
      <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
        {thread.kind === "debate" ? "💬 " : thread.kind === "general" ? "📣 " : thread.kind === "formal" ? "∀ " : "🛠 "}
        {thread.title}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        <StatusBadge label={forumThreadStatusLabel(thread.status)} tone={forumThreadTone(thread.status)} theme={theme} />
        {summary.partsTotal !== undefined ? (
          <StatusBadge
            label={`Phần ${summary.partsCompleted ?? 0}/${summary.partsTotal}`}
            tone="neutral"
            theme={theme}
          />
        ) : null}
        {summary.openIssues > 0 ? (
          <StatusBadge label={`${summary.openIssues} vấn đề còn mở`} tone="warning" theme={theme} />
        ) : null}
        {summary.runningCount > 0 ? <StatusBadge label="đang soạn…" tone="accent" theme={theme} /> : null}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {summary.postCount} bài viết
        {summary.lastPost ? ` · ${formatTime(summary.lastPost.createdAt)}` : ""}
      </Text>
    </Pressable>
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
}: {
  post: ForumPost;
  depth: 0 | 1;
  parent?: ForumPost;
  theme: Theme;
  canReply: boolean;
  onReply: (post: ForumPost) => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const hasMore = post.body.trim().length > 0 && post.body.trim() !== post.summary.trim();

  return (
    <View
      style={{
        marginLeft: depth === 1 ? 20 : 0,
        padding: 10,
        borderRadius: 10,
        gap: 6,
        backgroundColor: post.authorRole === "human" ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderLeftWidth: depth === 1 ? 3 : 1,
        borderColor: theme.colors.border,
        borderLeftColor: depth === 1 ? theme.colors.accent : theme.colors.border,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <StatusBadge label={forumRoleLabel(post.authorRole)} tone={forumRoleTone(post.authorRole)} theme={theme} />
        <Text style={{ color: theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
          {KIND_LABEL[post.kind]}
          {post.partId ? ` · ${post.partId}` : ""}
        </Text>
        {post.verdict ? (
          <StatusBadge label={forumVerdictLabel(post.verdict)} tone={forumVerdictTone(post.verdict)} theme={theme} />
        ) : null}
        {post.status === "running" ? <StatusBadge label="đang soạn…" tone="accent" theme={theme} /> : null}
        {post.status === "failed" ? <StatusBadge label="thất bại" tone="danger" theme={theme} /> : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{formatTime(post.createdAt)}</Text>
      </View>

      {parent ? (
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          ↳ trả lời {forumRoleLabel(parent.authorRole).toLowerCase()}: {parent.summary}
        </Text>
      ) : null}

      <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>{post.summary || post.body}</Text>

      {expanded && hasMore ? (
        <View
          style={{
            padding: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Markdown>{post.body}</Markdown>
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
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

  useEffect(() => {
    if (!selectedThreadId || !summaries.some((s) => s.thread.id === selectedThreadId)) {
      setSelectedThreadId(pickDefaultThreadId(summaries));
    }
  }, [summaries, selectedThreadId]);

  const canReply = !isTerminalRunStatus(run.status);
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;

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
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>
        {isTerminalRunStatus(run.status)
          ? "Lượt chạy này không có bài viết trên diễn đàn (có thể được tạo trước khi có chế độ diễn đàn)."
          : "Đang chờ các agent mở chủ đề đầu tiên…"}
      </Text>
    );
  }

  const selected = summaries.find((s) => s.thread.id === selectedThreadId) ?? summaries[0]!;
  const laidOut = layoutThreadPosts(run.forum.posts, selected.thread.id);

  return (
    <View style={{ flexDirection: compact ? "column" : "row", gap: 12, alignItems: "flex-start" }}>
      <View style={{ width: compact ? "100%" : 260, gap: 8 }}>
        {summaries.map((s) => (
          <ThreadListItem
            key={s.thread.id}
            summary={s}
            active={s.thread.id === selected.thread.id}
            theme={theme}
            onPress={() => {
              setSelectedThreadId(s.thread.id);
              setReplyTo(null);
            }}
          />
        ))}
      </View>

      <View style={{ flex: compact ? undefined : 1, width: compact ? "100%" : undefined, gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "700" }}>
          {selected.thread.title}
        </Text>
        {laidOut.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseSize }}>Chưa có bài viết.</Text>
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
              {...(navigation
                ? { onOpenAgent: (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) }
                : {})}
            />
          ))
        )}

        {canReply ? (
          <View
            style={{
              gap: 6,
              padding: 10,
              borderRadius: 10,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            {replyTo ? (
              <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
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
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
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
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 8,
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
  );
}
