import type { MinorConcern, WorkspaceTaskPlan } from "../../shared/contracts";

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const normalizeId = (id: string): string => id.trim().toLowerCase();

function uniqueByText(concerns: readonly MinorConcern[]): MinorConcern[] {
  const seen = new Set<string>();
  return concerns.filter((concern) => {
    const key = oneLine(concern.text).toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Whole-id match: `task-1` is not mentioned by `task-10`. Plain words and bare numbers are not ids. */
function mentions(text: string, id: string): boolean {
  const trimmed = id.trim();
  if (!/\p{L}/u.test(trimmed) || !/[\d_-]/.test(trimmed)) return false;
  const escaped = trimmed.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_\\-])${escaped}(?![\\p{L}\\p{N}_\\-]|\\.\\p{N})`, "iu").test(text);
}

/** Code tasks a concern belongs to. Only code tasks count as matches, so a concern is never lost. */
function routeConcern(concern: MinorConcern, codeTasks: readonly WorkspaceTaskPlan[]): readonly WorkspaceTaskPlan[] {
  const taskIds = new Set((concern.taskIds ?? []).map(normalizeId));
  const byTask = codeTasks.filter((task) => taskIds.has(normalizeId(task.id)));
  if (byTask.length > 0) return byTask;

  const requirementIds = new Set((concern.requirementIds ?? []).map(normalizeId));
  const byRequirement = codeTasks.filter((task) =>
    (task.requirementIds ?? []).some((id) => requirementIds.has(normalizeId(id))),
  );
  if (byRequirement.length > 0) return byRequirement;

  const byText = codeTasks.filter((task) =>
    [task.id, ...(task.requirementIds ?? [])].some((id) => mentions(concern.text, id)),
  );
  return byText.length > 0 ? byText : codeTasks;
}

/** Concerns relevant to one code task; a concern that matches no task goes to every code task. */
export function minorConcernsForTask(
  concerns: readonly MinorConcern[] | undefined,
  task: WorkspaceTaskPlan,
  allTasks: readonly WorkspaceTaskPlan[],
): MinorConcern[] {
  if (!concerns?.length || task.kind === "formal") return [];
  const codeTasks = allTasks.filter((candidate) => candidate.kind !== "formal");
  return uniqueByText(
    concerns.filter((concern) => routeConcern(concern, codeTasks).some((target) => target.id === task.id)),
  );
}

/** Prompt section for executor and reviewer turns, "" when there is nothing to carry. */
export function minorConcernsPromptSection(
  concerns: readonly MinorConcern[] | undefined,
  task: WorkspaceTaskPlan,
  allTasks: readonly WorkspaceTaskPlan[],
): string {
  const relevant = minorConcernsForTask(concerns, task, allTasks);
  if (relevant.length === 0) return "";
  return [
    "## Minor Concerns From Plan Review (non-blocking)",
    "The plan was approved with these small remarks still open. Honour them where they are relevant to this task. They never block approval.",
    ...relevant.map((concern) => `- ${oneLine(concern.text)}`),
  ].join("\n");
}

/** Vietnamese section for the plan-gate summary, "" when there is nothing to show. */
export function minorConcernsGateSection(concerns: readonly MinorConcern[] | undefined): string {
  const unique = uniqueByText(concerns ?? []);
  if (unique.length === 0) return "";
  return [
    "## Góp ý nhỏ còn lại (không chặn)",
    ...unique.map((concern) => {
      const ids = [...new Set([...(concern.taskIds ?? []), ...(concern.requirementIds ?? [])])];
      return `- ${oneLine(concern.text)}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
    }),
  ].join("\n");
}
