import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDocSafe, scanDocumentation } from "../server/docs-reader";

/** Answers like OfficeCLI: text for a document, an error for anything it does not support. */
const FAKE_OFFICECLI = `#!/bin/sh
case "$2" in
  *.doc) echo "Error: Unsupported file type: .doc." >&2; exit 1 ;;
  *caveat*) echo "text with caveats"; exit 2 ;;
  *) echo "$1 $3 of $(basename "$2") resident=$OFFICECLI_NO_AUTO_RESIDENT" ;;
esac
`;

describe("Office files", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "ade-office-test-"));
    const command = path.join(dir, "officecli");
    await writeFile(command, FAKE_OFFICECLI);
    await chmod(command, 0o755);
    vi.stubEnv("ADE_OFFICECLI_COMMAND", command);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  const write = async (name: string): Promise<string> => {
    const file = path.join(dir, name);
    await writeFile(file, "PK raw bytes");
    return file;
  };
  const scan = async (knowledgePath: string) => (await scanDocumentation({ targets: [], knowledgePaths: [knowledgePath] })).docs;

  it("gives ade_read_doc the text from OfficeCLI, never the raw bytes", async () => {
    const { content } = await readDocSafe(await write("Spec.DOCX"), [dir]);
    expect(content.trim()).toBe("view text of Spec.DOCX resident=1");
  });

  it("keeps the text when OfficeCLI ran with caveats", async () => {
    expect((await readDocSafe(await write("caveat.xlsx"), [dir])).content).toContain("text with caveats");
  });

  it("reports OfficeCLI's refusal of an old format", async () => {
    await expect(readDocSafe(await write("old.doc"), [dir])).rejects.toThrow(/Unsupported file type: \.doc/);
  });

  it("reads the Office files of a knowledge folder and skips lock files", async () => {
    await write("plan.xlsx");
    await write("~$plan.xlsx");
    await write("notes.md");
    const docs = await scan(dir);
    expect(docs.map(({ label }) => path.basename(label)).sort()).toEqual(["notes.md", "plan.xlsx"]);
    expect(docs.find(({ label }) => label.endsWith("plan.xlsx"))?.excerpt).toContain("view text of plan.xlsx");
  });

  it("lists the document with an error when OfficeCLI is missing", async () => {
    vi.stubEnv("ADE_OFFICECLI_COMMAND", path.join(dir, "missing"));
    const [doc] = await scan(await write("deck.pptx"));
    expect(doc?.excerpt).toBe("");
    expect(doc?.error).toContain("not found");
  });
});
