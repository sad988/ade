export function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Short, branch-safe suffix of a run id ("ade-mxxna0pw-60gv6" → "60gv6"). */
export function runShortId(runId: string): string {
  const tail = runId.split("-").filter(Boolean).pop() ?? runId;
  return (tail.length >= 4 ? tail : runId.replace(/[^a-zA-Z0-9]/g, "")).slice(-6);
}

export function sanitizeBranchSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "run"
  );
}
