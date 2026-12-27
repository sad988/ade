import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EARLY_UNIT_FLOWS,
  FlowBoardSchema,
  FlowStateSchema,
  MAX_RETURNS,
  MAX_SAME_FAILURES,
  MAX_TEST_FIXES,
} from "../shared/flows";

const readDoc = (file: string) => readFile(path.join(__dirname, "..", file), "utf8");

/** Whitespace collapsed and lower-cased, so a sentence wrapped over lines still matches. */
const flat = (text: string) => text.replace(/\s+/g, " ").toLowerCase();

/** The text of one `## ` section, from its heading to the next one. */
const section = (doc: string, heading: string): string => {
  const start = doc.indexOf(`## ${heading}`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const next = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, next === -1 ? undefined : next);
};

/** The table row whose first cell is exactly `label`. */
const tableRow = (doc: string, label: string): string => {
  const line = doc.split("\n").find((l) => l.startsWith(`| ${label} |`));
  expect(line, label).toBeDefined();
  return flat(line ?? "");
};

describe("docs/job-flows.md", () => {
  it("shows the Critic's test review before a flow passes, for every difficulty, with one fix at most", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const steps = flat(section(doc, "Các bước"));
    expect(flat(doc.split("```")[1])).toContain("critic soi test");
    expect(steps).toContain("critic soi test");
    expect(steps).toContain("mọi độ khó");
    expect(steps).toContain(`tối đa ${MAX_TEST_FIXES} lần`);
    expect(steps).toMatch(/khoá file.*critic soi đạt.*được commit/);
  });

  it("starts an early unit run after every EARLY_UNIT_FLOWS passed flows, in the diagram and the text", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(doc.split("```")[1]).toContain(`${EARLY_UNIT_FLOWS} luồng đạt`);
    expect(flat(doc)).toContain(flat(`Cứ thêm ${EARLY_UNIT_FLOWS} luồng đạt`));
  });

  it("requires one log line as evidence in the steps and in the evidence section", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(flat(section(doc, "Các bước"))).toContain("một dòng log");
    const evidence = flat(section(doc, "Quy lỗi có bằng chứng"));
    expect(evidence).toContain("đúng một dòng");
    expect(evidence).toContain("hỏi agent lại một lần");
  });

  it("keeps early unit tests as an approved exception, with IT and E2E only at the end", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const early = flat(section(doc, "Unit test sớm là ngoại lệ"));
    expect(early).toContain("ngoại lệ được người dùng duyệt");
    expect(early).toContain("it và e2e chỉ chạy ở test cuối");
    expect(early).toContain("test cuối vẫn chạy đủ");
  });

  it("lists five bug sources including early unit failures, and never counts a weak test as a bug", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const bugs = flat(section(doc, "Bug vừa sửa tự thành testcase"));
    expect(bugs).toContain("năm nguồn");
    expect(bugs).toContain("unit test sớm lỗi");
    expect(bugs).toContain("test yếu không tính là bug");
  });

  it("gives each new case its own row in the table of problems", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const table = section(doc, "Khi có vấn đề");
    for (const label of [
      "Test yếu",
      "Quy lỗi thiếu bằng chứng",
      "Nhiều luồng cùng bằng chứng",
      "Unit sớm lỗi",
      "Lỗi có từ trước job",
      "Không tạo được worktree tạm",
    ]) {
      expect(table).toContain(`| ${label} |`);
    }
    expect(tableRow(doc, "Test yếu")).toContain("sửa test");
    expect(tableRow(doc, "Test yếu")).toContain("tranh luận");
    expect(tableRow(doc, "Nhiều luồng cùng bằng chứng")).toContain("chỉ luồng gốc");
    expect(tableRow(doc, "Unit sớm lỗi")).toContain("nghi phạm");
    expect(tableRow(doc, "Lỗi có từ trước job")).toContain("không quy cho luồng nào");
    expect(tableRow(doc, "Không tạo được worktree tạm")).toContain("cảnh báo");
    expect(tableRow(doc, "Không tạo được worktree tạm")).toContain("bỏ qua");
    expect(tableRow(doc, "Không tạo được worktree tạm")).toContain("không trả luồng nào");
  });

  it("says what a restart does with a flow under review, an early run and leftover worktrees", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const restart = flat(section(doc, "Khởi động lại"));
    expect(restart).toContain("soi lại từ đầu");
    expect(restart).toContain("không code lại");
    expect(restart).toContain("lượt unit sớm dở dang được chạy lại");
    expect(restart).toContain("worktree tạm còn sót lại được dọn");
  });

  it("names every counter of the data section in the schema", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const data = section(doc, "Dữ liệu và mã nguồn");
    const schemaKeys = [...Object.keys(FlowStateSchema.shape), ...Object.keys(FlowBoardSchema.shape)];
    for (const name of ["sendBacks", "weakCaught", "testFixes", "finalRounds", "earlyTests"]) {
      expect(data).toContain(name);
      expect(schemaKeys).toContain(name);
    }
  });
});

describe("OVERVIEW.md and CHANGELOG.md", () => {
  it("OVERVIEW.md locks a flow until the test review passes and names the evidence, test review and early unit tests", async () => {
    const overview = flat(await readDoc("OVERVIEW.md"));
    expect(overview).toContain("until its contract tests and the critic's test review have passed");
    expect(overview).toContain("evidence");
    expect(overview).toContain("test review");
    expect(overview).toContain("early unit tests");
    expect(overview).toContain(`${MAX_SAME_FAILURES} identical failures in a row`);
    expect(overview).toContain(`${MAX_RETURNS} returns`);
    expect(overview).not.toContain("after 2 returns");
  });

  it("CHANGELOG.md records the test review, evidence and early unit tests anywhere in the file, with the approved exception", async () => {
    const changelog = flat(await readDoc("CHANGELOG.md"));
    expect(changelog).toContain("test review");
    expect(changelog).toContain("evidence");
    expect(changelog).toContain("early unit tests");
    expect(changelog).toContain("approved exception");
  });
});
