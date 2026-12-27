import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type FlowBug, type FlowContract, FlowContractSchema, type FlowState } from "../shared/flows";
import { newFlow } from "../server/flows/runner";
import { parseTestReview, testReviewPrompt } from "../server/flows/workspace/test-review";
import { block, testReviewReply } from "./support/fake-job";
import { world } from "./support/flow-world";

const NOW = "2026-01-01T00:00:00Z";

const contract = (extra: Record<string, unknown> = {}): FlowContract =>
  FlowContractSchema.parse({
    answer: "a",
    rules: [
      { id: "R1", text: "the first rule" },
      { id: "R2", text: "the second rule" },
    ],
    files: ["src/a.ts"],
    tests: [{ selector: "tests/a.test.ts", covers: ["R1", "R2"] }],
    ...extra,
  });

const bug = (id: string): FlowBug => ({ id, at: NOW, text: `${id} happens`, key: id, tests: [] });

const flowOf = (extra: Record<string, unknown> = {}, bugs: FlowBug[] = []): FlowState => ({
  ...newFlow("L1", NOW),
  contract: contract(extra),
  bugs,
});

const review = (checks: unknown, flow: FlowState = flowOf()) => parseTestReview(block("ade_test_review", { checks }), flow);

describe("the Critic's check of the tests", () => {
  describe("what it must consider", () => {
    it("asks for every rule of the contract and every bug of the flow", () => {
      const flow = flowOf({}, [bug("BUG-1")]);
      expect(review([{ id: "R1", red: true }], flow)).toMatchObject({ ok: false, problem: expect.stringContaining("R2 (missing)") });
      expect(review([{ id: "R1", red: true }, { id: "R2", red: true }], flow)).toMatchObject({
        ok: false,
        problem: expect.stringContaining("BUG-1 (missing)"),
      });
      expect(review([{ id: "R1", red: true }, { id: "R2", red: true }, { id: "BUG-1", red: true }], flow)).toEqual({
        ok: true,
        value: { weak: [] },
      });
    });

    it("leaves out a bug that untestedBugs excuses and no test covers", () => {
      const flow = flowOf({ untestedBugs: [{ id: "BUG-1", reason: "only a person can see it" }] }, [bug("BUG-1")]);
      expect(review([{ id: "R1", red: true }, { id: "R2", red: true }], flow)).toEqual({ ok: true, value: { weak: [] } });
    });

    it("keeps a bug that untestedBugs excuses when a test covers it", () => {
      const flow = flowOf(
        { tests: [{ selector: "tests/a.test.ts", covers: ["R1", "R2", "BUG-1"] }], untestedBugs: [{ id: "BUG-1", reason: "unused" }] },
        [bug("BUG-1")],
      );
      expect(review([{ id: "R1", red: true }, { id: "R2", red: true }], flow)).toMatchObject({
        ok: false,
        problem: expect.stringContaining("BUG-1 (missing)"),
      });
    });

    it("matches ids regardless of case", () => {
      expect(review([{ id: "r1", red: true }, { id: "R2", red: true }])).toEqual({ ok: true, value: { weak: [] } });
    });

    it("passes an empty list when there is nothing to check", () => {
      const flow = flowOf({ rules: [], tests: [{ selector: "tests/a.test.ts", covers: [] }] });
      expect(review([], flow)).toEqual({ ok: true, value: { weak: [] } });
    });

    it("does not pass a reply without a checks list", () => {
      expect(parseTestReview(block("ade_test_review", {}), flowOf())).toMatchObject({ ok: false });
    });
  });

  describe("replies that cannot be read", () => {
    const good = [
      { id: "R1", red: true },
      { id: "R2", red: true },
    ];
    it.each([
      ["no tag, only a plain JSON block", "```json\n" + JSON.stringify({ checks: good }) + "\n```", "ade_test_review"],
      ["a tag with a list instead of an object", "<ade_test_review>[]</ade_test_review>", "ade_test_review"],
      ["checks that is not a list", block("ade_test_review", { checks: "all good" }), "`checks`"],
      ["red that is not a boolean", block("ade_test_review", { checks: [good[0], { id: "R2", red: "yes" }] }), "R2 (invalid)"],
      ["red false without gap", block("ade_test_review", { checks: [good[0], { id: "R2", red: false, fix: "assert it" }] }), "R2 (invalid)"],
      ["red false without fix", block("ade_test_review", { checks: [good[0], { id: "R2", red: false, gap: "wrong" }] }), "R2 (invalid)"],
      ["an item left out", block("ade_test_review", { checks: [good[0]] }), "R2 (missing)"],
    ])("refuses %s", (_case, raw, named) => {
      const parsed = parseTestReview(raw, flowOf());
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.problem).toContain(named);
    });
  });

  describe("the weak items", () => {
    it("lists only the items with red false, with gap and fix trimmed", () => {
      expect(
        review([
          { id: "R1", red: false, gap: " the rule breaks silently ", fix: " assert the error " },
          { id: "R2", red: true, gap: "ignored", fix: "ignored" },
        ]),
      ).toEqual({ ok: true, value: { weak: [{ id: "R1", gap: "the rule breaks silently", fix: "assert the error" }] } });
    });

    it("lists an id once even when the Critic names it twice", () => {
      expect(
        review([
          { id: "R1", red: false, gap: "g", fix: "f" },
          { id: "R1", red: false, gap: "other", fix: "other" },
          { id: "R2", red: true },
        ]),
      ).toEqual({ ok: true, value: { weak: [{ id: "R1", gap: "g", fix: "f" }] } });
    });

    it("ignores entries for other ids, even malformed ones", () => {
      expect(
        review([
          { id: "R1", red: true },
          { id: "R2", red: true },
          { id: "STYLE-1", red: "maybe" },
          { id: "NAMING", red: false },
        ]),
      ).toEqual({ ok: true, value: { weak: [] } });
    });
  });

  describe("the prompt", () => {
    const input = (flow: FlowState) => ({ flow, cwd: "/work/app", contract: "", directions: "" });

    it("names the directory, the items and the test selectors", () => {
      const prompt = testReviewPrompt(input(flowOf({}, [bug("BUG-1")])));
      expect(prompt).toContain("/work/app");
      expect(prompt).toContain("- R2 (rule): the second rule");
      expect(prompt).toContain("- BUG-1 (bug): BUG-1 happens");
      expect(prompt).toContain("tests/a.test.ts");
    });

    it("asks to read the test files and the diff, and forbids edits, test runs and style comments", () => {
      const prompt = testReviewPrompt(input(flowOf()));
      expect(prompt).toContain("untracked");
      expect(prompt).toContain("git diff");
      expect(prompt).toMatch(/Change no file/);
      expect(prompt).toMatch(/run no test/);
      expect(prompt).toMatch(/do not comment on wording, names or style/);
    });
  });

  describe("the Critic in a job", () => {
    it("gets the contract under Contract and the directions of the person", async () => {
      const w = world([{ id: "L1" }]);
      w.run.directives = [{ id: "dir0", at: NOW, text: "keep the old API", flowId: "L1" }];
      let prompt = "";
      w.reply["test-review"] = (_turn, text) => {
        if (!prompt) prompt = text;
        return testReviewReply(text);
      };
      await w.start();
      expect(prompt).toMatch(/## Contract\n\{/);
      expect(prompt).toContain('"answer": "answer L1"');
      expect(prompt).toContain("## Directions of the person");
      expect(prompt).toContain("keep the old API");
    });
  });

  describe("the module's imports", () => {
    it("imports only the flow types and the text helper, so it closes no import cycle", () => {
      const source = readFileSync(new URL("../server/flows/workspace/test-review.ts", import.meta.url), "utf8");
      const imports = [...new Set([...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map(([, path]) => path))].sort();
      expect(imports).toEqual(["../../../shared/flows", "../text"]);
    });
  });

  describe("FP-1: pass exactly when every item is red", () => {
    // Per item: no answer, an answer with a broken form, red true, red false with gap and fix.
    const SLOTS = ["missing", "invalid", "redOk", "weakOk"] as const;
    type Slot = (typeof SLOTS)[number];
    const combinations = (size: number): Slot[][] =>
      size === 0 ? [[]] : combinations(size - 1).flatMap((head) => SLOTS.map((slot) => [...head, slot]));
    const answer = (slot: Slot, id: string): Record<string, unknown> | null =>
      ({
        missing: null,
        invalid: { id, red: "maybe" },
        redOk: { id, red: true },
        weakOk: { id, red: false, gap: "wrong code", fix: "a sharper assert" },
      })[slot];

    for (const size of [0, 1, 2, 3]) {
      it(`holds for every combination of ${size} item(s)`, () => {
        const ids = Array.from({ length: size }, (_, index) => `R${index + 1}`);
        const flow = flowOf({
          rules: ids.map((id) => ({ id, text: `rule ${id}` })),
          tests: [{ selector: "tests/a.test.ts", covers: ids }],
        });
        for (const slots of combinations(size)) {
          const checks = slots.map((slot, index) => answer(slot, ids[index]!)).filter((entry) => entry !== null);
          const parsed = review(checks, flow);
          const passed = parsed.ok && parsed.value.weak.length === 0;
          const allRed = slots.every((slot) => slot === "redOk");
          expect(passed, slots.join(",")).toBe(allRed);
        }
      });
    }
  });
});
