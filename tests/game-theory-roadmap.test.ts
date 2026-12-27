import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..");
const DOC = readFileSync(path.join(ROOT, "docs", "game-theory-roadmap.md"), "utf8");
const LABELS = ["**Lợi ích:**", "**Rủi ro:**", "**Cách đo:**", "**Code:**"];
const REFERENCE = /`((?:[\w.-]+\/)*[\w.-]+\.ts)(?:#(\w+))?`/g;

const SECTIONS = DOC.split(/^## /m)
  .slice(1)
  .map((part) => {
    const [heading, ...rest] = part.split("\n");
    return { heading: heading.trim(), body: rest.join("\n") };
  });

function fieldLine(body: string, label: string): string | undefined {
  return body.split("\n").find((line) => line.startsWith(label));
}

describe("docs/game-theory-roadmap.md structure", () => {
  it("has exactly sections 1 to 3 in order, each with the four labelled fields filled", () => {
    expect(SECTIONS.map(({ heading }) => heading.match(/^(\d)\. /)?.[1])).toEqual(["1", "2", "3"]);
    for (const { body } of SECTIONS) {
      for (const label of LABELS) {
        const line = fieldLine(body, label);
        expect(line, label).toBeDefined();
        expect(line!.slice(label.length).trim().length, label).toBeGreaterThan(0);
      }
    }
  });

  it("names code only as backticked path or path#symbol, and each path and symbol exists", () => {
    const refs = [...DOC.matchAll(REFERENCE)];
    expect(refs.length).toBeGreaterThan(0);
    for (const [, file, symbol] of refs) {
      const full = path.join(ROOT, file);
      expect(existsSync(full), file).toBe(true);
      if (symbol) expect(readFileSync(full, "utf8"), `${file}#${symbol}`).toContain(symbol);
    }
    for (const { body } of SECTIONS) {
      expect([...(fieldLine(body, "**Code:**") ?? "").matchAll(REFERENCE)].length).toBeGreaterThan(0);
    }
  });
});

describe("section 1 order", () => {
  it("lists H2 to H6 in order, then the two new holes, one code per line", () => {
    const bullets = SECTIONS[0].body.split("\n").filter((line) => line.startsWith("- "));
    const codes = bullets.map((line) => line.match(/^- (H\d|Lỗ mới)/)?.[1]);
    expect(codes).toEqual(["H2", "H3", "H4", "H5", "H6", "Lỗ mới", "Lỗ mới"]);
    expect(bullets[5]).toContain("`server/flows/job.ts#recordChanges`");
    expect(bullets[5]).toContain("contract.files");
    expect(bullets[6]).toContain("assertion độn");
  });
});

describe("section 3 scoring basis", () => {
  it("says the score reads only names and the default flag, not run results", () => {
    expect(SECTIONS[2].body).toContain("chỉ dựa vào tên provider/model/label và cờ mặc định, không dùng kết quả chạy");
  });
});

describe("section 3 what already exists", () => {
  it("says the model figures exist to view, scoreModelForRole is unchanged, and no ball runs yet", () => {
    const line = (fieldLine(SECTIONS[2].body, "**Đã có:**") ?? "").toLowerCase();
    expect(line).toContain("số liệu theo model");
    expect(line).toContain("`scoremodelforrole` không đổi");
    expect(line).toContain("chưa chạy bóng");
  });
});

describe("required content per section", () => {
  it.each([
    [1, ["H2", "H3", "H4", "H5", "H6", "recordChanges", "contract.files", "assertion độn"]],
    [2, ["H1", "80", "PAYOFF"]],
    [3, ["scoreModelForRole", "chạy bóng", "difficulty"]],
  ])("section %i mentions its required strings", (section, strings) => {
    const body = SECTIONS[section - 1].body.toLowerCase();
    for (const text of strings) expect(body, text).toContain(text.toLowerCase());
  });
});
