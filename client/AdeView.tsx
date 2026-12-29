import type { PluginScreenParams, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { adeEventsSub, type AdeRun, type AdeRunSummary, getRunRpc, listRunsRpc } from "../shared/contracts";
import { ImprovePanel } from "./components/ImprovePanel";
import { JobDetail } from "./components/JobDetail";
import { JobForm } from "./components/JobForm";
import { NewRunForm } from "./components/NewRunForm";
import { ProjectConfigPanel } from "./components/ProjectConfigPanel";
import { TopBar } from "./components/TopBar";
import { WorkList } from "./components/WorkList";
import { useQueueState } from "./lib/use-queue";

type Place =
  | { at: "list" }
  | { at: "config" }
  | { at: "improve" }
  | { at: "job"; runId: string }
  /** The long form: a new job for chosen workspaces, or a finished one to change and run again. */
  | { at: "form"; run: AdeRun | null };

const CLOCK_MS = 30_000;

function placeFor({ runId, compose, view }: PluginScreenParams): Place {
  if (runId) return { at: "job", runId };
  if (compose === "1") return { at: "form", run: null };
  return { at: view === "config" || view === "improve" ? view : "list" };
}

/** All of ADE: the list, a job, the project config and the long form. The screen and the workspace tab both show it. */
export function AdeView({
  params,
  project,
  openJob: firstJob,
  onOpenJob,
  ...props
}: PluginSurfaceProps & {
  params: PluginScreenParams;
  /** The list starts with the jobs of this project, and new jobs are for it. */
  project?: { id: string; name: string };
  /** The job that was open when this place was last left. */
  openJob?: string | null;
  onOpenJob?: (runId: string | null) => void;
}) {
  const { theme, host, layout } = props;
  const queryClient = useQueryClient();
  const listRuns = useRpc(listRunsRpc);
  const getRun = useRpc(getRunRpc);
  const [place, setPlace] = useState<Place>(() => (firstJob ? { at: "job", runId: firstJob } : placeFor(params)));
  /** The short form over the list; `runId` for a waiting job that is changed. */
  const [form, setForm] = useState<{ runId: string | null } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const queue = useQueueState(host.id);

  useEffect(() => {
    if (params.runId || params.compose || params.view) setPlace(placeFor(params));
  }, [params.runId, params.compose, params.view]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);

  const runsQuery = useQuery({ queryKey: ["ade", "runs", host.id], queryFn: () => listRuns({}) });
  const runs = runsQuery.data?.runs ?? [];
  const jobId = place.at === "job" ? place.runId : null;
  useEffect(() => onOpenJob?.(jobId), [jobId]);
  const jobQuery = useQuery({
    queryKey: ["ade", "run", host.id, jobId],
    queryFn: () => getRun({ runId: jobId! }),
    enabled: jobId !== null,
  });

  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "runs_updated") {
      queryClient.setQueryData<{ runs: AdeRunSummary[] }>(["ade", "runs", host.id], { runs: event.runs });
    } else if (event.type === "run_updated") {
      queryClient.setQueryData<{ run: AdeRun | null }>(["ade", "run", host.id, event.run.id], { run: event.run });
    }
  });

  const toList = () => setPlace({ at: "list" });
  const openJob = (runId: string) => setPlace({ at: "job", runId });
  const saved = (run: AdeRun) => {
    queryClient.setQueryData<{ run: AdeRun | null }>(["ade", "run", host.id, run.id], { run });
    void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
    openJob(run.id);
  };

  const content = () => {
    if (place.at === "config") return <ProjectConfigPanel theme={theme} host={host} compact={layout.compact} onBack={toList} />;
    if (place.at === "improve") return <ImprovePanel theme={theme} host={host} touch={layout.compact} onBack={toList} onOpenRun={openJob} />;
    if (place.at === "form") {
      const { run } = place;
      return (
        <NewRunForm
          key={run?.id ?? "new"}
          theme={theme}
          host={host}
          layout={layout}
          templateRun={run}
          defaultWorkspaceId={run ? undefined : params.workspaceId}
          onCreated={saved}
          onUpdated={saved}
          onCancel={() => (run ? openJob(run.id) : toList())}
        />
      );
    }
    if (place.at === "job") {
      const run = jobQuery.data?.run;
      if (run) {
        return <JobDetail key={run.id} {...props} run={run} runs={runs} now={now} onBack={toList} onEdit={(edited) => setPlace({ at: "form", run: edited })} onOpenRun={openJob} />;
      }
      return (
        <>
          <TopBar title={jobQuery.isLoading ? "Đang mở việc" : "Không tìm thấy việc này"} onBack={toList} theme={theme} touch={layout.compact} />
          {jobQuery.isLoading ? (
            <Loading />
          ) : (
            <Text style={{ paddingHorizontal: 28, color: theme.colors.foregroundMuted }}>
              {jobQuery.error ? jobQuery.error.message : "Việc có thể đã bị xóa. Quay lại danh sách để chọn việc khác."}
            </Text>
          )}
        </>
      );
    }
    return (
      <WorkList
        runs={runs}
        project={project?.name}
        loading={runsQuery.isLoading}
        queue={queue}
        now={now}
        host={host}
        theme={theme}
        touch={layout.compact}
        onOpen={openJob}
        onEditWaiting={(runId) => setForm({ runId })}
        onNew={() => setForm({ runId: null })}
        onConfig={() => setPlace({ at: "config" })}
        onImprove={() => setPlace({ at: "improve" })}
      />
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {content()}
      {form ? (
        <JobForm
          editRunId={form.runId}
          projectId={project?.id}
          theme={theme}
          host={host}
          touch={layout.compact}
          runs={runs}
          queue={queue}
          onClose={() => setForm(null)}
          onFullForm={() => {
            setForm(null);
            setPlace({ at: "form", run: null });
          }}
        />
      ) : null}
    </View>
  );
}
