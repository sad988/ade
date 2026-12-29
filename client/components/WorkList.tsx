import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type AdeRunSummary, getRunRpc, type QueueState, setQueuePausedRpc } from "../../shared/contracts";
import { askingFlows } from "../lib/flow-helpers";
import { spacing } from "../lib/ui-tokens";
import { elapsedText, flowStrip, groupWork, pauseText, progressText, runningText } from "../lib/work-helpers";
import { ResultQuestion } from "./AskCard";
import { FinishedRows } from "./FinishedRows";
import { FlowStrip } from "./FlowMarks";
import { FlowQuestion } from "./FlowQuestion";
import { Group, JobRow } from "./JobRow";
import { Menu } from "./Menu";
import { TopBar } from "./TopBar";
import { ActionButton, fontSizes, IconButton } from "./ui-primitives";
import { WaitingRows } from "./WaitingRows";

type Theme = PluginHostProps["theme"];

const ALL_PROJECTS = "Mọi dự án";

/** The questions of one job, answered without opening it. */
function JobQuestions({ run, hostId, theme, touch, onOpen }: { run: AdeRunSummary; hostId: string; theme: Theme; touch: boolean; onOpen: () => void }) {
  const getRun = useRpc(getRunRpc);
  const { data } = useQuery({ queryKey: ["ade", "run", hostId, run.id], queryFn: () => getRun({ runId: run.id }) });
  const full = data?.run;
  if (!full) return null;
  const from = (
    <>
      <Text accessibilityRole="link" onPress={onOpen} style={{ textDecorationLine: "underline" }}>
        {run.title}
      </Text>
      {run.projects?.length ? ` trong ${run.projects.join(", ")}` : ""}
    </>
  );
  return (
    <>
      {askingFlows(full).map((flow) => (
        <FlowQuestion key={`${flow.id}-${flow.question?.askedAt}`} run={full} flow={flow} theme={theme} touch={touch} from={from} />
      ))}
      <ResultQuestion run={full} theme={theme} touch={touch} from={from} />
    </>
  );
}

function Progress({ run, theme }: { run: AdeRunSummary; theme: Theme }) {
  const marks = flowStrip(run);
  return (
    <View style={{ gap: 5 }}>
      {marks.length > 0 ? <FlowStrip marks={marks} theme={theme} /> : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).sm }}>{progressText(run)}</Text>
    </View>
  );
}

