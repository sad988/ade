import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  archiveRunRpc,
  cancelRunRpc,
  cleanupWorktreesRpc,
  deleteRunRpc,
  firstExecutionTarget,
  saveJobTemplateRpc,
} from "../../shared/contracts";
import { isTerminalRunStatus } from "../lib/ade-helpers";
import { canContinue, canDirect } from "../lib/direction-helpers";
import { askingFlows } from "../lib/flow-helpers";
import { spacing } from "../lib/ui-tokens";
import { elapsedText, outcomeText, progressText } from "../lib/work-helpers";
import { ResultQuestion, StoppedCard } from "./AskCard";
import { DirectionDock, DirectionHistory } from "./DirectionDock";
import { FlowQuestion } from "./FlowQuestion";
import { FlowSide } from "./FlowSide";
import { FlowTable } from "./FlowTable";
import { ForumView } from "./ForumView";
import { JobLog, JobRequest, JobResult } from "./JobRecords";
import { Menu, type MenuItem } from "./Menu";
import { TopBar } from "./TopBar";
import { ActionButton, fontSizes, IconButton } from "./ui-primitives";

const TABS = [
  { id: "flows", label: "Luồng" },
  { id: "talk", label: "Trao đổi" },
  { id: "goal", label: "Yêu cầu" },
  { id: "log", label: "Nhật ký" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const SIDE_WIDTH = 380;
/** Below this the flow opens over the list instead of next to it. */
const SIDE_BY_SIDE = 980;
const NARROW = 700;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function subtitle(run: AdeRun, summary: AdeRunSummary | undefined, now: number): string {
  const project = run.targets[0]?.projectName ?? run.deferredProjects?.projectTargets[0]?.projectName;
  const about = (() => {
    if (isTerminalRunStatus(run.status)) return outcomeText(summary ?? { status: run.status });
    if (run.status === "queued") return "Đang chờ tới lượt";
    if (run.status === "awaiting_final_approval") return "Chờ bạn quyết định về kết quả";
    const progress = progressText({ status: run.status, flowPhases: run.flows?.flows.map(({ phase }) => phase) });
    return run.startedAt ? `${progress}, đã chạy ${elapsedText(run.startedAt, now)}` : progress;
  })();
  return project ? `${project}. ${about}` : about;
}

/** One job: what it needs from the person, its flows, and behind the tabs everything else. */
export function JobDetail({
  run,
  runs,
  now,
  theme,
  host,
  layout,
  navigation,
  onBack,
  onEdit,
  onOpenRun,
}: PluginSurfaceProps & {
  run: AdeRun;
  runs: readonly AdeRunSummary[];
  now: number;
  onBack: () => void;
  onEdit: (run: AdeRun) => void;
  onOpenRun: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("flows");
  const [selected, setSelected] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const touch = layout.compact;
  // Until the first measurement a screen that is not a phone counts as wide, so the table does not jump.
  const [width, setWidth] = useState(touch ? 0 : SIDE_BY_SIDE);
  const { base } = fontSizes(theme);

  const cancelRun = useRpc(cancelRunRpc);
  const archiveRun = useRpc(archiveRunRpc);
  const deleteRun = useRpc(deleteRunRpc);
  const cleanupWorktrees = useRpc(cleanupWorktreesRpc);
  const saveTemplate = useRpc(saveJobTemplateRpc);
  const onError = (err: unknown) => toast.error(errorText(err));
  const cancel = useMutation({
    mutationFn: () => cancelRun({ runId: run.id }),
    onSuccess: () => toast.show("Đã hủy việc"),
    onError,
  });
  const remove = useMutation({
    mutationFn: () => deleteRun({ runId: run.id }),
    onSuccess: () => {
      toast.show("Đã xóa việc");
      void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
      onBack();
    },
    onError,
  });
  const archive = useMutation({
    mutationFn: (archived: boolean) => archiveRun({ runId: run.id, archived }),
    onSuccess: (_result, archived) => {
      toast.show(archived ? "Đã lưu trữ việc" : "Đã đưa việc về danh sách");
      void queryClient.invalidateQueries({ queryKey: ["ade", "runs", host.id] });
    },
    onError,
  });
  const cleanup = useMutation({
    mutationFn: () => cleanupWorktrees({ runId: run.id, force: true }),
    onSuccess: ({ errors, archivedWorkspaceIds }) =>
      errors.length > 0 ? toast.error(errors.join("; ")) : toast.show(`Đã lưu trữ ${archivedWorkspaceIds.length} worktree`, { variant: "success" }),
    onError,
  });
  const template = useMutation({
    mutationFn: () =>
      saveTemplate({
        name: run.title.slice(0, 60),
        description: "",
        projectId: run.deferredProjects?.primaryProjectId ?? null,
        priority: run.intake?.priority,
        instructions: "",
        knowledgePaths: [],
        configOverrides: { integrationTests: run.config.integrationTests ?? false },
        commitType: run.intake?.commitType,
      }),
    onSuccess: ({ template: saved }) => {
      toast.show(`Đã lưu mẫu "${saved.name}"`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError,
  });

  const terminal = isTerminalRunStatus(run.status);
  const workspaceId =
    run.executions.find(({ executionWorkspaceId }) => executionWorkspaceId)?.executionWorkspaceId ??
    run.createdWorkspaceIds?.[0] ??
    run.primaryWorkspaceId ??
    firstExecutionTarget(run.targets)?.workspaceId;
  // A job that waits has no workspace yet, only the place of one.
  const openWorkspace =
    navigation && workspaceId && !workspaceId.startsWith("proj:") && !run.worktreesArchivedAt ? () => navigation.openWorkspace({ workspaceId, serverId: host.id }) : undefined;

  const menu: MenuItem[] = [
    ...(openWorkspace && width < NARROW ? [{ label: "Mở workspace", onPress: openWorkspace }] : []),
    ...(terminal ? [{ label: "Sửa và chạy lại", onPress: () => onEdit(run) }] : []),
    { label: "Lưu thành mẫu", onPress: () => template.mutate() },
    {
      label: "Sao chép mã việc",
      onPress: () => void copyText(run.id).then(() => toast.show("Đã sao chép mã việc"), onError),
    },
    ...(terminal && !run.worktreesArchivedAt && run.executions.some((e) => e.isWorktree && e.executionWorkspaceId)
      ? [{ label: "Lưu trữ worktree", onPress: () => cleanup.mutate() }]
      : []),
    // A job past the live history is not on the list, so there is nothing to put away.
    ...(terminal && runs.some(({ id }) => id === run.id)
      ? [{ label: run.archivedAt ? "Đưa về danh sách" : "Lưu trữ việc này", onPress: () => archive.mutate(!run.archivedAt) }]
      : []),
    terminal
      ? { label: "Xóa việc này", confirm: "Bấm lần nữa để xóa", onPress: () => remove.mutate() }
      : { label: "Hủy việc này", confirm: "Bấm lần nữa để hủy", onPress: () => cancel.mutate() },
  ];

  const flow = tab === "flows" ? run.flows?.flows.find(({ id }) => id === selected) : undefined;
  const beside = width >= SIDE_BY_SIDE;
  const gutter = touch ? spacing.md : 28;

  const flowsTab = (
    <>
      {askingFlows(run).map((asking) => (
        <FlowQuestion key={`${asking.id}-${asking.question?.askedAt}`} run={run} flow={asking} theme={theme} touch={touch} />
      ))}
      <ResultQuestion run={run} theme={theme} touch={touch} />
      {canContinue(run) ? (
        <StoppedCard run={run} theme={theme} touch={touch} />
      ) : run.error ? (
        <Text style={{ paddingHorizontal: spacing.md, color: theme.colors.statusDanger, fontSize: base }}>{run.error}</Text>
      ) : null}
      <JobResult run={run} theme={theme} />
      {run.flows?.flows.length ? (
        <FlowTable run={run} selected={selected} onSelect={setSelected} fit={width < NARROW ? "stacked" : flow && beside && width < 1400 ? "line" : "wide"} theme={theme} />
      ) : (
        <Text style={{ padding: spacing.md, color: theme.colors.foregroundMuted, fontSize: base }}>
          {terminal ? "Việc này kết thúc trước khi chia luồng." : "Các luồng sẽ hiện ở đây sau khi ADE đọc tài liệu và chia xong."}
        </Text>
      )}
      <DirectionHistory run={run} theme={theme} />
    </>
  );

  return (
    <View style={{ flex: 1 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <TopBar
        title={run.title}
        subtitle={subtitle(run, runs.find(({ id }) => id === run.id), now)}
        onBack={onBack}
        theme={theme}
        touch={touch}
      >
        {openWorkspace && width >= NARROW ? <ActionButton label="Mở workspace" theme={theme} onPress={openWorkspace} /> : null}
        <IconButton icon="Ellipsis" label="Thao tác khác" expanded={menuOpen} onPress={() => setMenuOpen(true)} theme={theme} touch={touch} />
      </TopBar>

      <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 20, paddingHorizontal: gutter, borderBottomWidth: 1, borderColor: theme.colors.border }}>
        {TABS.map(({ id, label }) => {
          const on = id === tab;
          return (
            <Pressable
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => setTab(id)}
              style={{
                minHeight: touch ? 44 : 38,
                justifyContent: "center",
                marginBottom: -1,
                borderBottomWidth: 2,
                borderColor: on ? theme.colors.foreground : "transparent",
              }}
            >
              <Text style={{ color: on ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: base, fontWeight: on ? "600" : "400" }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>

      <View style={{ flex: 1, flexDirection: "row" }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <ScrollView key={tab} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: gutter, paddingTop: spacing.md, paddingBottom: 40 }}>
            <View style={{ width: "100%", maxWidth: 1080, alignSelf: "center", gap: spacing.md }}>
              {tab === "flows" ? flowsTab : null}
              {tab === "talk" ? <ForumView run={run} theme={theme} hostId={host.id} compact={touch} navigation={navigation} /> : null}
              {tab === "goal" ? (
                <JobRequest run={run} theme={theme} onOpenRun={onOpenRun} sourceTitle={runs.find(({ id }) => id === run.sourceRunId)?.title} />
              ) : null}
              {tab === "log" ? <JobLog run={run} theme={theme} hostId={host.id} compact={touch} navigation={navigation} /> : null}
            </View>
          </ScrollView>
          {/* The forum has its own box to write in. */}
          {canDirect(run) && tab !== "talk" ? (
            <View style={{ paddingHorizontal: gutter, paddingTop: 10, paddingBottom: touch ? spacing.md : 18 }}>
              <DirectionDock run={run} target={flow ? flow.id : null} onClearTarget={() => setSelected(null)} theme={theme} touch={touch} />
            </View>
          ) : null}
        </View>
        {flow ? (
          <View
            style={{
              ...(beside ? { width: SIDE_WIDTH } : { position: "absolute", top: 0, right: 0, bottom: 0, width: Math.min(width, 420) }),
              borderLeftWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <FlowSide key={flow.id} run={run} flow={flow} onClose={() => setSelected(null)} theme={theme} touch={touch} />
          </View>
        ) : null}
      </View>
      {menuOpen ? <Menu items={menu} onClose={() => setMenuOpen(false)} align="right" offset={gutter} theme={theme} touch={touch} /> : null}
    </View>
  );
}
