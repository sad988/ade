import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  adeEventsSub,
  type AdeRunSummary,
  cancelRunRpc,
  type CommitType,
  deleteJobTemplateRpc,
  type GatePolicy,
  getQueueRpc,
  importJobsRpc,
  type JobFileFormat,
  type JobTemplate,
  listJobTemplatesRpc,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  RUN_PRIORITY_MAX,
  RUN_PRIORITY_MIN,
  saveJobTemplateRpc,
  setQueuePausedRpc,
  setRunPriorityRpc,
  submitJobRpc,
} from "../../shared/contracts";
import { COMMIT_TYPE_OPTIONS, GATE_POLICY_OPTIONS, importRequestFromText, queueSections, relativeTime } from "../lib/queue-helpers";
import { runStatusMeta, StatusBadge } from "./StatusBadge";

type Theme = PluginHostProps["theme"];

export function useQueueState(hostId: string) {
  const queryClient = useQueryClient();
  const getQueue = useRpc(getQueueRpc);
  const query = useQuery({
    queryKey: ["ade", "queue", hostId],
    queryFn: () => getQueue({}),
  });
  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "queue_updated") {
      queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", hostId], { queue: event.queue });
    }
  });
  return query.data?.queue ?? null;
}

/** Compact queue status card for the top of the runs list. */
export function QueueCard({
  queue,
  waitingCount,
  selected,
  theme,
  onPress,
}: {
  queue: QueueState | null;
  waitingCount: number;
  selected: boolean;
  theme: Theme;
  onPress: () => void;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  const paused = queue?.paused ?? false;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={{
        padding: 10,
        borderRadius: 8,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : paused ? theme.colors.statusWarning : theme.colors.border,
        gap: 5,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <StatusBadge
          label={!queue ? "Queue…" : paused ? "Queue paused" : "Queue running"}
          tone={!queue ? "neutral" : paused ? "warning" : "success"}
          theme={theme}
        />
        {queue ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {queue.activeRunIds.length}/{queue.maxActiveRuns} working
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
        {waitingCount} waiting · {queue?.gateRunIds.length ?? 0} at gates · tap to add work
      </Text>
    </Pressable>
  );
}

function SmallButton({
  label,
  icon,
  onPress,
  theme,
  primary,
  disabled,
}: {
  label?: string;
  icon?: string;
  onPress: () => void;
  theme: Theme;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label ?? icon}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: label ? 10 : 6,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: primary ? theme.colors.accent : theme.colors.border,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon as never} size={13} color={primary ? theme.colors.accentForeground : theme.colors.foreground} /> : null}
      {label ? (
        <Text
          style={{
            color: primary ? theme.colors.accentForeground : theme.colors.foreground,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
          }}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ChoiceChips<T extends string | null>({
  options,
  value,
  onChange,
  theme,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  theme: Theme;
}) {
  const smSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value ?? "auto"}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => onChange(o.value)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: on ? theme.colors.accent : theme.colors.border,
            }}
          >
            <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Panel({ title, theme, children }: { title?: string; theme: Theme; children: React.ReactNode }) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: 14,
        gap: 10,
      }}
    >
      {title ? (
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
            textTransform: "uppercase",
          }}
        >
          {title}
        </Text>
      ) : null}
      {children}
    </View>
  );
}

function ProjectOption({
  projectRef,
  selectedId,
  onSelect,
  theme,
}: {
  projectRef: ProjectRef;
  selectedId: string | null;
  onSelect: (id: string, name: string) => void;
  theme: Theme;
}) {
  const snap = useProject(projectRef, (p) => ({ id: p.ref.id, name: p.displayName }));
  if (!snap) return null;
  const on = snap.id === selectedId;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(snap.id, snap.name)}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: on ? theme.colors.accent : theme.colors.border,
        backgroundColor: on ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>
        {snap.name}
      </Text>
    </Pressable>
  );
}

function PriorityStepper({
  value,
  onChange,
  theme,
}: {
  value: number;
  onChange: (next: number) => void;
  theme: Theme;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <SmallButton icon="Minus" theme={theme} disabled={value <= RUN_PRIORITY_MIN} onPress={() => onChange(Math.max(RUN_PRIORITY_MIN, value - 1))} />
      <Text style={{ color: theme.colors.foreground, fontWeight: "700", minWidth: 26, textAlign: "center" }}>P{value}</Text>
      <SmallButton icon="Plus" theme={theme} disabled={value >= RUN_PRIORITY_MAX} onPress={() => onChange(Math.min(RUN_PRIORITY_MAX, value + 1))} />
    </View>
  );
}

