import { type AdeRunSummary, type CommitType, RUN_PRIORITY_DEFAULT } from "../../shared/contracts";
import { deriveTicketTitle } from "../../shared/tickets";

/** State, checks and payloads of the "Việc mới" form. */

export interface PriorityPreset {
  key: "low" | "medium" | "high";
  label: string;
  priority: number;
}

/** What a person chooses from. Agents and job files still use 0–9. */
export const PRIORITY_PRESETS: readonly PriorityPreset[] = [
  { key: "low", label: "Thấp", priority: 2 },
  { key: "medium", label: "Thường", priority: 5 },
  { key: "high", label: "Gấp", priority: 8 },
];

/** The level a priority belongs to, also when an agent chose a number between the presets. */
export function priorityLevel(priority: number = RUN_PRIORITY_DEFAULT): PriorityPreset["key"] {
  if (priority >= 7) return "high";
  return priority >= 4 ? "medium" : "low";
}

export interface JobFormState {
  goal: string;
  projectId: string | null;
  /** The number of the run or template until the person picks a level. */
  priority: number;
  templateId: string | null;
  commitType: CommitType | null;
  /** Null: as the template says. */
  integrationTests: boolean | null;
  /** Selected predecessor run ids for `dependsOn`. */
  dependsOn: string[];
}

export function canSubmitJobForm(form: Pick<JobFormState, "goal" | "projectId">): boolean {
  return form.goal.trim().length > 0 && form.projectId !== null;
}

export interface SubmitJobPayload {
  goal: string;
  title: string;
  projectId: string;
  priority: number;
  knowledgePaths: string[];
  source: "ui";
  template?: string;
  commitType?: CommitType;
  configOverrides?: { integrationTests: boolean };
  dependsOn?: string[];
}

/** `template`, `commitType`, `configOverrides` and `dependsOn` appear only when set. */
export function buildSubmitJobInput(form: JobFormState): SubmitJobPayload {
  const goal = form.goal.trim();
  const payload: SubmitJobPayload = {
    goal,
    title: deriveTicketTitle(goal),
    projectId: form.projectId!,
    priority: form.priority,
    knowledgePaths: [],
    source: "ui",
  };
  if (form.templateId) payload.template = form.templateId;
  if (form.commitType) payload.commitType = form.commitType;
  if (form.integrationTests !== null) payload.configOverrides = { integrationTests: form.integrationTests };
  if (form.dependsOn.length > 0) payload.dependsOn = [...form.dependsOn];
  return payload;
}

export interface UpdateRunPayload {
  runId: string;
  goal: string;
  title: string;
  priority: number;
}

export function buildUpdateRunInput(
  run: Pick<AdeRunSummary, "id" | "title">,
  form: JobFormState,
): UpdateRunPayload {
  const goal = form.goal.trim();
  return {
    runId: run.id,
    goal,
    title: deriveTicketTitle(goal) || run.title,
    priority: form.priority,
  };
}

/** A job cannot follow one that is over: a failed predecessor would cancel it. */
const OVER = new Set<AdeRunSummary["status"]>(["failed", "canceled", "completed"]);
const WORKING = new Set<AdeRunSummary["status"]>(["reading_docs", "debating", "executing"]);

/** Jobs a new one may wait for: those at work first, then the queued ones, then the rest. */
export function eligibleDependencies(runs: readonly AdeRunSummary[]): AdeRunSummary[] {
  const rank = ({ status }: AdeRunSummary) => (WORKING.has(status) ? 0 : status === "queued" ? 1 : 2);
  return runs.filter(({ status }) => !OVER.has(status)).sort((a, b) => rank(a) - rank(b));
}
