import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EARLY_UNIT_FLOWS,
  FlowBoardSchema,
  FlowBugSchema,
  FlowContractSchema,
  FlowStateSchema,
  MAX_RETURNS,
  MAX_SAME_FAILURES,
  MAX_SAME_WEAK,
  MAX_TEST_FIXES,
  MIN_MODEL_FLOWS,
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

/** The `- ` item that starts with `label`, flattened. */
const bulletWith = (doc: string, label: string): string => {
  const item = doc.split("\n- ").find((entry) => entry.startsWith(label));
  expect(item, label).toBeDefined();
  return flat(item ?? "");
};

/** The paragraph that contains `marker`, flattened. */
const paragraphWith = (text: string, marker: string): string => {
  const found = text.split("\n\n").find((part) => part.includes(marker));
  expect(found, marker).toBeDefined();
  return flat(found ?? "");
};

describe("docs/job-flows.md", () => {
  it("shows the Critic's test review before a flow passes, for every difficulty, with the limit of fixes", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const steps = flat(section(doc, "Các bước"));
    expect(flat(doc.split("```")[1])).toContain("critic soi test");
    expect(steps).toContain("critic soi test");
    expect(steps).toContain("mọi độ khó");
    expect(steps).toContain(`tối đa ${MAX_TEST_FIXES} lần`);
    expect(flat(doc)).toContain(`trả về thứ ${MAX_SAME_WEAK} (\`max_same_weak\`)`);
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
    for (const name of ["sendBacks", "weakCaught", "falseClaims", "testFixes", "finalRounds", "earlyTests"]) {
      expect(data).toContain(name);
      expect(schemaKeys).toContain(name);
    }
  });
});

describe("docs/job-flows.md: a bug test must be red on the old code (REQ-1)", () => {
  it("no longer leaves the old-code check to the Critic alone, and names the old code of each bug", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(flat(doc)).not.toContain("không tự chạy lại test trên code cũ");
    const check = flat(section(doc, "Test của bug phải đỏ trên code cũ"));
    expect(check).toContain("`covers`");
    expect(check).toContain("`bug-…`");
    expect(check).toContain("`oldcode`");
    expect(check).toContain("commit lúc bị trả về");
    expect(check).toContain("commit trước khi luồng sửa");
  });

  it("gives the three verdicts, and an unknown verdict never blocks", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const check = flat(section(doc, "Test của bug phải đỏ trên code cũ"));
    expect(check).toContain("**đỏ:**");
    expect(check).toContain("**xanh:**");
    expect(check).toContain("**không kết luận được:**");
    expect(check).toContain("không chặn luồng");
    expect(check).toContain("lỗi biên dịch không được coi là bằng chứng đỏ");
    expect(check).toContain("`redlog`");
    expect(check).toContain("`oldrun`");
  });

  it("says a green test is a weak test, fixed once like any other, and never a new bug", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const green = bulletWith(doc, "**Xanh:**");
    expect(green).toContain("xử lý như test yếu");
    expect(green).toContain("không tính là bug mới");
    expect(green).not.toContain("đạt");
  });

  it("says a red test is valid, and an unknown result gives its reason and never blocks", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(bulletWith(doc, "**Đỏ:**")).toContain("hợp lệ");
    const unknown = bulletWith(doc, "**Không kết luận được:**");
    for (const text of [
      "ghi rõ lý do",
      "không chặn luồng",
      "code cũ không biên dịch với test mới",
      "thiếu hàm mới",
      "lệnh treo",
      "không tạo được worktree tạm",
      "dự án không dùng git",
      "code và lệnh khác repo",
      "lỗi biên dịch không được coi là bằng chứng đỏ",
      "phần soi test của critic vẫn quyết định",
    ]) {
      expect(unknown, text).toContain(text);
    }
  });

  it("checks only tests that cover a bug, in a temporary worktree that leaves the job's worktree alone", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const scope = paragraphWith(section(doc, "Test của bug phải đỏ trên code cũ"), "`covers`");
    expect(scope).toContain("`bug-…`");
    expect(scope).toContain("worktree tạm");
    expect(scope).toContain("worktree của job không bị đụng tới");
    expect(scope).toContain("test chỉ phủ quy tắc của tính năng mới không qua bước này");
  });

  it("uses a saved red log instead of running the test again", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const log = paragraphWith(section(doc, "Test của bug phải đỏ trên code cũ"), "`redLog`");
    expect(log).toContain("đã có log đỏ của đúng test đó");
    expect(log).toContain("dùng log đó, không chạy lại");
  });

  it("names the old-code check in the restart section and in the table of problems", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(flat(section(doc, "Khởi động lại"))).toContain("lượt kiểm code cũ dở dang được chạy lại");
    const table = section(doc, "Khi có vấn đề");
    expect(table).toContain("| Test bug xanh trên code cũ |");
    expect(table).toContain("| Không kết luận được đỏ hay xanh |");
  });
});