function JobRow({
  run,
  leading,
  detail,
  theme,
  trailing,
  onOpen,
}: {
  run: AdeRunSummary;
  leading: React.ReactNode;
  detail: string;
  theme: Theme;
  trailing?: React.ReactNode;
  onOpen: () => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        padding: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {leading}
      <Pressable accessibilityRole="button" onPress={onOpen} style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
          {run.title}
        </Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {detail}
        </Text>
      </Pressable>
      {trailing}
    </View>
  );
}

export function QueueView({
  theme,
  host,
  runs,
  queue,
  onOpenRun,
}: {
  theme: Theme;
  host: PluginHostProps["host"];
  runs: AdeRunSummary[];
  queue: QueueState | null;
  onOpenRun: (runId: string) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const submitJob = useRpc(submitJobRpc);
  const importJobs = useRpc(importJobsRpc);
  const setPaused = useRpc(setQueuePausedRpc);
  const setPriority = useRpc(setRunPriorityRpc);
  const cancelRun = useRpc(cancelRunRpc);
  const listTemplates = useRpc(listJobTemplatesRpc);
  const saveTemplate = useRpc(saveJobTemplateRpc);
  const deleteTemplate = useRpc(deleteJobTemplateRpc);
  const projectRefs = useProjects({ hosts: [host.id] });

  const [goal, setGoal] = useState("");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState<string>("");
  const [priority, setPriorityValue] = useState(RUN_PRIORITY_DEFAULT);
  const [gatePolicy, setGatePolicy] = useState<GatePolicy>("review_plan");
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState("");
  const [commitType, setCommitType] = useState<CommitType | null>(null);
  const [importText, setImportText] = useState("");
  const [importFormat, setImportFormat] = useState<JobFileFormat | null>(null);

  const templatesQuery = useQuery({
    queryKey: ["ade", "templates", host.id, projectId],
    queryFn: () => listTemplates(projectId ? { projectId } : {}),
  });
  const templates = templatesQuery.data?.templates ?? [];
  const applyTemplate = (t: JobTemplate | null) => {
    setTemplateId(t?.id ?? null);
    if (t?.gatePolicy) setGatePolicy(t.gatePolicy);
    if (t?.priority !== undefined) setPriorityValue(t.priority);
    setCommitType(t?.commitType ?? null);
  };

  useEffect(() => {
    if (!projectId && projectRefs.length === 1) {
      // Single project: preselect (the option component reports its name on press only).
      setProjectId(projectRefs[0]!.id);
    }
  }, [projectId, projectRefs]);

  const sections = useMemo(() => queueSections(runs, queue), [runs, queue]);
  const smSize = theme.fontSize?.sm ?? 12;

  const refreshQueue = () => void queryClient.invalidateQueries({ queryKey: ["ade", "queue", host.id] });

  const submitMutation = useMutation({
    mutationFn: () =>
      submitJob({
        goal: goal.trim(),
        projectId: projectId!,
        priority,
        gatePolicy,
        ...(templateId ? { template: templateId } : {}),
        ...(commitType ? { commitType } : {}),
        knowledgePaths: [],
        referenceUrls: [],
        source: "ui",
      }),
    onSuccess: ({ run }) => {
      setGoal("");
      toast.show(`Queued "${run.title}"${projectName ? ` for ${projectName}` : ""}`, { variant: "success" });
      refreshQueue();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const importMutation = useMutation({
    mutationFn: () => {
      const request = importRequestFromText(importText, importFormat);
      if (!request) throw new Error("Paste a job list or a file path first.");
      return importJobs({ ...request, ...(projectId ? { projectId } : {}) });
    },
    onSuccess: ({ runs, deduplicated }) => {
      setImportText("");
      toast.show(
        `Imported ${runs.length - deduplicated} job(s)${deduplicated ? `, ${deduplicated} already queued` : ""}`,
        { variant: "success" },
      );
      refreshQueue();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const saveTemplateMutation = useMutation({
    mutationFn: () =>
      saveTemplate({
        name: templateName.trim(),
        description: "",
        projectId: projectId ?? null,
        priority,
        gatePolicy,
        instructions: "",
        knowledgePaths: [],
        referenceUrls: [],
        configOverrides: templates.find((t) => t.id === templateId)?.configOverrides ?? {},
      }),
    onSuccess: ({ template }) => {
      setTemplateName("");
      setTemplateId(template.id);
      toast.show(`Saved template "${template.name}"`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const deleteTemplateMutation = useMutation({
    mutationFn: (id: string) => deleteTemplate({ id }),
    onSuccess: () => {
      setTemplateId(null);
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const pauseMutation = useMutation({
    mutationFn: (paused: boolean) => setPaused({ paused }),
    onSuccess: ({ queue: q }) => {
      queryClient.setQueryData<{ queue: QueueState }>(["ade", "queue", host.id], { queue: q });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const priorityMutation = useMutation({
    mutationFn: (input: { runId: string; priority: number }) => setPriority(input),
    onSuccess: refreshQueue,
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: (runId: string) => cancelRun({ runId }),
    onSuccess: () => toast.show("Job canceled", { variant: "info" }),
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  });

  const policyHint = GATE_POLICY_OPTIONS.find((o) => o.value === gatePolicy)?.hint ?? "";
  const canSubmit = goal.trim().length > 0 && Boolean(projectId) && !submitMutation.isPending;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 18, gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: (theme.fontSize?.base ?? 14) + 4, fontWeight: "700" }}>
          Work Queue
        </Text>
        {queue ? (
          <SmallButton
            label={queue.paused ? "Resume queue" : "Pause queue"}
            icon={queue.paused ? "Play" : "Pause"}
            theme={theme}
            disabled={pauseMutation.isPending}
            onPress={() => pauseMutation.mutate(!queue.paused)}
          />
        ) : null}
      </View>

      {queue?.paused ? (
        <View style={{ borderWidth: 1, borderColor: theme.colors.statusWarning, borderRadius: 8, padding: 10 }}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize }}>
            Queue paused{queue.pausedReason ? `: ${queue.pausedReason}` : "."} Runs already working continue; new jobs wait.
          </Text>
        </View>
      ) : null}
      {queue && !queue.engineReady ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Starting the ADE engine and resuming interrupted runs…</Text>
      ) : null}

      <Panel theme={theme}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 22 }}>
          {[
            [`${queue?.activeRunIds.length ?? 0}/${queue?.maxActiveRuns ?? "–"}`, "working"],
            [String(sections.waiting.length), "waiting"],
            [String(sections.gates.length), "waiting for you"],
            [String(queue?.consecutiveFailures ?? 0), "failures in a row"],
          ].map(([value, label]) => (
            <View key={label}>
              <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>{value}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{label}</Text>
            </View>
          ))}
        </View>
      </Panel>

      <Panel title="Quick add job" theme={theme}>
        <TextInput
          value={goal}
          onChangeText={setGoal}
          multiline
          numberOfLines={4}
          placeholder="Describe the work for ADE…"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            minHeight: 84,
            textAlignVertical: "top",
          }}
        />
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Project</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {projectRefs.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>No projects registered on this host.</Text>
            ) : (
              projectRefs.map((ref) => (
                <ProjectOption
                  key={ref.key}
                  projectRef={ref}
                  selectedId={projectId}
                  theme={theme}
                  onSelect={(id, name) => {
                    setProjectId(id);
                    setProjectName(name);
                  }}
                />
              ))
            )}
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Template</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {[null, ...templates].map((t) => {
              const on = (t?.id ?? null) === templateId;
              return (
                <Pressable
                  key={t?.id ?? "none"}
                  accessibilityRole="button"
                  onPress={() => applyTemplate(t)}
                  onLongPress={() => {
                    if (t && !t.builtIn) deleteTemplateMutation.mutate(t.id);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "600" }}>
                    {t ? t.name : "None"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {templateId ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {templates.find((t) => t.id === templateId)?.description ?? ""}
              {templates.find((t) => t.id === templateId)?.builtIn ? "" : " (long-press to delete)"}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput
              value={templateName}
              onChangeText={setTemplateName}
              placeholder="Save current choices as template…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                flex: 1,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
              }}
            />
            <SmallButton
              label="Save template"
              theme={theme}
              disabled={!templateName.trim() || saveTemplateMutation.isPending}
              onPress={() => saveTemplateMutation.mutate()}
            />
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Priority</Text>
          <PriorityStepper value={priority} onChange={setPriorityValue} theme={theme} />
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Commit type</Text>
          <ChoiceChips
            options={COMMIT_TYPE_OPTIONS}
            value={commitType}
            onChange={setCommitType}
            theme={theme}
          />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {commitType
              ? `ADE commits the result locally as "${commitType}: …". Pushing is up to you.`
              : "Auto: from the template, else guessed from the text (fix for bugs, docs, chore, … otherwise feat). Committed locally, never pushed."}
          </Text>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Gate policy</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {GATE_POLICY_OPTIONS.map((o) => {
              const on = o.value === gatePolicy;
              return (
                <Pressable
                  key={o.value}
                  accessibilityRole="button"
                  onPress={() => setGatePolicy(o.value)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text style={{ color: on ? theme.colors.accent : theme.colors.foreground, fontSize: smSize, fontWeight: "700" }}>
                    {o.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>{policyHint}</Text>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <SmallButton
            label={submitMutation.isPending ? "Queuing…" : "Queue job"}
            icon="ListPlus"
            primary
            theme={theme}
            disabled={!canSubmit}
            onPress={() => submitMutation.mutate()}
          />
        </View>
      </Panel>

      <Panel title="Import job file" theme={theme}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          Paste a job list (JSON, CSV or Markdown) or the path of such a file on this host. Rows without their own project go
          to the project selected above. Every row is checked first; if one is invalid nothing is queued.
        </Text>
        <TextInput
          value={importText}
          onChangeText={setImportText}
          multiline
          numberOfLines={5}
          placeholder={'/home/me/backlog.csv\n— or —\ntitle,type,priority,goal\nLogin crash,bug,8,"Login crashes on empty password"'}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            minHeight: 96,
            textAlignVertical: "top",
            fontFamily: "monospace",
          }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Format</Text>
          <ChoiceChips
            options={[
              { value: null, label: "Auto" },
              { value: "json", label: "JSON" },
              { value: "csv", label: "CSV" },
              { value: "md", label: "Markdown" },
            ]}
            value={importFormat}
            onChange={setImportFormat}
            theme={theme}
          />
        </View>
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <SmallButton
            label={importMutation.isPending ? "Importing…" : "Import"}
            icon="FileUp"
            primary
            theme={theme}
            disabled={!importText.trim() || importMutation.isPending}
            onPress={() => importMutation.mutate()}
          />
        </View>
      </Panel>

      <Panel title="Working now" theme={theme}>
        {sections.working.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>No run is working.</Text>
        ) : (
          sections.working.map((run) => {
            const meta = runStatusMeta(run.status);
            return (
              <JobRow
                key={run.id}
                run={run}
                theme={theme}
                onOpen={() => onOpenRun(run.id)}
                leading={<StatusBadge label={meta.label} tone={meta.tone} theme={theme} />}
                detail={`${run.targetNames.join(", ")} · started ${relativeTime(run.startedAt ?? run.createdAt)} · ${run.completedTaskCount}/${run.taskCount} tasks${run.resumeCount ? ` · resumed ${run.resumeCount}×` : ""}`}
              />
            );
          })
        )}
      </Panel>

      <Panel title="Waiting for a slot" theme={theme}>
        {sections.waiting.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>Nothing waiting.</Text>
        ) : (
          sections.waiting.map((run, index) => {
            const p = run.priority ?? RUN_PRIORITY_DEFAULT;
            return (
              <JobRow
                key={run.id}
                run={run}
                theme={theme}
                onOpen={() => onOpenRun(run.id)}
                leading={<StatusBadge label={`#${index + 1}`} theme={theme} />}
                detail={`${run.targetNames.join(", ")} · from ${run.intakeSource ?? "ui"} · queued ${relativeTime(run.queuedAt ?? run.createdAt)}`}
                trailing={
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <PriorityStepper
                      value={p}
                      theme={theme}
                      onChange={(next) => priorityMutation.mutate({ runId: run.id, priority: next })}
                    />
                    <SmallButton icon="X" theme={theme} onPress={() => cancelMutation.mutate(run.id)} />
                  </View>
                }
              />
            );
          })
        )}
      </Panel>

      <Panel title="Waiting for you" theme={theme}>
        {sections.gates.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>No approvals pending.</Text>
        ) : (
          sections.gates.map((run) => (
            <JobRow
              key={run.id}
              run={run}
              theme={theme}
              onOpen={() => onOpenRun(run.id)}
              leading={
                <StatusBadge label={run.status === "awaiting_plan_approval" ? "Plan" : "Result"} tone="warning" theme={theme} />
              }
              detail={`${run.targetNames.join(", ")} · ${run.taskCount} task(s)${run.gatePolicy ? ` · ${run.gatePolicy}` : ""}`}
              trailing={<SmallButton label="Review" primary theme={theme} onPress={() => onOpenRun(run.id)} />}
            />
          ))
        )}
      </Panel>

      <Panel title="Other ways to add work" theme={theme}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Ask any Paseo agent to “give this to ADE”. It uses the ade_submit_job tool (project = the agent’s
          folder) and can check progress with ade_job_status.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Drop a job file (.json, .csv or .md) into {"<project>"}/.ade/inbox/ — fields: title, goal (or description),
          type (feat, fix/bug, chore, docs, …), priority (0–9), gate (manual | review_plan | auto_if_green | full_auto),
          template, project (sub-path), by, urls, id. Markdown: frontmatter = one job, or one “## ” section per job.
          Processed files move to .ade/inbox/processed/ with a .result.json listing each job’s run.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
          • Or ask a Paseo agent to “import this file into ADE” (ade_import_jobs tool).
        </Text>
      </Panel>
    </ScrollView>
  );
}
