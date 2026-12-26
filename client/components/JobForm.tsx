import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProject, useProjects, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import {
  type AdeRun,
  type AdeRunSummary,
  deleteJobTemplateRpc,
  getRunRpc,
  importJobsRpc,
  type JobTemplate,
  listJobTemplatesRpc,
  type QueueState,
  RUN_PRIORITY_DEFAULT,
  submitJobRpc,
  updateRunRpc,
} from "../../shared/contracts";
import { takesJobs } from "../lib/home";
import { buildSubmitJobInput, buildUpdateRunInput, canSubmitJobForm, eligibleDependencies, type JobFormState, PRIORITY_PRESETS, priorityLevel } from "../lib/job-form";
import { COMMIT_TYPE_OPTIONS, importRequestFromText } from "../lib/queue-helpers";
import { spacing } from "../lib/ui-tokens";
import { canEditWaiting } from "../lib/work-helpers";
import { Dropdown } from "./Dropdown";
import { ActionButton, fontSizes, inputStyle, Segmented } from "./ui-primitives";

type Theme = PluginHostProps["theme"];

const NONE = "";
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function Field({ label, inRow, theme, children }: { label: string; inRow?: boolean; theme: Theme; children: ReactNode }) {
  return (
    <View style={{ gap: 5, ...(inRow ? { flexGrow: 1, flexBasis: 200 } : {}) }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).sm }}>{label}</Text>
      {children}
    </View>
  );
}

function SwitchRow({ label, value, onChange, theme }: { label: string; value: boolean; onChange: (value: boolean) => void; theme: Theme }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 34 }}>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={{ true: theme.colors.accent, false: theme.colors.surface2 }} />
      <Pressable accessible={false} onPress={() => onChange(!value)} style={{ flex: 1 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: fontSizes(theme).base }}>{label}</Text>
      </Pressable>
    </View>
  );
}

/** Project names come from a hook per project, so each option is its own component. */
function ProjectOption({ projectRef, selected, onSelect, theme, touch }: { projectRef: ProjectRef; selected: boolean; onSelect: () => void; theme: Theme; touch: boolean }) {
  const name = useProject(projectRef, ({ displayName }) => displayName);
  if (!name) return null;
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      onPress={onSelect}
      style={{
        minHeight: touch ? 44 : 34,
        justifyContent: "center",
        paddingHorizontal: spacing.md,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.foregroundMuted : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : "transparent",
      }}
    >
      <Text style={{ color: selected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: fontSizes(theme).base, fontWeight: selected ? "600" : "400" }}>{name}</Text>
    </Pressable>
  );
}

function initialForm(run: AdeRun | null, projectId: string | null): JobFormState {
  return {
    goal: run?.goal ?? "",
    projectId: run ? (run.deferredProjects?.primaryProjectId ?? "") : projectId,
    priority: run?.intake?.priority ?? RUN_PRIORITY_DEFAULT,
    templateId: null,
    commitType: null,
    integrationTests: null,
    dependsOn: [],
  };
}

interface FormProps {
  theme: Theme;
  host: PluginHostProps["host"];
  touch: boolean;
  runs: readonly AdeRunSummary[];
  queue: QueueState | null;
  /** Chosen from the start. */
  projectId?: string;
  onClose: () => void;
  /** The long form: several workspaces, a specification, models for this job only. */
  onFullForm: () => void;
}

