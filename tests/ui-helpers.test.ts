import { describe, expect, it } from "vitest";
import { withAlpha } from "../client/lib/ui-tokens";
import { isHome, takesJobs } from "../client/lib/home";
import { filterRuns } from "../client/lib/run-board-helpers";

describe("withAlpha", () => {
  it("expands #rgb and #rrggbb into rgba()", () => {
    expect(withAlpha("#f00", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
    expect(withAlpha("#ff0000", 0.25)).toBe("rgba(255, 0, 0, 0.25)");
    expect(withAlpha("#0F0", 1)).toBe("rgba(0, 255, 0, 1)");
  });

  it("re-alphas rgb() and rgba() input", () => {
    expect(withAlpha("rgb(10, 20, 30)", 0.5)).toBe("rgba(10, 20, 30, 0.5)");
    expect(withAlpha("rgba(10, 20, 30, 0.9)", 0.3)).toBe("rgba(10, 20, 30, 0.3)");
  });

  it("clamps alpha into [0, 1]", () => {
    expect(withAlpha("#000000", 2)).toBe("rgba(0, 0, 0, 1)");
    expect(withAlpha("#000000", -1)).toBe("rgba(0, 0, 0, 0)");
  });

  it("returns unrecognized colors unchanged", () => {
    expect(withAlpha("red", 0.5)).toBe("red");
    expect(withAlpha("var(--x)", 0.5)).toBe("var(--x)");
    expect(withAlpha("", 0.5)).toBe("");
  });
});

describe("filterRuns", () => {
  it("finds the text in the id, the title and the goal, whatever its case", () => {
    const runs = [
      { id: "r1", title: "Fix login", goal: "sửa lỗi đăng nhập" },
      { id: "r2", title: "Docs polish", goal: "cập nhật tài liệu" },
      { id: "r3", title: "Login tests", goal: "thêm test" },
    ];
    const ids = (search: string) => filterRuns(runs, search).map((run) => run.id);
    expect(ids(" LOGIN ")).toEqual(["r1", "r3"]);
    expect(ids("tài liệu")).toEqual(["r2"]);
    expect(ids("R3")).toEqual(["r3"]);
    expect(ids("")).toHaveLength(3);
  });
});

describe("the project of ADE itself", () => {
  it("is known by its exact name, so a project called ade is one like any other", () => {
    expect(["ADE", "ade"].map((projectDisplayName) => isHome({ projectDisplayName }))).toEqual([true, false]);
    expect(["ADE", "ade"].map((displayName) => takesJobs({ displayName }))).toEqual([false, true]);
  });
});
