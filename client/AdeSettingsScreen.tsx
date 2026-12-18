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
  const [hindsightUrlDraft, setHindsightUrlDraft] = useState("");
  const [graphifyUrlDraft, setGraphifyUrlDraft] = useState("");
  const [docMaxFilesDraft, setDocMaxFilesDraft] = useState("25");
  const [docMaxCharsPerFileDraft, setDocMaxCharsPerFileDraft] = useState("12000");
  const [docTotalMaxCharsDraft, setDocTotalMaxCharsDraft] = useState("60000");
  const [docErrors, setDocErrors] = useState<DocLimitErrors>({});
  const [resetCounter, setResetCounter] = useState(0);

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

    if (!prev || prev.hindsightUrl !== readyValues.hindsightUrl) {
      setHindsightUrlDraft(readyValues.hindsightUrl);
      hindsightUrlInputRef.current?.replaceText(readyValues.hindsightUrl);
    }

    if (!prev || prev.graphifyUrl !== readyValues.graphifyUrl) {
      setGraphifyUrlDraft(readyValues.graphifyUrl);
      graphifyUrlInputRef.current?.replaceText(readyValues.graphifyUrl);
    }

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
      setHindsightUrlDraft(defaults.hindsightUrl);
      setGraphifyUrlDraft(defaults.graphifyUrl);
      setDocMaxFilesDraft(String(defaults.docMaxFiles));
      setDocMaxCharsPerFileDraft(String(defaults.docMaxCharsPerFile));
      setDocTotalMaxCharsDraft(String(defaults.docTotalMaxChars));
      setDocErrors({});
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
