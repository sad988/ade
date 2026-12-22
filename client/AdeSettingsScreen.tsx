import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { listProvidersRpc } from "../shared/contracts";
import { type AdeSettings, adeSettings, adeSettingsSchema } from "../shared/settings";
import {
  type DocLimitErrors,
  validateAllDocLimits,
  validateDocLimitField,
} from "./lib/ade-helpers";

type FormalTextKey =
  | "anttBinaryPath"
  | "anttCoreBinaryPath"
  | "anttLibPath"
  | "anttSkillPath"
  | "formalDir"
  | "allowedAxioms"
  | "allowedNativeExtensions";

const FORMAL_TEXT_KEYS: FormalTextKey[] = [
  "anttBinaryPath",
  "anttCoreBinaryPath",
  "anttLibPath",
  "anttSkillPath",
  "formalDir",
  "allowedAxioms",
  "allowedNativeExtensions",
];

function formalTextFrom(values: AdeSettings): Record<FormalTextKey, string> {
  return {
    anttBinaryPath: values.anttBinaryPath,
    anttCoreBinaryPath: values.anttCoreBinaryPath,
    anttLibPath: values.anttLibPath,
    anttSkillPath: values.anttSkillPath,
    formalDir: values.formalDir,
    allowedAxioms: values.allowedAxioms.join(", "),
    allowedNativeExtensions: values.allowedNativeExtensions.join(", "),
  };
}

const splitList = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

const APPROVAL_TIMEOUT_OPTIONS = [
  { label: "Off (wait indefinitely)", value: "0" },
  { label: "1 minute", value: "1" },
  { label: "5 minutes (default)", value: "5" },
  { label: "10 minutes", value: "10" },
  { label: "15 minutes", value: "15" },
  { label: "30 minutes", value: "30" },
  { label: "60 minutes", value: "60" },
  { label: "120 minutes", value: "120" },
];

