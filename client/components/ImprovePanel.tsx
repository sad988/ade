import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { type ImproveView, improveViewRpc, removeLessonRpc } from "../../shared/contracts";
import { IMPROVE_METRIC_LABELS, type Lesson } from "../../shared/improve";
import { adeChangeText, changeText, lessonText, metricText, REVIEW_STATUS } from "../lib/improve-helpers";
import { relativeTime } from "../lib/queue-helpers";
import { spacing } from "../lib/ui-tokens";
import { Group } from "./JobRow";
import { TopBar } from "./TopBar";
import { ActionButton, fontSizes } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

const REFRESH_MS = 30_000;

function Entry({ title, about, theme, children }: { title: string; about: string; theme: Theme; children?: ReactNode }) {
  const { sm, base } = fontSizes(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: spacing.md, paddingHorizontal: spacing.md, paddingVertical: 10 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: base }}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{about}</Text>
      </View>
      {children}
    </View>
  );
}

function Numbers({ view, theme }: { view: ImproveView; theme: Theme }) {
  const { sm, base, xl } = fontSizes(theme);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.lg, paddingHorizontal: spacing.md, paddingVertical: spacing.sm }}>
      {view.numbers.map(({ metric, now, before }) => {
        const { text, better } = changeText(now, before);
        const color = better === null ? theme.colors.foregroundMuted : better ? theme.colors.statusSuccess : theme.colors.statusDanger;
        return (
          <View key={metric} style={{ flexGrow: 1, flexBasis: 200, gap: 2 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{IMPROVE_METRIC_LABELS[metric]}</Text>
            <Text style={{ color: theme.colors.foreground, fontSize: xl, fontWeight: "600" }}>{metricText(metric, now)}</Text>
            <Text style={{ color, fontSize: base }}>{text}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** What ADE learned from its jobs and what it did with it. ADE acts by itself; the person can take a lesson back. */
export function ImprovePanel({ theme, host, touch, onBack, onOpenRun }: {
  theme: Theme;
  host: PluginHostProps["host"];
  touch: boolean;
  onBack: () => void;
  onOpenRun: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const queryKey = ["ade", "improve", host.id];
  const load = useRpc(improveViewRpc);
  const remove = useRpc(removeLessonRpc);
  const { data: view, error } = useQuery({ queryKey, queryFn: () => load({}), refetchInterval: REFRESH_MS });
  const removal = useMutation({
    mutationFn: (id: string) => remove({ id }),
    onSuccess: (next) => queryClient.setQueryData<ImproveView>(queryKey, next),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const muted = { paddingHorizontal: spacing.md, color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).base };
  const lesson = (item: Lesson) => (
    <Entry key={item.id} title={item.note} about={lessonText(item)} theme={theme}>
      {item.status === "removed" ? null : (
        <ActionButton label="Gỡ" accessibilityLabel={`Gỡ bài học ${item.id}`} compact touch={touch} theme={theme} disabled={removal.isPending} onPress={() => removal.mutate(item.id)} />
      )}
    </Entry>
  );
  const inUse = view?.lessons.filter(({ status }) => status !== "removed") ?? [];
  const removed = view?.lessons.filter(({ status }) => status === "removed") ?? [];

  return (
    <View style={{ flex: 1 }}>
      <TopBar title="Cải tiến ADE" onBack={onBack} theme={theme} touch={touch} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: touch ? spacing.sm : 28, paddingTop: 6, paddingBottom: 40 }}>
        <View style={{ width: "100%", maxWidth: 1080, alignSelf: "center", gap: 26 }}>
          {view ? null : error ? <Text style={muted}>Không tải được: {error.message}</Text> : <Loading />}
          {view ? (
            <>
              <Group title={`${view.jobs} job gần nhất`} note="so với các job ngay trước đó, càng thấp càng tốt" theme={theme}>
                {view.jobs > 0 ? <Numbers view={view} theme={theme} /> : <Text style={muted}>Chưa có job nào xong để đo.</Text>}
              </Group>
              <Group title="Bài học đang dùng" note="áp dụng cho mọi dự án, tự gỡ khi không có ích" theme={theme}>
                {inUse.length > 0 ? inUse.map(lesson) : <Text style={muted}>Chưa có bài học nào. ADE tự thêm sau khi đọc job đã xong.</Text>}
              </Group>
              {view.changes.length > 0 ? (
                <Group title="Sửa code ADE" theme={theme}>
                  {view.changes.map((change) => (
                    <Entry key={change.id} title={change.title} about={`${change.problem}\n${adeChangeText(change)}`} theme={theme}>
                      {change.jobId && change.jobStatus ? <ActionButton label="Mở job" compact touch={touch} theme={theme} onPress={() => onOpenRun(change.jobId!)} /> : null}
                    </Entry>
                  ))}
                </Group>
              ) : null}
              {view.reviews.length > 0 ? (
                <Group title="Job đã đọc" theme={theme}>
                  {view.reviews.map((review) => (
                    <Entry
                      key={review.runId}
                      title={`${review.project} · ${review.title}`}
                      about={`${[REVIEW_STATUS[review.status], review.text].filter(Boolean).join(": ")}\n${relativeTime(review.at)}`}
                      theme={theme}
                    >
                      <ActionButton label="Mở job" compact touch={touch} theme={theme} onPress={() => onOpenRun(review.runId)} />
                    </Entry>
                  ))}
                </Group>
              ) : null}
              {removed.length > 0 ? (
                <Group title="Bài học đã gỡ" theme={theme}>
                  {removed.map(lesson)}
                </Group>
              ) : null}
            </>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}