describe("docs/job-flows.md: reuse and blocking remarks (REQ-2, REQ-3)", () => {
  it("checks reuse without an LLM, returns it once, and blocks only when it stays wrong", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const check = flat(section(doc, "Kiểm reuse và phản biện chặn"));
    expect(check).toContain("không dùng llm");
    expect(check).toContain("`path#name`");
    expect(check).toContain("trả proposer một lần");
    expect(check).toContain("critic chặn và contract không được khoá");
    expect(check).toContain("được tính là có");
    expect(check).toContain("chỉ ghi lưu ý, không chặn");
  });

  it("needs a concrete case or a place for every blocking remark, asks once, then softens it, and tests every case", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const check = flat(section(doc, "Kiểm reuse và phản biện chặn"));
    for (const text of ["đầu vào", "kết quả sai", "kết quả đúng", "chỉ đúng chỗ", "hỏi critic lại một lần", "góp ý không chặn"]) {
      expect(check, text).toContain(text);
    }
    expect(check).toContain("`case-n`");
    expect(check).toContain("`declinedcases`");
    expect(check).toContain("cách cắt luồng không áp dụng");
  });
});

describe("docs/job-flows.md: shared model note and model figures (REQ-4, REQ-5)", () => {
  it("shows a shared provider or model in one line, never blocks, and records the model that answered each role", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const figures = flat(section(doc, "Báo trùng model và số liệu"));
    expect(figures).toContain("nhà cung cấp hoặc cùng model");
    expect(figures).toContain("không đổi model chọn tay");
    expect(figures).toContain("hết quota");
  });

  it("records the code and test diff sizes apart and keeps the figures out of the score and the prompts", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const figures = flat(section(doc, "Báo trùng model và số liệu"));
    expect(figures).toContain("số dòng thay đổi của code và của test (tách riêng)");
    expect(figures).toContain("không vào điểm");
    expect(figures).toContain("không dùng để tự chọn model");
    expect(figures).toContain("`scoremodelforrole`");
    expect(figures).toContain("không đưa vào prompt");
  });

  it("marks a group with fewer flows than MIN_MODEL_FLOWS as not enough data", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const figures = flat(section(doc, "Báo trùng model và số liệu"));
    expect(figures).toContain("`min_model_flows`");
    expect(figures).toContain("chưa đủ dữ liệu");
    expect(MIN_MODEL_FLOWS).toBeGreaterThan(0);
  });

  it("names each new field of the flow, bug and contract schemas in the data section", async () => {
    const doc = await readDoc("docs/job-flows.md");
    const data = section(doc, "Dữ liệu và mã nguồn");
    const fields: [string, string[]][] = [
      ["bug", ["oldCode", "oldRun", "redLog"]],
      ["contract", ["declinedCases"]],
      ["flow", ["cases", "softened", "models", "measure"]],
    ];
    const keys: Record<string, string[]> = {
      bug: Object.keys(FlowBugSchema.shape),
      contract: Object.keys(FlowContractSchema.shape),
      flow: Object.keys(FlowStateSchema.shape),
    };
    for (const [owner, names] of fields) {
      for (const name of names) {
        expect(data, name).toContain(name);
        expect(keys[owner], `${owner}.${name}`).toContain(name);
      }
    }
  });
});

