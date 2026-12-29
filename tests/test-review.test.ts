import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type FlowBug, type FlowContract, FlowContractSchema, type FlowState } from "../shared/flows";
import { newFlow } from "../server/flows/runner";
import { readFlowFiles } from "../server/flows/workspace/old-tree";
import { parseTestReview, testReviewPrompt, wrongAbsences } from "../server/flows/workspace/test-review";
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
    it("drops an objection without content on the last reply, and only there", () => {
      const checks = [{ id: "R1", red: false, gap: "", fix: "" }, { id: "R2", red: false, gap: "stays green", fix: "assert it" }];
      const raw = block("ade_test_review", { checks });
      expect(parseTestReview(raw, flowOf())).toMatchObject({ ok: false, problem: expect.stringContaining("R1 (invalid)") });
      expect(parseTestReview(raw, flowOf(), true)).toEqual({ ok: true, value: { weak: [{ id: "R2", gap: "stays green", fix: "assert it" }] } });
      expect(parseTestReview(block("ade_test_review", { checks: [{ id: "R1", red: false, gap: "half" }, checks[1]] }), flowOf(), true).ok).toBe(false);
    });

    it.each(["No fix needed - the test is there at line 636", "The contract is wrong. No change is required.", "Không cần sửa, test đã có"])("takes %s for no objection once it was asked again", (fix) => {
      const raw = block("ade_test_review", { checks: [{ id: "R1", red: false, gap: "line 12 tests it", fix }, { id: "R2", red: true }] });
      expect(parseTestReview(raw, flowOf())).toMatchObject({ ok: false, problem: expect.stringContaining("nothing has to change") });
      expect(parseTestReview(raw, flowOf(), true)).toEqual({ ok: true, value: { weak: [] } });
    });

    it("asks only about the correction when the final tests returned the tests alone", () => {
      const ask = (testFaults: number) =>
        testReviewPrompt({ flow: { ...flowOf(), testFaults }, cwd: "/w", contract: "", directions: "", seen: { tests: [], present: [], missing: [] } });
      expect(ask(1)).toContain("Judge the correction");
      expect(ask(0)).not.toContain("Judge the correction");
    });

    it("shows the objections of the last review to items that are still there, but not for a correction after the final tests", () => {
      const weakSeen = [
        { id: "R1", advice: "wrong role stays green\nFix: assert 403" },
        { id: "R9", advice: "a rule that is gone" },
      ];
      const ask = (more: Partial<FlowState>) =>
        testReviewPrompt({ flow: { ...flowOf(), ...more }, cwd: "/w", contract: "", directions: "", seen: { tests: [], present: [], missing: [] } });
      expect(ask({ weakSeen })).toContain("## Objections of the last review\n- R1: wrong role stays green\n  Fix: assert 403");
      expect(ask({ weakSeen })).not.toContain("a rule that is gone");
      for (const more of [{ weakSeen: [] }, { weakSeen: [weakSeen[1]!] }, { weakSeen, testFaults: 1 }]) {
        expect(ask(more)).not.toContain("Objections of the last review");
      }
    });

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
    const nothing = { present: [], missing: [], tests: [] };
    const input = (flow: FlowState, seen: Parameters<typeof testReviewPrompt>[0]["seen"] = nothing) => ({ flow, cwd: "/work/app", contract: "", directions: "", seen });

    it("shows the test files ADE read, and names those too long, the other files and the missing ones", () => {
      const prompt = testReviewPrompt(
        input(flowOf(), {
          present: ["src/a.ts", "tests/a.test.ts", "tests/big.test.ts"],
          missing: ["tests/gone.test.ts"],
          tests: [
            { path: "tests/big.test.ts", text: "x".repeat(100_001) },
            { path: "tests/a.test.ts", text: 'it("a", () => `\n```\n`);\n' },
          ],
        }),
      );
      expect(prompt).toContain("ADE read these files in /work/app just now");
      expect(prompt).toContain('### tests/a.test.ts\n````\nit("a", () => `\n```\n`);\n````');
      expect(prompt).not.toContain("xxxx");
      expect(prompt).toContain("Open them yourself:\n- tests/big.test.ts (100001 characters)");
      expect(prompt).toContain("Also there:\n- src/a.ts");
      expect(prompt).toContain("not there:\n- tests/gone.test.ts");
    });

    it("leaves the section out when ADE saw no file", () => {
      expect(testReviewPrompt(input(flowOf()))).not.toContain("Files of the flow now");
    });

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

  describe("the files ADE reads for it", () => {
    async function tree(files: Record<string, string>): Promise<string> {
      const root = await mkdtemp(path.join(tmpdir(), "ade-seen-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
      }
      return root;
    }

    it("reads the tests the selectors name, and lists the other files", async () => {
      const root = await tree({ "src/a.ts": "a", "src/test/OrderTest.java": "order", "src/test/BigOrderTest.java": "big", "web/tests/b.test.ts": "b" });
      const seen = await readFlowFiles(root, {
        files: ["src/a.ts", "src/test/**/*.java", "src/test/GoneTest.java"],
        selectors: ["-Dtest=OrderTest#keeps", "npx vitest run tests/b.test.ts"],
        testDir: "web",
      });
      expect(seen).toEqual({
        present: ["src/a.ts", "src/test/BigOrderTest.java", "src/test/OrderTest.java", "web/tests/b.test.ts"],
        missing: ["src/test/GoneTest.java"],
        tests: [{ path: "src/test/OrderTest.java", text: "order" }, { path: "web/tests/b.test.ts", text: "b" }],
      });
    });

    it("reads every test of the flow when no selector names one, and nothing outside the folder", async () => {
      const root = await tree({ "job/tests/a.test.ts": "a", "secret.test.ts": "s" });
      const seen = await readFlowFiles(path.join(root, "job"), { files: ["tests/a.test.ts"], selectors: ["all", "../secret.test.ts"], testDir: "" });
      expect(seen.tests).toEqual([{ path: "tests/a.test.ts", text: "a" }]);
      expect(seen.present).toEqual(["tests/a.test.ts"]);
    });
  });

  describe("claims that something does not exist", () => {
    const flow = flowOf({
      files: ["nhom/job2.mjs", "nhom/job2.test.mjs"],
      tests: [
        { selector: "nhom/job2.test.mjs", covers: ["R1"] },
        { selector: "OrderTest#keepsRows", covers: ["R2"] },
      ],
    });
    const seen = {
      present: ["nhom/job2.mjs", "nhom/job2.test.mjs", "src/OrderTest.java"],
      missing: [] as string[],
      tests: [{ path: "nhom/job2.test.mjs", text: "it('x')" }, { path: "src/OrderTest.java", text: "void keepsRows() {}" }],
    };
    const wrong = (gap: string, files = seen) => wrongAbsences([{ id: "R1", gap, fix: "f" }], flow, files).length === 1;

    // The wording of real reviews.
    it.each([
      "The files job2.mjs and job2.test.mjs do not exist in the worktree. Tests cannot be evaluated.",
      "Test file job2.test.mjs does not exist yet in worktree or main repo. Cannot verify test coverage.",
      "Test file nhom/job2.test.mjs does not exist in worktree; cannot verify if test would fail.",
      "Cannot verify - test file does not exist in worktree. The test should verify 26 lines.",
      "Planned test keepsRows does not exist in OrderTest.java. The code keeps all rows.",
      "Planned test `OrderTest#keepsRows` doesn't exist.",
      "File job2.test.mjs không tồn tại trong worktree.",
    ])("is wrong when ADE read it: %s", (gap) => expect(wrong(gap)).toBe(true));

    it.each([
      "'nhom/chay-job2.test.mjs covers R3' but this file doesn't exist in the working directory.",
      "The files job2.mjs and other.test.mjs do not exist in the worktree.",
      "Planned test dropsRows does not exist in OrderTest.java.",
      "An assertion for null does not exist in job2.test.mjs.",
      "The test stays green if job2.mjs does not exist.",
      "job2.test.mjs checks the title only.",
    ])("stands when it may be right: %s", (gap) => expect(wrong(gap)).toBe(false));

    it("stands when the file or the test is really not there", () => {
      const empty = { present: [], missing: ["nhom/job2.test.mjs"], tests: [] };
      expect(wrong("Test file job2.test.mjs does not exist.", empty)).toBe(false);
      expect(wrong("The test file does not exist.", empty)).toBe(false);
      expect(wrong("Planned test keepsRows does not exist in OrderTest.java.", { ...seen, tests: [{ path: "src/OrderTest.java", text: "" }] })).toBe(false);
    });
  });

  describe("the Critic in a job", () => {
    /** A job whose folder has the files of its flow. */
    async function onDisk(answers: ((prompt: string) => string)[]) {
      const w = world([{ id: "L1", files: ["src/L1.ts", "tests/L1.test.ts"] }]);
      const root = await mkdtemp(path.join(tmpdir(), "ade-review-"));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      await mkdir(path.join(root, "tests"));
      await writeFile(path.join(root, "tests/L1.test.ts"), 'it("is strict")');
      w.deps.directory = async () => root;
      const model = { role: "critic" as const, providerModel: "a/critic", at: NOW };
      const asked: { prompt: string; task: string | undefined; anew: boolean | undefined }[] = [];
      w.reply["test-review"] = ({ task, anew }, prompt) => {
        asked.push({ prompt, task, anew });
        w.flow("L1").models = [model];
        return (answers.shift() ?? testReviewReply)(prompt);
      };
      await w.start();
      return { flow: w.flow("L1"), asked, w };
    }
    const absent = () =>
      block("ade_test_review", { checks: [{ id: "R1", red: false, gap: "Test file tests/L1.test.ts does not exist yet.", fix: "create it" }] });

    it("reads the tests ADE gives it, in a new session of its own", async () => {
      const { asked, flow } = await onDisk([]);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ task: "tests", anew: true });
      expect(asked[0]!.prompt).toContain('### tests/L1.test.ts\n```\nit("is strict")\n```');
      expect(flow).toMatchObject({ phase: "passed", falseClaims: [] });
    });

    it("is asked again in the same session when it calls a file absent that is there", async () => {
      const { asked, flow } = await onDisk([absent]);
      expect(asked).toHaveLength(2);
      expect(asked[1]!.anew).toBe(false);
      expect(asked[1]!.prompt).toContain("R1: you say that a file or a test does not exist, but ADE read it");
      expect(flow).toMatchObject({ phase: "passed", returns: 0, testFixes: 0, weakCaught: 0, sendBacks: [] });
      expect(flow.falseClaims).toEqual([{ at: expect.any(String), model: "a/critic", ids: ["R1"] }]);
    });

    it("sends nothing back and takes no points when it insists", async () => {
      const { asked, flow, w } = await onDisk([absent, absent]);
      expect(asked).toHaveLength(2);
      expect(w.count("executor:L1")).toBe(1);
      expect(flow).toMatchObject({ phase: "passed", returns: 0, testFixes: 0, weakCaught: 0, sendBacks: [] });
      expect(flow.falseClaims).toHaveLength(2);
    });

    it("still counts a real gap named beside a false claim", async () => {
      const real = (prompt: string) => testReviewReply(prompt, ["R1"]);
      const { flow } = await onDisk([absent, real]);
      expect(flow).toMatchObject({ phase: "passed", weakCaught: 1, returns: 0 });
      expect(flow.falseClaims).toHaveLength(1);
    });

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
      expect(imports).toEqual(["../../../shared/flows", "./text"]);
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
