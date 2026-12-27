/** Checks the `reuse` of a contract against the code: a file or name that is not there is an API the Proposer made up. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { ownsFile } from "./files";

/** A flow whose files may not exist yet: it creates them when its code is written. */
export interface ReuseOwner {
  id: string;
  cwd: string;
  files: string[];
}

export interface ReuseScope {
  /** Directories a relative path is looked up in; the first one that has the file counts. */
  roots: readonly string[];
  others: readonly ReuseOwner[];
}

export interface ReuseCheck {
  /** Entries that do not match the code. */
  wrong: string[];
  /** Entries ADE cannot check. They are noted, never blocking. */
  notes: string[];
}

type Verdict = { kind: "wrong" | "note"; text: string } | null;
type Found = { kind: "file"; absolute: string; directory: boolean } | { kind: "missing" } | { kind: "error"; message: string };

/** Languages whose names are found by reading the text. */
const CHECKED = new Set([".ts", ".tsx", ".js", ".jsx", ".vue", ".java", ".kt", ".py", ".go", ".rs", ".cs", ".css", ".scss", ".json"]);
/** Re-exports and generated code: a name may exist without appearing in the text. */
const INDIRECT = /export\s*\*\s*from|import\s*\*|lombok/i;
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const WORD_CHAR = /[\p{L}\p{N}_$]/u;

const wrong = (entry: string, why: string): Verdict => ({ kind: "wrong", text: `${entry}: ${why}` });
const note = (entry: string, why: string): Verdict => ({ kind: "note", text: `${entry}: ${why}` });

async function locate(file: string, roots: readonly string[]): Promise<Found> {
  for (const root of roots) {
    const absolute = path.resolve(root, file);
    try {
      const stat = await fs.stat(absolute);
      return { kind: "file", absolute, directory: stat.isDirectory() };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { kind: "error", message: String(error) };
    }
  }
  return { kind: "missing" };
}

/** A whole identifier in `text`: `$fetch` is not inside `$fetchAll`. */
function hasName(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const before = text[at - 1];
    const after = text[at + name.length];
    if (!(before && WORD_CHAR.test(before)) && !(after && WORD_CHAR.test(after))) return true;
  }
  return false;
}

/** The other flow that owns `file`, found under any root. */
function owningFlow(file: string, scope: ReuseScope): ReuseOwner | undefined {
  return scope.others.find((other) =>
    scope.roots.some((root) => ownsFile({ targetCwd: other.cwd, files: other.files }, other.cwd, path.resolve(root, file))),
  );
}

function absentFile(entry: string, file: string, scope: ReuseScope): Verdict {
  const owner = owningFlow(file, scope);
  if (owner) return note(entry, `${file} thuộc luồng ${owner.id}, chưa kiểm được ở đây`);
  const unclear = /[\s*]/.test(file) || (!file.includes("/") && !CHECKED.has(path.extname(file).toLowerCase()));
  if (unclear) return note(entry, `không kiểm được đường dẫn ${file}`);
  return wrong(entry, `không có file ${file}`);
}

async function checkEntry(entry: string, scope: ReuseScope): Promise<Verdict> {
  if (entry === "") return null;
  const hash = entry.indexOf("#");
  const file = (hash === -1 ? entry : entry.slice(0, hash)).trim();
  // `fn()` and the note `fn (helper)` name `fn`.
  const named = hash === -1 ? null : entry.slice(hash + 1).replace(/\(.*\)\s*$/, "").trim();
  const names = named === null ? [] : named.split(",").map((name) => name.trim()).filter(Boolean);
  if (file === "") return note(entry, "không có đường dẫn file");
  if (named !== null && names.length === 0) return note(entry, "không có tên sau #");

  const found = await locate(file, scope.roots);
  if (found.kind === "error") return note(entry, `không đọc được ${file}: ${found.message}`);
  if (found.kind === "missing") return absentFile(entry, file, scope);
  if (found.directory) return named === null ? null : note(entry, `${file} là thư mục, không kiểm được tên`);
  if (named === null) return null;

  let text: string;
  try {
    text = await fs.readFile(found.absolute, "utf8");
  } catch (error) {
    return note(entry, `không đọc được ${file}: ${String(error)}`);
  }
  // A name equal to the file's own name is the file itself.
  const base = path.basename(file, path.extname(file));
  const unclear: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    if (name === base) continue;
    const parts = name.split(/::|\./).map((part) => part.trim());
    if (!parts.every((part) => IDENTIFIER.test(part))) unclear.push(name);
    else if (!parts.every((part) => hasName(text, part))) missing.push(name);
  }
  if (unclear.length > 0) return note(entry, `tên ${unclear.join(", ")} không kiểm được`);
  if (missing.length === 0) return null;
  const owner = owningFlow(file, scope);
  if (owner) return note(entry, `${file} thuộc luồng ${owner.id}, chưa kiểm được ở đây`);
  if (INDIRECT.test(text)) return note(entry, `${file} có export * hoặc import * hay lombok, không kiểm được tên`);
  if (!CHECKED.has(path.extname(file).toLowerCase())) return note(entry, `đuôi của ${file} chưa kiểm được tên`);
  return wrong(entry, `không thấy ${missing.join(", ")} trong ${file}`);
}

/** Every `path#name` of a contract's `reuse`, checked without any agent. */
export async function checkReuse(reuse: readonly string[], scope: ReuseScope): Promise<ReuseCheck> {
  const result: ReuseCheck = { wrong: [], notes: [] };
  for (const entry of reuse) {
    const verdict = await checkEntry(entry.trim(), scope);
    if (verdict?.kind === "wrong") result.wrong.push(verdict.text);
    else if (verdict) result.notes.push(verdict.text);
  }
  return result;
}