describe("CHANGELOG.md Unreleased: five English entries (R6)", () => {
  it("adds one entry per REQ under Added, in English, and keeps settings v14", async () => {
    const changelog = await readDoc("CHANGELOG.md");
    const start = changelog.indexOf("## [Unreleased]");
    const unreleased = changelog.slice(start, changelog.indexOf("\n## [", start + 1));
    expect(unreleased).toContain("Settings schema: v14.");
    const added = unreleased.slice(unreleased.indexOf("### Added"), unreleased.indexOf("\n### ", unreleased.indexOf("### Added") + 1));
    const markers = [
      "Bug tests must fail on the old code",
      "`reuse` names are checked by ADE",
      "A blocking remark needs a concrete case",
      "A shared provider or model is shown once",
      "Model statistics and diff size are for viewing only",
    ];
    const vietnamese = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
    for (const marker of markers) {
      const entry = added.split("\n- ").find((item) => item.includes(marker));
      expect(entry, marker).toBeDefined();
      expect(entry, marker).not.toMatch(vietnamese);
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

describe("docs/job-flows.md: an automatic role avoids the other role's real provider (REQ-1)", () => {
  it("lets an automatic role avoid the provider the other role really runs, in both directions, and keeps hand-picked models", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    for (const text of [
      "tự động tránh nhà cung cấp của vai kia",
      "nhà cung cấp thật của model vai kia",
      "tránh nhà cung cấp của proposer như trước",
      "chọn tay được giữ nguyên",
      "giữ đúng hai lựa chọn",
      "kể cả khi trùng nhà cung cấp hoặc model",
      "không đổi model chọn tay",
    ]) {
      expect(figures, text).toContain(text);
    }
  });

  it("keeps a single usable provider running without blocking, and reports a fallback once", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    for (const text of ["chỉ còn một nhà cung cấp", "vẫn nhận model tốt nhất của nhà đó", "không chặn job", "báo một lần", "hết quota"]) {
      expect(figures, text).toContain(text);
    }
  });

  it("derives Tự động on the settings screen by the same rule as the run, and leaves Executor and Reviewer alone", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    expect(figures).toContain("màn cài đặt tính cùng quy tắc");
    expect(figures).toContain("cùng quy tắc với lúc chạy");
    expect(figures).toContain("không đổi cách chọn");
    expect(figures).toContain("`payoff`");
  });

  it("no longer says the settings only report a shared pair", async () => {
    expect(flat(await readDoc("docs/job-flows.md"))).not.toContain("chỉ báo, không chặn, không tự đổi model");
  });
});

describe("docs/job-flows.md: one button moves the Critic in the form (REQ-2)", () => {
  it("offers one button that only changes the form, must be saved, and is hidden with no other provider", async () => {
    const button = bulletWith(await readDoc("docs/job-flows.md"), "**Nút đổi Phản biện:**");
    for (const text of [
      "`đổi phản biện sang <id>`",
      "chỉ đổi lựa chọn trong form",
      "bạn vẫn phải bấm lưu",
      "không có nhà cung cấp khác thì không hiện nút",
      "điện thoại",
      "không có hộp thoại hay cài đặt mới",
    ]) {
      expect(button, text).toContain(text);
    }
  });

  it("shows no note and no button once the two roles already differ", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    expect(figures).toContain("hai vai đã khác nhau thì không có dòng báo");
  });
});

describe("docs/job-flows.md: same and different providers are compared (REQ-3)", () => {
  it("compares the two groups by difficulty with the four figures", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    for (const text of [
      "cùng hay khác nhà cung cấp",
      "\"cùng nhà cung cấp\"",
      "\"khác nhà cung cấp\"",
      "tách theo độ khó",
      "số luồng đã đo",
      "số lần trả về trung bình mỗi luồng",
      "số test yếu trung bình mỗi luồng",
      "điểm trung bình",
    ]) {
      expect(figures, text).toContain(text);
    }
  });

  it("leaves out a flow with a missing model and puts a flow with any shared pair in the same group", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    for (const text of [
      "thiếu model của một trong hai vai không vào nhóm nào",
      "bất kỳ cặp proposer/critic đã trả lời nào trùng nhà cung cấp",
      "chỉ khi mọi cặp đều khác",
      "ade không lưu ai ghép với ai",
      "mọi model đã ghi của vai đó đều được xét",
    ]) {
      expect(figures, text).toContain(text);
    }
  });

  it("is for viewing only and marks a group below MIN_MODEL_FLOWS as not enough data", async () => {
    const figures = flat(section(await readDoc("docs/job-flows.md"), "Báo trùng model và số liệu"));
    for (const text of ["cũng chỉ để xem", "không vào điểm", "không dùng để tự chọn model", "không đưa vào prompt", "`min_model_flows`", "chưa đủ dữ liệu"]) {
      expect(figures, text).toContain(text);
    }
    expect(MIN_MODEL_FLOWS).toBeGreaterThan(0);
  });
});

