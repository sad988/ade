/** Runs whose id, title or goal has the text in it; every run when there is no text. */
export function filterRuns<T extends { id: string; title: string; goal: string }>(runs: readonly T[], search: string): T[] {
  const needle = search.trim().toLowerCase();
  return runs.filter((run) => [run.id, run.title, run.goal].some((text) => text.toLowerCase().includes(needle)));
}