function FormBody({ run, theme, host, touch, runs, queue, projectId, onClose, onFullForm }: FormProps & { run: AdeRun | null }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const projectRefs = useProjects({ hosts: [host.id], where: takesJobs });
  const [form, setForm] = useState(() => initialForm(run, projectId ?? (projectRefs.length === 1 ? projectRefs[0]!.id : null)));
  const [more, setMore] = useState(false);
  const [isList, setIsList] = useState(false);
  const [sequential, setSequential] = useState(false);
  const change = (part: Partial<JobFormState>) => setForm((was) => ({ ...was, ...part }));
  const { sm, base } = fontSizes(theme);

  const listTemplates = useRpc(listJobTemplatesRpc);
  const { data: templateData } = useQuery({
    queryKey: ["ade", "templates", host.id, form.projectId],
    queryFn: () => listTemplates(form.projectId ? { projectId: form.projectId } : {}),
    enabled: !run,
  });
  const templates = templateData?.templates ?? [];
  const template = templates.find(({ id }) => id === form.templateId);
  const applyTemplate = (next: JobTemplate | undefined) =>
    change({
      templateId: next?.id ?? null,
      commitType: next?.commitType ?? null,
      integrationTests: null,
      ...(next?.priority === undefined ? {} : { priority: next.priority }),
    });

  const refresh = () => {
    for (const key of ["runs", "queue", "run"]) void queryClient.invalidateQueries({ queryKey: ["ade", key, host.id] });
  };
  const deleteTemplate = useRpc(deleteJobTemplateRpc);
  const removeTemplate = useMutation({
    mutationFn: (id: string) => deleteTemplate({ id }),
    onSuccess: () => {
      applyTemplate(undefined);
      void queryClient.invalidateQueries({ queryKey: ["ade", "templates", host.id] });
    },
    onError: (err) => toast.error(errorText(err)),
  });

  // One line that is the path of a job file is always an import; pasted lists have to be marked, a goal may look like one.
  const request = run ? null : importRequestFromText(form.goal, null);
  const importing = request !== null && ("path" in request || isList) ? request : null;

  const submitJob = useRpc(submitJobRpc);
  const importJobs = useRpc(importJobsRpc);
  const updateRun = useRpc(updateRunRpc);
  const save = useMutation({
    mutationFn: async (): Promise<string> => {
      if (run) {
        await updateRun(buildUpdateRunInput(run, form));
        return "Đã lưu thay đổi";
      }
      if (importing) {
        const result = await importJobs({ ...importing, ...(form.projectId ? { projectId: form.projectId } : {}), ...(sequential ? { sequential } : {}) });
        const known = result.deduplicated ? `, ${result.deduplicated} việc đã có sẵn` : "";
        return `Đã thêm ${result.runs.length - result.deduplicated} việc${known}`;
      }
      await submitJob(buildSubmitJobInput(form));
      return "Đã thêm việc";
    },
    onSuccess: (message) => {
      toast.show(message, { variant: "success" });
      refresh();
      onClose();
    },
    onError: (err) => toast.error(errorText(err)),
  });

  const locked = run !== null && !canEditWaiting(run, queue);
  const ready = !locked && !save.isPending && (importing ? true : canSubmitJobForm(form));
  const dependencies = eligibleDependencies(runs).filter(({ id }) => !form.dependsOn.includes(id));

  return (
    <View style={{ gap: 14 }}>
      {locked ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: base }}>Việc này đã bắt đầu nên không sửa được nữa. Mở việc để gửi chỉ đạo.</Text>
      ) : null}
      <TextInput
        value={form.goal}
        onChangeText={(goal) => change({ goal })}
        multiline
        autoFocus={!touch}
        accessibilityLabel="Yêu cầu"
        placeholder="Bạn cần ADE làm gì? Có thể dán đường dẫn file danh sách việc (.json, .csv, .md)"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{ ...inputStyle(theme, touch), minHeight: 132, maxHeight: 320, textAlignVertical: "top" }}
      />
      {importing ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>
          ADE kiểm tra mọi dòng trước; một dòng sai thì không việc nào được thêm. Dòng không ghi dự án sẽ thuộc dự án chọn dưới đây.
        </Text>
      ) : null}

      {run ? null : (
        <Field label="Dự án" theme={theme}>
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
            {projectRefs.map((ref) => (
              <ProjectOption key={ref.key} projectRef={ref} selected={ref.id === form.projectId} onSelect={() => change({ projectId: ref.id })} theme={theme} touch={touch} />
            ))}
            {projectRefs.length === 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: base }}>Máy này chưa có dự án nào. Thêm dự án trong Paseo trước.</Text> : null}
          </View>
        </Field>
      )}
      {importing ? (
        <SwitchRow label="Chạy lần lượt, việc sau chờ việc trước" value={sequential} onChange={setSequential} theme={theme} />
      ) : (
        <Field label="Ưu tiên" theme={theme}>
          <Segmented
            options={PRIORITY_PRESETS.map(({ key, label }) => ({ value: key, label }))}
            value={priorityLevel(form.priority)}
            onChange={(level) => change({ priority: PRIORITY_PRESETS.find(({ key }) => key === level)!.priority })}
            theme={theme}
            touch={touch}
          />
        </Field>
      )}

      {more && !run ? (
        <View style={{ gap: 14 }}>
          {importing ? null : (
            <>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
                <Field label="Mẫu" inRow theme={theme}>
                  <Dropdown
                    label="Mẫu"
                    value={form.templateId ?? NONE}
                    options={[{ value: NONE, label: "Không dùng" }, ...templates.map(({ id, name }) => ({ value: id, label: name }))]}
                    onChange={(id) => applyTemplate(templates.find((one) => one.id === id))}
                    theme={theme}
                    touch={touch}
                  />
                  {template?.description ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: sm }}>{template.description}</Text> : null}
                  {template && !template.builtIn ? (
                    <View style={{ flexDirection: "row" }}>
                      <ActionButton label="Xóa mẫu này" variant="danger" compact touch={touch} theme={theme} disabled={removeTemplate.isPending} onPress={() => removeTemplate.mutate(template.id)} />
                    </View>
                  ) : null}
                </Field>
                <Field label="Loại commit" inRow theme={theme}>
                  <Dropdown
                    label="Loại commit"
                    value={form.commitType ?? NONE}
                    options={COMMIT_TYPE_OPTIONS.map(({ value, label }) => ({ value: value ?? NONE, label }))}
                    onChange={(chosen) => change({ commitType: COMMIT_TYPE_OPTIONS.find(({ value }) => value === chosen)?.value ?? null })}
                    theme={theme}
                    touch={touch}
                  />
                </Field>
              </View>
              {runs.length > 0 ? (
                <Field label="Chạy sau việc" theme={theme}>
                  {form.dependsOn.map((id) => {
                    const title = runs.find((other) => other.id === id)?.title ?? id;
                    return (
                      <View key={id} style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
                        <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: base }}>
                          {title}
                        </Text>
                        <ActionButton label="Bỏ" accessibilityLabel={`Không chờ ${title}`} variant="ghost" compact touch={touch} theme={theme} onPress={() => change({ dependsOn: form.dependsOn.filter((other) => other !== id) })} />
                      </View>
                    );
                  })}
                  <Dropdown
                    label="Chạy sau việc"
                    value={NONE}
                    options={[{ value: NONE, label: form.dependsOn.length > 0 ? "Thêm việc cần chờ" : "Không chờ việc nào" }, ...dependencies.map(({ id, title }) => ({ value: id, label: title }))]}
                    onChange={(id) => {
                      if (id !== NONE) change({ dependsOn: [...form.dependsOn, id] });
                    }}
                    theme={theme}
                    touch={touch}
                  />
                </Field>
              ) : null}
              <SwitchRow
                label="Chạy test tích hợp ở cuối"
                value={form.integrationTests ?? template?.configOverrides.integrationTests ?? false}
                onChange={(integrationTests) => change({ integrationTests })}
                theme={theme}
              />
            </>
          )}
          <SwitchRow label="Nội dung trên là danh sách nhiều việc (JSON, CSV, Markdown)" value={importing !== null} onChange={setIsList} theme={theme} />
          <View style={{ flexDirection: "row" }}>
            <ActionButton label="Chọn nhiều workspace, đặc tả hoặc mô hình riêng" compact touch={touch} theme={theme} onPress={onFullForm} />
          </View>
        </View>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        {run ? null : <ActionButton label={more ? "Ẩn tùy chọn" : "Tùy chọn thêm"} variant="ghost" touch={touch} theme={theme} onPress={() => setMore((was) => !was)} />}
        <View style={{ flex: 1 }} />
        <ActionButton
          label={save.isPending ? "Đang lưu…" : run ? "Lưu thay đổi" : importing ? "Nhập danh sách" : "Thêm việc"}
          variant="primary"
          touch={touch}
          theme={theme}
          disabled={!ready}
          onPress={() => save.mutate()}
        />
      </View>
    </View>
  );
}

/** Gives ADE a job, a list of jobs, or changes one that has not started. */
export function JobForm({ editRunId, ...props }: FormProps & { editRunId: string | null }) {
  const { host, theme, onClose } = props;
  const getRun = useRpc(getRunRpc);
  const { data, isLoading } = useQuery({
    queryKey: ["ade", "run", host.id, editRunId],
    queryFn: () => getRun({ runId: editRunId! }),
    enabled: editRunId !== null,
  });
  const run = data?.run ?? null;
  const note = isLoading ? "Đang tải…" : editRunId && !run ? "Việc này không còn nữa." : null;
  return (
    <Modal title={editRunId ? "Sửa việc đang chờ" : "Việc mới"} open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Modal.Content>
        {note ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSizes(theme).base }}>{note}</Text> : <FormBody key={run?.id ?? "new"} run={run} {...props} />}
      </Modal.Content>
    </Modal>
  );
}