describe("docs/game-theory.md: (d) and (e) follow the provider rules (REQ-4)", () => {
  it("keeps the title, the opening sentence, (a) to (c), H1 to H6 and the PAYOFF claim", async () => {
    const doc = await readDoc("docs/game-theory.md");
    expect(doc).toContain("# Đánh giá cơ chế điểm và phạt bẻ luật bằng lý thuyết trò chơi");
    expect(doc).toContain("Tài liệu này đánh giá một câu hỏi: cơ chế điểm hiện tại có khuyến khích đúng hành vi không?");
    for (const item of ["**(a) ADE chạy test của bug trên code cũ.**", "**(b) ADE tự kiểm `reuse`.**", "**(c) Phản biện chặn phải có ca cụ thể.**"]) {
      expect(doc, item).toContain(item);
    }
    for (const hypothesis of ["H1", "H2", "H3", "H4", "H5", "H6"]) {
      expect(doc, hypothesis).toMatch(new RegExp(`^### ${hypothesis}:`, "m"));
    }
    expect(flat(doc)).toContain(flat("cả năm không đổi `PAYOFF`"));
  });

  it("states (d) as the provider rule: automatic roles avoid the real provider, hand-picked ones stay, and the button only changes the form", async () => {
    const item = bulletWith(await readDoc("docs/game-theory.md"), "**(d) Hai bên khác nhà cung cấp.**");
    for (const text of ["nhà cung cấp thật", "giữ nguyên", "đổi phản biện sang model khác nhà cung cấp", "chỉ đổi trong form", "không chặn việc chạy"]) {
      expect(item, text).toContain(text);
    }
  });

  it("states (e) as viewing only and adds the same-versus-different comparison", async () => {
    const item = bulletWith(await readDoc("docs/game-theory.md"), "**(e) Số liệu model và số dòng chỉ để xem.**");
    for (const text of ["chỉ để xem", "cùng và khác nhà cung cấp", "không vào điểm", "chưa đủ dữ liệu"]) {
      expect(item, text).toContain(text);
    }
  });
});

describe("CHANGELOG.md Unreleased: three English entries for the provider rules (REQ-5)", () => {
  it("adds one entry per REQ under Added, in English, and keeps the older entries", async () => {
    const changelog = await readDoc("CHANGELOG.md");
    const start = changelog.indexOf("## [Unreleased]");
    const unreleased = changelog.slice(start, changelog.indexOf("\n## [", start + 1));
    const added = unreleased.slice(unreleased.indexOf("### Added"), unreleased.indexOf("\n### ", unreleased.indexOf("### Added") + 1));
    expect(added).toContain("A shared provider or model is shown once");
    const markers = [
      "Automatic roles avoid the other role's provider",
      "One click moves the Critic to another provider",
      "Model statistics compare same and different providers",
    ];
    const vietnamese = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
    for (const marker of markers) {
      const entry = added.split("\n- ").find((item) => item.includes(marker));
      expect(entry, marker).toBeDefined();
      expect(entry, marker).not.toMatch(vietnamese);
    }
  });
});

