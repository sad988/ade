/** Office files are read with OfficeCLI only (https://github.com/iOfficeAI/OfficeCLI). */
import os from "node:os";
import path from "node:path";
import { type ProcessResult, runProcess } from "./process-runner";

/** Formats OfficeCLI reads. */
export const OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([".docx", ".xlsx", ".pptx", ".docm", ".xlsm", ".pptm"]);
/** OfficeCLI refuses these with a clear message; read as text they would be garbage. */
const LEGACY_OFFICE_EXTENSIONS: ReadonlySet<string> = new Set([".doc", ".xls", ".ppt"]);

const READ_TIMEOUT_MS = 60_000;
/** OfficeCLI: the command ran, with warnings. */
const EXIT_WITH_CAVEATS = 2;

/** Told to every ADE agent. */
export const OFFICE_HINT =
  " Mandatory: read Office files (.docx, .xlsx, .pptx, .docm, .xlsm, .pptm) only with OfficeCLI (`officecli view <file> text`, `officecli view <file> outline`, `officecli get <file> <path> --json`) or the ade_read_doc tool. Never read them with python-docx, openpyxl, pandas, python-pptx, pandoc, LibreOffice or by unzipping. If officecli fails, report its error instead of using another tool.";

export function isOfficeFile(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return OFFICE_EXTENSIONS.has(extension) || LEGACY_OFFICE_EXTENSIONS.has(extension);
}

/** The text of an Office file; throws with OfficeCLI's own message when it cannot be read. */
export async function readOfficeText(filePath: string, signal?: AbortSignal): Promise<string> {
  const command = process.env.ADE_OFFICECLI_COMMAND ?? "officecli";
  const view = (file: string): Promise<ProcessResult> =>
    runProcess(file, ["view", filePath, "text"], {
      cwd: path.dirname(filePath),
      // One read: no process stays behind, and no update starts.
      env: { ...process.env, OFFICECLI_NO_AUTO_RESIDENT: "1", OFFICECLI_SKIP_UPDATE: "1" },
      timeoutMs: READ_TIMEOUT_MS,
      signal,
    });

  let result = await view(command);
  // The daemon does not always have `~/.local/bin` in its PATH.
  if (result.outcome === "unavailable" && !command.includes(path.sep)) {
    result = await view(path.join(os.homedir(), ".local", "bin", command));
  }
  const cutOff = result.outcome === "limit" && result.exitCode === null;
  if (result.exitCode === 0 || result.exitCode === EXIT_WITH_CAVEATS || cutOff) return result.stdout;
  const reason = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
  throw new Error(`OfficeCLI could not read ${filePath}: ${reason.slice(0, 500)}`);
}