export function AdeSettingsScreen({ host, theme }: PluginSurfaceProps) {
  const toast = useToast();
  const settingsState = useSettings(adeSettings);
  const fetchProviders = useRpc(listProvidersRpc);

  const providersQuery = useQuery({
    queryKey: ["ade", "providers", host.id],
    queryFn: () => fetchProviders({}),
  });

  const [draft, setDraft] = useState<AdeSettings | null>(null);
  const [knowledgeDraft, setKnowledgeDraft] = useState("");
  const [inboxRootsDraft, setInboxRootsDraft] = useState("");
  const inboxRootsInputRef = useRef<SettingsInputHandle>(null);
  const [externalDraft, setExternalDraft] = useState({ githubIssueLabel: "", linearApiKey: "", linearLabel: "ade", linearTeamProjects: "" });
  const [hindsightUrlDraft, setHindsightUrlDraft] = useState("");
  const [graphifyUrlDraft, setGraphifyUrlDraft] = useState("");
  const [docMaxFilesDraft, setDocMaxFilesDraft] = useState("25");
  const [docMaxCharsPerFileDraft, setDocMaxCharsPerFileDraft] = useState("12000");
  const [docTotalMaxCharsDraft, setDocTotalMaxCharsDraft] = useState("60000");
  const [docErrors, setDocErrors] = useState<DocLimitErrors>({});
  const [resetCounter, setResetCounter] = useState(0);
  const [formalText, setFormalText] = useState<Record<FormalTextKey, string> | null>(null);
  const formalInputRefs = useRef<Partial<Record<FormalTextKey, SettingsInputHandle | null>>>({});

  const knowledgeInputRef = useRef<SettingsInputHandle>(null);
  const hindsightUrlInputRef = useRef<SettingsInputHandle>(null);
  const graphifyUrlInputRef = useRef<SettingsInputHandle>(null);
  const docMaxFilesInputRef = useRef<SettingsInputHandle>(null);
  const docMaxCharsPerFileInputRef = useRef<SettingsInputHandle>(null);
  const docTotalMaxCharsInputRef = useRef<SettingsInputHandle>(null);

  const lastSyncedRevisionRef = useRef<string | null>(null);
  const lastSavedValuesRef = useRef<AdeSettings | null>(null);

  const readyRevision = settingsState.status === "ready" ? settingsState.revision : null;
  const readyValues = settingsState.status === "ready" ? settingsState.values : null;

  useEffect(() => {
    if (!readyRevision || !readyValues) return;
    if (lastSyncedRevisionRef.current === readyRevision) return;

    const prev = lastSavedValuesRef.current;
    lastSyncedRevisionRef.current = readyRevision;
    lastSavedValuesRef.current = readyValues;
    setDraft(readyValues);

    const nextKnowledge = readyValues.knowledgePaths.join(", ");
    if (!prev || prev.knowledgePaths.join(", ") !== nextKnowledge) {
      setKnowledgeDraft(nextKnowledge);
      knowledgeInputRef.current?.replaceText(nextKnowledge);
    }

    setExternalDraft({
      githubIssueLabel: readyValues.githubIssueLabel,
      linearApiKey: readyValues.linearApiKey,
      linearLabel: readyValues.linearLabel,
      linearTeamProjects: readyValues.linearTeamProjects.join(", "),
    });

    const nextInboxRoots = readyValues.inboxProjectRoots.join(", ");
    if (!prev || prev.inboxProjectRoots.join(", ") !== nextInboxRoots) {
      setInboxRootsDraft(nextInboxRoots);
      inboxRootsInputRef.current?.replaceText(nextInboxRoots);
    }

    if (!prev || prev.hindsightUrl !== readyValues.hindsightUrl) {
      setHindsightUrlDraft(readyValues.hindsightUrl);
      hindsightUrlInputRef.current?.replaceText(readyValues.hindsightUrl);
    }

    if (!prev || prev.graphifyUrl !== readyValues.graphifyUrl) {
      setGraphifyUrlDraft(readyValues.graphifyUrl);
      graphifyUrlInputRef.current?.replaceText(readyValues.graphifyUrl);
    }

    const nextFormal = formalTextFrom(readyValues);
    const prevFormal = prev ? formalTextFrom(prev) : null;
    setFormalText((cur) => {
      const merged = { ...(cur ?? nextFormal) };
      for (const key of FORMAL_TEXT_KEYS) {
        if (!prevFormal || prevFormal[key] !== nextFormal[key]) {
          merged[key] = nextFormal[key];
          formalInputRefs.current[key]?.replaceText(nextFormal[key]);
        }
      }
      return merged;
    });

    if (!prev || prev.docMaxFiles !== readyValues.docMaxFiles) {
      const next = String(readyValues.docMaxFiles);
      setDocMaxFilesDraft(next);
      docMaxFilesInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docMaxFiles: undefined }));
    }

    if (!prev || prev.docMaxCharsPerFile !== readyValues.docMaxCharsPerFile) {
      const next = String(readyValues.docMaxCharsPerFile);
      setDocMaxCharsPerFileDraft(next);
      docMaxCharsPerFileInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docMaxCharsPerFile: undefined }));
    }

    if (!prev || prev.docTotalMaxChars !== readyValues.docTotalMaxChars) {
      const next = String(readyValues.docTotalMaxChars);
      setDocTotalMaxCharsDraft(next);
      docTotalMaxCharsInputRef.current?.replaceText(next);
      setDocErrors((cur) => ({ ...cur, docTotalMaxChars: undefined }));
    }
  }, [readyRevision, readyValues]);

  if (settingsState.status === "loading" || !draft) {
    return <Loading />;
  }

  if (settingsState.status === "error" || settingsState.status === "invalid") {
    return (
      <View style={{ padding: 16, gap: 10 }}>
        <Text style={{ color: theme.colors.statusDanger ?? "#dc2626" }}>
          Settings error: {settingsState.error}
        </Text>
        <SettingsAction
          label="Reset settings"
          actionLabel="Reset to defaults"
          onPress={() => void settingsState.reset()}
        />
      </View>
    );
  }

  const baseProviderOptions = [
    { label: "Auto (Diverse Providers)", value: "auto" },
    ...(providersQuery.data?.providers.map((p) => ({
      label: p.label,
      value: p.id,
    })) ?? []),
  ];

  const optionsWithCurrent = (current: string) => {
    if (current === "auto" || baseProviderOptions.some((o) => o.value === current)) {
      return baseProviderOptions;
    }
    return [...baseProviderOptions, { label: current, value: current }];
  };

  const timeoutValue = String(draft.approvalTimeoutMinutes);
  const timeoutOptions = APPROVAL_TIMEOUT_OPTIONS.some((o) => o.value === timeoutValue)
    ? APPROVAL_TIMEOUT_OPTIONS
    : [...APPROVAL_TIMEOUT_OPTIONS, { label: `${draft.approvalTimeoutMinutes} minutes`, value: timeoutValue }];

  const inputScopeKey = `${settingsState.revision}-${resetCounter}`;

  const saveAll = async (next: AdeSettings, successMessage = "ADE settings saved") => {
    const ok = await settingsState.save(next, settingsState.revision);
    if (ok) {
      toast.show(successMessage, { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
  };

  const handleSaveDocLimits = async () => {
    const result = validateAllDocLimits({
      docMaxFiles: docMaxFilesDraft,
      docMaxCharsPerFile: docMaxCharsPerFileDraft,
      docTotalMaxChars: docTotalMaxCharsDraft,
    });
    setDocErrors(result.errors);
    if (!result.valid) {
      toast.error("Fix invalid documentation scan limits before saving.");
      return;
    }
    const next: AdeSettings = {
      ...draft,
      ...result.values,
    };
    setDraft(next);
    await saveAll(next, "Documentation scan limits saved");
  };

  const handleReset = async () => {
    const ok = await settingsState.reset();
    if (ok) {
      const defaults = adeSettingsSchema.parse({});
      lastSavedValuesRef.current = defaults;
      setDraft(defaults);

      const nextKnowledge = defaults.knowledgePaths.join(", ");
      setKnowledgeDraft(nextKnowledge);
      setInboxRootsDraft("");
      inboxRootsInputRef.current?.replaceText("");
      setHindsightUrlDraft(defaults.hindsightUrl);
      setGraphifyUrlDraft(defaults.graphifyUrl);
      setDocMaxFilesDraft(String(defaults.docMaxFiles));
      setDocMaxCharsPerFileDraft(String(defaults.docMaxCharsPerFile));
      setDocTotalMaxCharsDraft(String(defaults.docTotalMaxChars));
      setDocErrors({});
      setFormalText(formalTextFrom(defaults));
      setResetCounter((c) => c + 1);

      knowledgeInputRef.current?.replaceText(nextKnowledge);
      hindsightUrlInputRef.current?.replaceText(defaults.hindsightUrl);
      graphifyUrlInputRef.current?.replaceText(defaults.graphifyUrl);
      docMaxFilesInputRef.current?.replaceText(String(defaults.docMaxFiles));
      docMaxCharsPerFileInputRef.current?.replaceText(String(defaults.docMaxCharsPerFile));
      docTotalMaxCharsInputRef.current?.replaceText(String(defaults.docTotalMaxChars));

      toast.show("ADE settings reset to defaults", { variant: "success" });
    } else if (settingsState.saveError) {
      toast.error(settingsState.saveError);
    }
  };

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title="Autonomy & Safety Gates">
        <SettingsCard>
          <SettingsSwitch
            label="Approve plan before execution"
            hint="Pause after Debate Loop consensus so you can inspect tasks before worktrees are edited."
            value={draft.requirePlanApproval}
            onValueChange={(requirePlanApproval) => {
              const next = { ...draft, requirePlanApproval };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Final review gate before completion"
            hint="Pause after execution and code review so you can inspect diffs before marking done."
            value={draft.requireFinalApproval}
            onValueChange={(requireFinalApproval) => {
              const next = { ...draft, requireFinalApproval };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Semi-auto no-response timeout"
            hint="If you do not respond at an approval gate within this time, ADE applies the timeout policy below."
            value={timeoutValue}
            options={timeoutOptions}
            onValueChange={(val) => {
              const next = { ...draft, approvalTimeoutMinutes: Number(val) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="When plan gate times out"
            value={draft.onPlanTimeout}
            options={[
              { label: "Auto-approve & start execution", value: "auto_approve" },
              { label: "Cancel run", value: "cancel" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                onPlanTimeout: val as AdeSettings["onPlanTimeout"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="When final gate times out"
            value={draft.onFinalTimeout}
            options={[
              { label: "Auto-complete (keep worktrees untouched)", value: "auto_approve" },
              { label: "Keep waiting indefinitely", value: "keep_waiting" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                onFinalTimeout: val as AdeSettings["onFinalTimeout"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Isolate git tasks in worktrees"
            hint="Create a dedicated Paseo git worktree per task when targeting git repositories."
            value={draft.autoCreateWorktree}
            onValueChange={(autoCreateWorktree) => {
              const next = { ...draft, autoCreateWorktree };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Agent permission mode"
            hint="Autonomous prefers unattended executor modes and auto-approves only in-scope non-destructive tool requests while destructive commands stay guarded."
            value={draft.agentPermissionMode}
            options={[
              { label: "Autonomous (unattended + scoped auto-approve)", value: "autonomous" },
              { label: "Guarded (manual approvals, block destructive)", value: "guarded" },
              { label: "Provider default (keep provider defaults)", value: "provider_default" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                agentPermissionMode: val as AdeSettings["agentPermissionMode"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Auto-approve safe tool permissions"
            hint="When autonomous mode is active, auto-approve in-scope non-destructive kind='tool' requests; destructive patterns remain denied when guarded."
            value={draft.autoApprovePermissions}
            onValueChange={(autoApprovePermissions) => {
              const next = { ...draft, autoApprovePermissions };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Semi-auto destructive command guard"
            hint="Automatically deny dangerous shell patterns (e.g. rm -rf /, git push --force) on ADE agents."
            value={draft.autoGuardPermissions}
            onValueChange={(autoGuardPermissions) => {
              const next = { ...draft, autoGuardPermissions };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Continuous Mode (Queue & Intake)">
        <SettingsCard>
          <SettingsSelect
            label="Runs working at the same time"
            hint="Other runs wait in the queue. Runs paused at an approval gate do not use a slot."
            value={String(draft.maxActiveRuns)}
            options={["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({ label: n, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxActiveRuns: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Gate policy for queued jobs"
            hint="Used by Quick add, the ade_submit_job agent tool and inbox files that do not set one."
            value={draft.intakeDefaultGatePolicy}
            options={[
              { label: "Manual (approve plan and result)", value: "manual" },
              { label: "Review plan (result auto-approved when green)", value: "review_plan" },
              { label: "Auto if green (no plan gate)", value: "auto_if_green" },
              { label: "Full auto (no gates)", value: "full_auto" },
            ]}
            onValueChange={(v) => {
              const next = { ...draft, intakeDefaultGatePolicy: v as AdeSettings["intakeDefaultGatePolicy"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Pause queue after consecutive failures"
            hint="Circuit breaker: stop starting new jobs when this many runs fail in a row (provider outage, bad config)."
            value={String(draft.pauseQueueAfterFailures)}
            options={["0", "2", "3", "5", "10"].map((n) => ({ label: n === "0" ? "Never" : `${n} failures`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, pauseQueueAfterFailures: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Resume interrupted runs"
            hint="After a daemon/plugin restart, runs continue from their phase. Give up after this many restarts of the same run."
            value={String(draft.maxResumeAttempts)}
            options={["0", "1", "3", "5", "10"].map((n) => ({ label: n === "0" ? "Never resume (fail)" : `Up to ${n}×`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxResumeAttempts: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="ade_submit_job tool for every agent"
            hint="Lets any Paseo agent queue work for ADE (and check it with ade_job_status). ADE's own agents never get it."
            value={draft.submitToolScope === "all_agents"}
            onValueChange={(on) => {
              const next = { ...draft, submitToolScope: (on ? "all_agents" : "off") as AdeSettings["submitToolScope"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Watch project inbox folders"
            hint="Queue Markdown files dropped into <project>/.ade/inbox/ of every Paseo project (add .ade/ to .gitignore)."
            value={draft.inboxFolderEnabled}
            onValueChange={(inboxFolderEnabled) => {
              const next = { ...draft, inboxFolderEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Inbox poll interval"
            value={String(draft.inboxPollSeconds)}
            options={["10", "30", "60", "300", "900"].map((n) => ({ label: Number(n) < 60 ? `${n} seconds` : `${Number(n) / 60} minute(s)`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, inboxPollSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`inboxRoots-${inputScopeKey}`}
            ref={inboxRootsInputRef}
            label="Extra inbox roots"
            hint="Comma-separated folders to watch besides Paseo projects (jobs must still resolve to a Paseo project)."
            initialValue={inboxRootsDraft}
            onChangeText={setInboxRootsDraft}
            placeholder="/path/to/project"
          />
          <SettingsAction
            label="Save inbox roots"
            actionLabel={settingsState.saving ? "Saving..." : "Save roots"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, inboxProjectRoots: splitList(inboxRootsDraft) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Archive finished runs' worktrees after"
            hint="Hourly sweep of ADE-created worktrees of finished runs. Archiving can drop uncommitted changes: enable only if results are committed or merged by then. Failed archives are retried next sweep."
            value={String(draft.autoArchiveWorktreesDays)}
            options={["0", "3", "7", "14", "30"].map((n) => ({ label: n === "0" ? "Never (archive manually)" : `${n} days`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, autoArchiveWorktreesDays: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Delivery, Digest & External Intake">
        <SettingsCard>
          <SettingsSelect
            label="Deliver completed runs"
            hint="Applies only to ADE-created worktrees on ade/* branches. Commit / push run on the server outside Paseo permission prompts; pull requests use your gh login."
            value={draft.deliveryMode}
            options={[
              { label: "Leave changes on the ADE branch (default)", value: "branch" },
              { label: "Commit on the ADE branch", value: "commit" },
              { label: "Commit, push and open a pull request (gh)", value: "pull_request" },
            ]}
            onValueChange={(v) => {
              const next = { ...draft, deliveryMode: v as AdeSettings["deliveryMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Hold auto-approval on file conflicts"
            hint="A green final gate still waits for you when another ADE run on the project changed the same files."
            value={draft.blockAutoApproveOnConflicts}
            onValueChange={(blockAutoApproveOnConflicts) => {
              const next = { ...draft, blockAutoApproveOnConflicts };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Daily digest"
            hint="One notification per day: completed, failed, working, queued and waiting runs."
            value={String(draft.dailyDigestHour)}
            options={[{ label: "Off", value: "-1" }, ...["8", "12", "17", "18", "20"].map((h) => ({ label: `At ${h}:00`, value: h }))].concat(
              ["-1", "8", "12", "17", "18", "20"].includes(String(draft.dailyDigestHour))
                ? []
                : [{ label: `At ${draft.dailyDigestHour}:00`, value: String(draft.dailyDigestHour) }],
            )}
            onValueChange={(v) => {
              const next = { ...draft, dailyDigestHour: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`gh-${inputScopeKey}`}
            label="GitHub issue label"
            hint="Queue open issues with this label in every git project (gh CLI, read-only). Empty = off."
            initialValue={externalDraft.githubIssueLabel}
            onChangeText={(githubIssueLabel) => setExternalDraft((d) => ({ ...d, githubIssueLabel }))}
            placeholder="ade"
          />
          <SettingsInput
            key={`linKey-${inputScopeKey}`}
            label="Linear API key"
            hint="Personal API key for read-only Linear intake. Empty = off. Stored in Paseo plugin settings on this host."
            initialValue={externalDraft.linearApiKey}
            onChangeText={(linearApiKey) => setExternalDraft((d) => ({ ...d, linearApiKey }))}
            placeholder="lin_api_…"
          />
          <SettingsInput
            key={`linLabel-${inputScopeKey}`}
            label="Linear label"
            initialValue={externalDraft.linearLabel}
            onChangeText={(linearLabel) => setExternalDraft((d) => ({ ...d, linearLabel }))}
            placeholder="ade"
          />
          <SettingsInput
            key={`linTeams-${inputScopeKey}`}
            label="Linear teams → projects"
            hint="Comma-separated TEAMKEY=/path/to/project entries."
            initialValue={externalDraft.linearTeamProjects}
            onChangeText={(linearTeamProjects) => setExternalDraft((d) => ({ ...d, linearTeamProjects }))}
            placeholder="ENG=/home/me/repo"
          />
          <SettingsSelect
            label="External poll interval"
            value={String(draft.externalPollSeconds)}
            options={["60", "300", "900", "3600"].map((n) => ({ label: `${Number(n) / 60} minute(s)`, value: n })).concat(
              ["60", "300", "900", "3600"].includes(String(draft.externalPollSeconds))
                ? []
                : [{ label: `${draft.externalPollSeconds} seconds`, value: String(draft.externalPollSeconds) }],
            )}
            onValueChange={(v) => {
              const next = { ...draft, externalPollSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsAction
            label="Save external intake"
            actionLabel={settingsState.saving ? "Saving..." : "Save"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = {
                ...draft,
                githubIssueLabel: externalDraft.githubIssueLabel.trim(),
                linearApiKey: externalDraft.linearApiKey.trim(),
                linearLabel: externalDraft.linearLabel.trim() || "ade",
                linearTeamProjects: splitList(externalDraft.linearTeamProjects),
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Debate, Spec & Verification">
        <SettingsCard>
          <SettingsSelect
            label="Default max debate rounds"
            hint="Number of Proposer/Critic rounds before Synthesizer consolidates (1–6)."
            value={String(draft.defaultMaxDebateRounds)}
            options={["1", "2", "3", "4", "5", "6"].map((n) => ({
              label: `${n} round${n === "1" ? "" : "s"}`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxDebateRounds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Default review cycles"
            hint="Max Executor/Reviewer fix iterations per task (0–4)."
            value={String(draft.defaultMaxReviewCycles)}
            options={["0", "1", "2", "3", "4"].map((n) => ({
              label: `${n} cycle${n === "1" ? "" : "s"}`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxReviewCycles: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Default max concurrent tasks"
            hint="Bounded worker pool concurrency during task execution (1–8)."
            value={String(draft.defaultMaxConcurrentTasks)}
            options={["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => ({
              label: `${n} task${n === "1" ? "" : "s"} in parallel`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxConcurrentTasks: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Default scaling mode"
            hint="Auto grows the worker pool to every task that can run in parallel (bounded by the auto cap); Fixed uses max concurrent tasks."
            value={draft.defaultScalingMode}
            options={[
              { label: "Auto-scale with parallel work", value: "auto" },
              { label: "Fixed pool size", value: "fixed" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, defaultScalingMode: val as AdeSettings["defaultScalingMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Auto-scale cap"
            hint="Upper bound on parallel tasks when scaling mode is Auto (1–16)."
            value={String(draft.defaultMaxAutoConcurrency)}
            options={Array.from({ length: 16 }, (_, i) => String(i + 1)).map((n) => ({
              label: `Up to ${n} task${n === "1" ? "" : "s"}`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, defaultMaxAutoConcurrency: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Spec-driven workflow mode"
            hint="Embedded produces a structured SpecDocument from debate and enforces it across execution and review."
            value={draft.specMode}
            options={[
              { label: "Embedded (generate & enforce SpecDocument)", value: "embedded" },
              { label: "Off (task plan only)", value: "off" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, specMode: val as AdeSettings["specMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Formal Verification (AnTT)">
        <SettingsCard>
          <SettingsSelect
            label="Formal verification"
            hint="AnTT proves the agreed properties about a small model of the design (not the code itself); code is tied to the model by review and tests. Needs the antt and antt-core binaries."
            value={draft.verificationMode}
            options={[
              { label: "Off", value: "off" },
              { label: "AnTT model proofs", value: "antt" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, verificationMode: val as AdeSettings["verificationMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Code conformance target"
            hint="Review: LLM reviewer compares code with the model. Property tests: ADE runs the task's property tests. Differential: also compares code output with the model's normal forms (antt nf)."
            value={draft.conformanceMode}
            options={[
              { label: "Review only", value: "review" },
              { label: "Property tests (default)", value: "property_tests" },
              { label: "Differential tests", value: "differential" },
            ]}
            onValueChange={(val) => {
              const next = { ...draft, conformanceMode: val as AdeSettings["conformanceMode"] };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Max proof attempts"
            hint="Prover turns before the formal task fails (each attempt is checked by ADE's proof gate)."
            value={String(draft.maxProofAttempts)}
            options={["1", "2", "3", "4", "5", "6"].map((n) => ({ label: `${n} attempt${n === "1" ? "" : "s"}`, value: n }))}
            onValueChange={(v) => {
              const next = { ...draft, maxProofAttempts: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="AnTT check timeout"
            value={String(draft.anttCheckTimeoutSeconds)}
            options={Array.from(new Set(["60", "300", "600", "1200", "3600", String(draft.anttCheckTimeoutSeconds)])).map((n) => ({
              label: `${Math.round(Number(n) / 60) || 1} min`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, anttCheckTimeoutSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Conformance command timeout"
            value={String(draft.conformanceTimeoutSeconds)}
            options={Array.from(new Set(["60", "300", "600", "1800", String(draft.conformanceTimeoutSeconds)])).map((n) => ({
              label: `${Math.round(Number(n) / 60) || 1} min`,
              value: n,
            }))}
            onValueChange={(v) => {
              const next = { ...draft, conformanceTimeoutSeconds: Number(v) };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Recheck with the proved kernel at the final gate"
            hint="Re-run the whole check into an empty cache and have antt-core (the proved kernel) recheck every theorem."
            value={draft.finalKernelRecheck}
            onValueChange={(finalKernelRecheck) => {
              const next = { ...draft, finalKernelRecheck };
              setDraft(next);
              void saveAll(next);
            }}
          />
          {(
            [
              ["anttBinaryPath", "antt binary", "Path to the antt executable (or a name on PATH).", "antt"],
              ["anttCoreBinaryPath", "antt-core binary", "Path to antt-core (the proved-kernel rechecker).", "antt-core"],
              ["anttLibPath", "AnTT standard library", "Folder ANTT/lib (copied with cp -rL); mounted as std and native.", "/path/to/antt/lib"],
              ["anttSkillPath", "AnTT skill file", "Optional SKILL.md given to the prover as a reference (rattle/skills/antt/SKILL.md).", "/path/to/skills/antt/SKILL.md"],
              ["formalDir", "Formal model folder", "Relative to the primary workspace (or absolute).", "formal"],
              ["allowedAxioms", "Allowed axioms", "Comma-separated whole names, e.g. Prim.Axiom.lem. Empty = none.", ""],
              ["allowedNativeExtensions", "Native extensions", "Comma-separated; omega and grind need nat.", "nat"],
            ] as const
          ).map(([key, label, hint, placeholder]) => (
            <SettingsInput
              key={`${key}-${inputScopeKey}`}
              ref={(handle) => {
                formalInputRefs.current[key] = handle;
              }}
              label={label}
              hint={hint}
              initialValue={formalText?.[key] ?? ""}
              onChangeText={(text) => setFormalText((cur) => ({ ...(cur ?? formalTextFrom(draft)), [key]: text }))}
              placeholder={placeholder}
            />
          ))}
          <SettingsAction
            label="Save AnTT paths & lists"
            actionLabel={settingsState.saving ? "Saving..." : "Save"}
            disabled={settingsState.saving || !formalText}
            onPress={() => {
              if (!formalText) return;
              const next: AdeSettings = {
                ...draft,
                anttBinaryPath: formalText.anttBinaryPath.trim() || "antt",
                anttCoreBinaryPath: formalText.anttCoreBinaryPath.trim() || "antt-core",
                anttLibPath: formalText.anttLibPath.trim(),
                anttSkillPath: formalText.anttSkillPath.trim(),
                formalDir: formalText.formalDir.trim() || "formal",
                allowedAxioms: splitList(formalText.allowedAxioms),
                allowedNativeExtensions: splitList(formalText.allowedNativeExtensions),
              };
              setDraft(next);
              void saveAll(next, "AnTT settings saved");
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Documentation Scan">
        <SettingsCard>
          <SettingsInput
            key={`docMaxFiles-${inputScopeKey}`}
            ref={docMaxFilesInputRef}
            label="Max files per scan"
            hint="Integer between 5 and 100 (default 25)."
            error={docErrors.docMaxFiles ?? null}
            initialValue={docMaxFilesDraft}
            onChangeText={(text) => {
              setDocMaxFilesDraft(text);
              const res = validateDocLimitField("docMaxFiles", text);
              setDocErrors((cur) => ({ ...cur, docMaxFiles: res.valid ? undefined : res.error }));
            }}
            placeholder="25"
          />
          <SettingsInput
            key={`docMaxCharsPerFile-${inputScopeKey}`}
            ref={docMaxCharsPerFileInputRef}
            label="Max characters per file"
            hint="Integer between 1000 and 40000 (default 12000)."
            error={docErrors.docMaxCharsPerFile ?? null}
            initialValue={docMaxCharsPerFileDraft}
            onChangeText={(text) => {
              setDocMaxCharsPerFileDraft(text);
              const res = validateDocLimitField("docMaxCharsPerFile", text);
              setDocErrors((cur) => ({
                ...cur,
                docMaxCharsPerFile: res.valid ? undefined : res.error,
              }));
            }}
            placeholder="12000"
          />
          <SettingsInput
            key={`docTotalMaxChars-${inputScopeKey}`}
            ref={docTotalMaxCharsInputRef}
            label="Total scan character budget"
            hint="Integer between 5000 and 150000 (default 60000)."
            error={docErrors.docTotalMaxChars ?? null}
            initialValue={docTotalMaxCharsDraft}
            onChangeText={(text) => {
              setDocTotalMaxCharsDraft(text);
              const res = validateDocLimitField("docTotalMaxChars", text);
              setDocErrors((cur) => ({
                ...cur,
                docTotalMaxChars: res.valid ? undefined : res.error,
              }));
            }}
            placeholder="60000"
          />
          <SettingsAction
            label="Save documentation scan limits"
            actionLabel={settingsState.saving ? "Saving..." : "Save limits"}
            disabled={settingsState.saving}
            onPress={() => void handleSaveDocLimits()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Default Role Providers">
        <SettingsCard>
          <SettingsSelect
            label="Proposer (Lead Architect)"
            value={draft.proposerProvider}
            options={optionsWithCurrent(draft.proposerProvider)}
            onValueChange={(proposerProvider) => {
              const next = { ...draft, proposerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Critic (Challenger)"
            value={draft.criticProvider}
            options={optionsWithCurrent(draft.criticProvider)}
            onValueChange={(criticProvider) => {
              const next = { ...draft, criticProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Synthesizer (Consolidator)"
            hint="Used when Proposer and Critic finish all rounds without consensus."
            value={draft.synthesizerProvider}
            options={optionsWithCurrent(draft.synthesizerProvider)}
            onValueChange={(synthesizerProvider) => {
              const next = { ...draft, synthesizerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Executor (Implementer)"
            value={draft.executorProvider}
            options={optionsWithCurrent(draft.executorProvider)}
            onValueChange={(executorProvider) => {
              const next = { ...draft, executorProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Reviewer (Verifier)"
            value={draft.reviewerProvider}
            options={optionsWithCurrent(draft.reviewerProvider)}
            onValueChange={(reviewerProvider) => {
              const next = { ...draft, reviewerProvider };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsAction
            label="Discovered providers"
            hint={
              providersQuery.isFetching
                ? "Refreshing enabled providers from host daemon..."
                : `${providersQuery.data?.providers.length ?? 0} provider/model option(s) available`
            }
            actionLabel={providersQuery.isFetching ? "Refreshing..." : "Refresh providers"}
            disabled={providersQuery.isFetching}
            onPress={() => void providersQuery.refetch()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Memory & Knowledge Graph (hindsight + graphify)">
        <SettingsCard>
          <SettingsSwitch
            label="Enable memory integration"
            hint="Attach hindsight (recall/retain) and graphify MCP servers to ADE agents and inject recalled memory into debate context."
            value={draft.memoryEnabled}
            onValueChange={(memoryEnabled) => {
              const next = { ...draft, memoryEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Hindsight memory (recall/retain)"
            hint="Call hindsight recall before debate and retain run outcomes on completion."
            value={draft.hindsightEnabled}
            onValueChange={(hindsightEnabled) => {
              const next = { ...draft, hindsightEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`hindsightUrl-${inputScopeKey}`}
            ref={hindsightUrlInputRef}
            label="Hindsight MCP URL"
            hint="Streamable-HTTP MCP endpoint for hindsight memory."
            initialValue={hindsightUrlDraft}
            onChangeText={setHindsightUrlDraft}
            placeholder="http://localhost:8888/mcp/memory/"
          />
          <SettingsAction
            label="Save hindsight URL"
            actionLabel={settingsState.saving ? "Saving..." : "Save URL"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, hindsightUrl: hindsightUrlDraft.trim() };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSwitch
            label="Graphify knowledge graph"
            hint="Attach the graphify MCP server so agents can query the code/document graph."
            value={draft.graphifyEnabled}
            onValueChange={(graphifyEnabled) => {
              const next = { ...draft, graphifyEnabled };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsInput
            key={`graphifyUrl-${inputScopeKey}`}
            ref={graphifyUrlInputRef}
            label="Graphify MCP URL"
            hint="SSE MCP endpoint for graphify."
            initialValue={graphifyUrlDraft}
            onChangeText={setGraphifyUrlDraft}
            placeholder="http://localhost:8889/sse"
          />
          <SettingsAction
            label="Save graphify URL"
            actionLabel={settingsState.saving ? "Saving..." : "Save URL"}
            disabled={settingsState.saving}
            onPress={() => {
              const next = { ...draft, graphifyUrl: graphifyUrlDraft.trim() };
              setDraft(next);
              void saveAll(next);
            }}
          />
          <SettingsSelect
            label="Memory scope"
            hint="Which ADE roles receive the hindsight/graphify MCP servers."
            value={draft.memoryScope}
            options={[
              { label: "All roles (debate + execution)", value: "all_roles" },
              { label: "Debate roles only (proposer/critic/synthesizer)", value: "debate_only" },
              { label: "Execution roles only (executor/reviewer)", value: "execution_only" },
            ]}
            onValueChange={(val) => {
              const next = {
                ...draft,
                memoryScope: val as AdeSettings["memoryScope"],
              };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Central Knowledge Paths">
        <SettingsCard>
          <SettingsInput
            key={`knowledgePaths-${inputScopeKey}`}
            ref={knowledgeInputRef}
            label="Default knowledge directories"
            hint="Comma-separated absolute paths (e.g. /Users/longnguyen/projects/memory)"
            initialValue={knowledgeDraft}
            onChangeText={setKnowledgeDraft}
            placeholder="/path/to/docs, /path/to/memory"
          />
          <SettingsAction
            label="Save knowledge paths"
            actionLabel={settingsState.saving ? "Saving..." : "Save paths"}
            disabled={settingsState.saving}
            onPress={() => {
              const knowledgePaths = knowledgeDraft
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean);
              const next = { ...draft, knowledgePaths };
              setDraft(next);
              void saveAll(next);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Reset">
        <SettingsCard>
          <SettingsAction
            label="Reset ADE settings"
            hint="Restore all settings above (gates, permissions, doc limits, providers, memory, knowledge paths) to defaults."
            actionLabel={settingsState.saving ? "Resetting..." : "Reset to defaults"}
            disabled={settingsState.saving}
            onPress={() => void handleReset()}
          />
          {settingsState.saveError ? (
            <SettingsRow label="Save error" error={settingsState.saveError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