describe("L8: deslop per flow, test commands, test file names and submodules", () => {
  it("runs deslop on each flow before its contract tests, counts only its new findings and sends them to its coder at once", async () => {
    const steps = flat(section(await readDoc("docs/job-flows.md"), "Các bước"));
    for (const text of [
      "khi cổng deslop bật, ade kiểm deslop các file của luồng trước khi chạy test contract",
      "chỉ lỗi mới của chính luồng được tính",
      "có lỗi thì coder của luồng sửa ngay, không qua critic, tối đa 2 lần (`max_deslop_fixes`)",
      "lỗi deslop không tính là bug",
    ]) {
      expect(steps, text).toContain(text);
    }
  });

  it("tells where the per-flow deslop check stops, what it counts, and what happens when deslop cannot run", async () => {
    const gate = flat(section(await readDoc("docs/quality-gates.md"), "The deslop gate"));
    for (const text of [
      "checks each flow's files with deslop before the flow's contract tests run",
      "only findings that are new since the baseline, in files the flow changed",
      "goes back to the flow's coder at once, without the critic, up to twice (`max_deslop_fixes`)",
      "not counted as a bug",
      "with the gate off, nothing is checked early",
      "logs a warning and the flow goes on",
      "the final run reports `error` as before",
    ]) {
      expect(gate, text).toContain(text);
    }
  });

  it("keeps the whole-job deslop run at the end, in the steps and in the quality gates", async () => {
    expect(flat(section(await readDoc("docs/job-flows.md"), "Các bước"))).toContain("deslop chạy lại trên cả job");
    expect(flat(section(await readDoc("docs/quality-gates.md"), "When the gates run"))).toContain("this run checks the whole job");
  });

  it("tells in OVERVIEW.md that a flow is checked by deslop before its contract tests and the whole job at the end", async () => {
    const overview = flat(await readDoc("OVERVIEW.md"));
    for (const text of ["before a flow's contract tests run", "only new findings of this flow count", "`max_deslop_fixes`", "the whole job again at the end"]) {
      expect(overview, text).toContain(text);
    }
  });

  it("gives Proposer, Critic and coder the exact build and test commands of their group, with the final unit command and the every-file note", async () => {
    const steps = flat(section(await readDoc("docs/job-flows.md"), "Các bước"));
    for (const text of [
      "proposer, critic và coder thấy lệnh build và test của nhóm chứa luồng: cwd, argv chạy không qua shell, `testjoin` và cách thay `{tests}`",
      "nếu không có `testjoin` và đối số là đúng `{tests}` thì mỗi file test thành một đối số",
      "còn lại các file được nối bằng `testjoin`, mặc định là dấu cách",
      "thêm lệnh test cuối kind unit",
      "lệnh chạy không có bộ chọn thì ghi chú `runs every test file`",
    ]) {
      expect(steps, text).toContain(text);
    }
  });

  it("names both test file forms, _test.<ext> and _tests.<ext>, as test files", async () => {
    const steps = flat(section(await readDoc("docs/job-flows.md"), "Các bước"));
    expect(steps).toContain("file tên `_test.<ext>` hoặc `_tests.<ext>` đều là file test");
  });

  it("runs early unit tests and old-code checks in the repository of the flow's code, submodules included", async () => {
    const doc = await readDoc("docs/job-flows.md");
    expect(flat(section(doc, "Unit test sớm là ngoại lệ"))).toContain("mỗi lệnh chạy trong repo chứa code của luồng, kể cả submodule");
    expect(flat(section(doc, "Unit test sớm là ngoại lệ"))).toContain("mỗi repo có cây tạm riêng");
    expect(flat(section(doc, "Test của bug phải đỏ trên code cũ"))).toContain("lệnh chạy trong repo chứa code của luồng, kể cả submodule");
    expect(tableRow(doc, "Không tạo được worktree tạm")).toContain("submodule không thuộc trường hợp này");
    expect(bulletWith(doc, "**Không kết luận được:**")).toContain("code và lệnh khác repo");
  });

  it("no longer says that a submodule skips the early run, the old-code check or the unknown reason", async () => {
    const job = flat(await readDoc("docs/job-flows.md"));
    expect(job).not.toContain("ví dụ submodule");
    expect(job).not.toContain("có submodule");
    expect(flat(await readDoc("docs/final-tests.md"))).not.toContain("repo có submodule");
  });

  it("counts the old-code tree as including submodules, each in its own tree", async () => {
    const finalTests = flat(await readDoc("docs/final-tests.md"));
    expect(finalTests).toContain("cây code cũ gồm cả submodule, mỗi submodule có cây riêng ở commit của nó");
    expect(finalTests).toContain("lệnh trong submodule dùng cây của submodule đó");
  });

  it("adds the four entries of this change under Added and Fixed in English", async () => {
    const changelog = await readDoc("CHANGELOG.md");
    const start = changelog.indexOf("## [Unreleased]");
    const unreleased = changelog.slice(start, changelog.indexOf("\n## [", start + 1));
    const added = unreleased.slice(unreleased.indexOf("### Added"), unreleased.indexOf("\n### Fixed"));
    const fixed = unreleased.slice(unreleased.indexOf("### Fixed"));
    expect(bulletWith(added, "**Deslop runs before a flow passes.**")).toContain("deslop runs before a flow passes");
    expect(bulletWith(added, "**Agents see the exact test commands.**")).toContain("agents see the exact test commands");
    expect(bulletWith(fixed, "**Test files named `*_tests.<ext>` are recognised.**")).toContain("test files named `*_tests.<ext>` are recognised");
    expect(bulletWith(fixed, "**Early unit tests and old-code checks work in submodules.**")).toContain(
      "early unit tests and old-code checks work in submodules",
    );
    expect(added).not.toContain("**Test files named");
  });
});
