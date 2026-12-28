import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { type AdeRunSummary, archiveRunRpc, deleteRunRpc } from "../../shared/contracts";
import { relativeTime } from "../lib/queue-helpers";
import { filterRuns } from "../lib/run-board-helpers";
import { spacing } from "../lib/ui-tokens";
import { outcomeText } from "../lib/work-helpers";
import { Group, JobRow } from "./JobRow";
import { SwipeRow } from "./SwipeRow";
import { ActionButton, fontSizes, SearchBar } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

const FINISHED_SHOWN = 10;

/** Jobs that have ended, and behind a button those that were put away. Swipe left to delete, right to archive or to bring back. */
export function FinishedRows({
  finished,
  archived,
  hostId,
  now,
  theme,
  touch,
  onOpen,
}: {
  finished: readonly AdeRunSummary[];
  archived: readonly AdeRunSummary[];
  hostId: string;
  now: number;
  theme: Theme;
  touch: boolean;
  onOpen: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [wantsArchive, setWantsArchive] = useState(false);
  const [search, setSearch] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const { base } = fontSizes(theme);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["ade", "runs", hostId] });
  const onError = (err: unknown) => toast.error(err instanceof Error ? err.message : String(err));
  const deleteRun = useRpc(deleteRunRpc);
  const remove = useMutation({
    mutationFn: (runId: string) => deleteRun({ runId }),
    onSuccess: () => {
      toast.show("Đã xóa việc");
      void refresh();
    },
    onError,
  });
  const archiveRun = useRpc(archiveRunRpc);
  const archive = useMutation({
    mutationFn: archiveRun,
    onSuccess: (_result, input) => {
      toast.show(input.archived ? "Đã lưu trữ việc" : "Đã đưa việc về danh sách");
      void refresh();
    },
    onError,
  });

  // The last job that was put away may be gone.
  const inArchive = wantsArchive && archived.length > 0;
  const jobs = inArchive ? archived : finished;
  const searching = inArchive || showAll;
  const shown = searching ? filterRuns(jobs, search) : jobs.slice(0, FINISHED_SHOWN);
  const switchTo = (toArchive: boolean) => {
    setWantsArchive(toArchive);
    setSearch("");
    setAsked(null);
  };

  if (finished.length + archived.length === 0) return null;
  return (
    <Group
      title={inArchive ? "Đã lưu trữ" : "Đã xong"}
      note={jobs.length > 0 ? `gạt trái để xóa, gạt phải để ${inArchive ? "đưa về danh sách" : "lưu trữ"}` : null}
      theme={theme}
    >
      {searching ? <SearchBar value={search} onChangeText={setSearch} placeholder="Tìm theo tên, yêu cầu hoặc mã việc" theme={theme} touch={touch} /> : null}
      {shown.map((run) =>
        asked === run.id ? (
          <View key={run.id} style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 58, paddingHorizontal: spacing.md }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: base }}>
              {run.title}
            </Text>
            <ActionButton label="Xóa việc này" variant="danger" compact touch={touch} theme={theme} disabled={remove.isPending} onPress={() => remove.mutate(run.id)} />
            <ActionButton label="Giữ lại" variant="ghost" compact touch={touch} theme={theme} onPress={() => setAsked(null)} />
          </View>
        ) : (
          <SwipeRow
            key={run.id}
            archiveLabel={inArchive ? "Đưa về danh sách" : "Lưu trữ"}
            onDelete={() => setAsked(run.id)}
            onArchive={() => archive.mutateAsync({ runId: run.id, archived: !inArchive })}
            theme={theme}
          >
            {(press) => (
              <JobRow
                title={run.title}
                about={outcomeText(run)}
                bad={run.status === "failed"}
                right={relativeTime(run.updatedAt, now)}
                touch={touch}
                theme={theme}
                onPress={() => press(() => onOpen(run.id))}
              />
            )}
          </SwipeRow>
        ),
      )}
      {searching && shown.length === 0 ? <Text style={{ padding: spacing.md, color: theme.colors.foregroundMuted, fontSize: base }}>Không có việc nào khớp.</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {!searching && finished.length > FINISHED_SHOWN ? (
          <ActionButton label={`Xem cả ${finished.length} việc`} variant="ghost" touch={touch} theme={theme} onPress={() => setShowAll(true)} />
        ) : null}
        {inArchive ? (
          <ActionButton label="Quay lại việc đã xong" variant="ghost" touch={touch} theme={theme} onPress={() => switchTo(false)} />
        ) : archived.length > 0 ? (
          <ActionButton label={`Đã lưu trữ (${archived.length})`} variant="ghost" touch={touch} theme={theme} onPress={() => switchTo(true)} />
        ) : null}
      </View>
    </Group>
  );
}