/** Every job in one list: what needs the person, what runs, what waits, what is done. */
export function WorkList({
  runs,
  project: ownProject,
  loading,
  queue,
  now,
  host,
  theme,
  touch,
  onOpen,
  onEditWaiting,
  onNew,
  onConfig,
  onImprove,
}: {
  runs: readonly AdeRunSummary[];
  /** The project whose jobs are shown first. */
  project?: string;
  loading: boolean;
  queue: QueueState | null;
  now: number;
  host: PluginHostProps["host"];
  theme: Theme;
  touch: boolean;
  onOpen: (runId: string) => void;
  onEditWaiting: (runId: string) => void;
  onNew: () => void;
  onConfig: () => void;
  onImprove: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [project, setProject] = useState<string | null>(ownProject ?? null);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const { base } = fontSizes(theme);

  const setPaused = useRpc(setQueuePausedRpc);
  const pause = useMutation({
    mutationFn: (paused: boolean) => setPaused({ paused }),
    onSuccess: (result) => queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", host.id], result),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const projects = useMemo(() => [...new Set([...(ownProject ? [ownProject] : []), ...runs.flatMap((run) => run.projects ?? [])])].sort(), [runs, ownProject]);
  // The last job of the chosen project may be gone.
  const chosen = project && projects.includes(project) ? project : null;
  const { asking, running, waiting, finished, archived } = useMemo(() => groupWork(runs, queue, chosen), [runs, queue, chosen]);
  const empty = asking.length + running.length + waiting.length + finished.length + archived.length === 0;
  const gutter = touch ? spacing.sm : 28;

  return (
    <View style={{ flex: 1 }}>
      <TopBar
        title="Việc"
        theme={theme}
        touch={touch}
        beside={
          projects.length > 1 ? (
            <ActionButton label={chosen ?? ALL_PROJECTS} iconAfter="ChevronDown" accessibilityLabel={`Lọc theo dự án: ${chosen ?? ALL_PROJECTS}`} variant="ghost" touch={touch} theme={theme} onPress={() => setProjectsOpen(true)} />
          ) : null
        }
      >
        {queue ? (
          <ActionButton
            label={queue.paused ? "Chạy tiếp" : "Tạm dừng"}
            accessibilityLabel={queue.paused ? "Chạy tiếp hàng đợi" : "Tạm dừng hàng đợi"}
            variant={queue.paused ? "secondary" : "ghost"}
            touch={touch}
            theme={theme}
            disabled={pause.isPending}
            onPress={() => pause.mutate(!queue.paused)}
          />
        ) : null}
        <IconButton icon="Activity" label="Cải tiến ADE" onPress={onImprove} theme={theme} touch={touch} />
        <IconButton icon="SlidersHorizontal" label="Cấu hình dự án" onPress={onConfig} theme={theme} touch={touch} />
        {touch ? null : <ActionButton label="Việc mới" variant="primary" theme={theme} onPress={onNew} />}
      </TopBar>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: gutter, paddingTop: 6, paddingBottom: touch ? 88 : 40 }}>
        <View style={{ width: "100%", maxWidth: 1080, alignSelf: "center", gap: 26 }}>
          {loading ? <Loading /> : null}
          {queue && !queue.engineReady ? (
            <Text style={{ paddingHorizontal: spacing.md, color: theme.colors.foregroundMuted, fontSize: base }}>ADE đang khởi động và chạy tiếp các việc dở dang…</Text>
          ) : null}
          {!loading && empty ? (
            <Text style={{ paddingHorizontal: spacing.md, paddingVertical: 32, color: theme.colors.foregroundMuted, fontSize: base }}>
              Chưa có việc nào. Bấm Việc mới để giao việc đầu tiên cho ADE.
            </Text>
          ) : null}

          {asking.length > 0 ? (
            <Group title="Cần bạn trả lời" theme={theme}>
              <View style={{ gap: spacing.sm }}>
                {asking.map((run) => (
                  <JobQuestions key={run.id} run={run} hostId={host.id} theme={theme} touch={touch} onOpen={() => onOpen(run.id)} />
                ))}
              </View>
            </Group>
          ) : null}

          {running.length > 0 ? (
            <Group title="Đang chạy" note={queue ? runningText(queue) : null} theme={theme}>
              {running.map((run) => (
                <JobRow
                  key={run.id}
                  title={run.title}
                  about={run.projects?.join(", ") ?? ""}
                  middle={<Progress run={run} theme={theme} />}
                  right={run.startedAt ? elapsedText(run.startedAt, now) : ""}
                  touch={touch}
                  theme={theme}
                  onPress={() => onOpen(run.id)}
                />
              ))}
            </Group>
          ) : null}

          {waiting.length > 0 || queue?.paused ? (
            <Group title="Đang chờ" note={(queue && pauseText(queue)) ?? (waiting.length > 1 ? "kéo để đổi thứ tự" : null)} theme={theme}>
              <WaitingRows
                runs={waiting}
                allRuns={runs}
                queue={queue}
                hostId={host.id}
                theme={theme}
                touch={touch}
                onOpen={(run) => (run.status === "queued" && !run.startedAt ? onEditWaiting(run.id) : onOpen(run.id))}
              />
            </Group>
          ) : null}

          <FinishedRows finished={finished} archived={archived} hostId={host.id} now={now} theme={theme} touch={touch} onOpen={onOpen} />
        </View>
      </ScrollView>

      {touch ? (
        <Pressable
          accessibilityRole="button"
          onPress={onNew}
          style={{ position: "absolute", right: 16, bottom: 16, height: 50, paddingHorizontal: 20, borderRadius: 14, justifyContent: "center", backgroundColor: theme.colors.accent }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: base, fontWeight: "600" }}>Việc mới</Text>
        </Pressable>
      ) : null}
      {projectsOpen ? (
        <Menu
          items={[null, ...projects].map((name) => ({ label: name ?? ALL_PROJECTS, selected: name === chosen, onPress: () => setProject(name) }))}
          onClose={() => setProjectsOpen(false)}
          align="left"
          offset={touch ? spacing.md : 84}
          theme={theme}
          touch={touch}
        />
      ) : null}
    </View>
  );
}
