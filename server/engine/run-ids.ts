export function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Short, branch-safe suffix of a run id ("ade-mxxna0pw-60gv6" → "60gv6"). */
export function runShortId(runId: string): string {
  const tail = runId.split("-").filter(Boolean).pop() ?? runId;
  return (tail.length >= 4 ? tail : runId.replace(/[^a-zA-Z0-9]/g, "")).slice(-6);
}

/** Start of the names of the branches a run works on; also tells its worktrees from the person's checkout. */
export const jobBranchPrefix = (runId: string): string => `ade/${runShortId(runId)}-`;

/** Lower-case words joined by "-", without accents ("Sửa lỗi đăng nhập" → "sua-loi-dang-nhap"). */
export function sanitizeBranchSlug(name: string, maxLength = 24): string {
  const slug = name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("đ", "d")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLength) return slug || "run";
  // Whole words only, unless the first one is already too long.
  const cut = slug.slice(0, maxLength + 1);
  return cut.includes("-") ? cut.slice(0, cut.lastIndexOf("-")) : slug.slice(0, maxLength);
}
