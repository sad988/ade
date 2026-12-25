import { describe, expect, it } from "vitest";
import { brokenStepQuestion, disagreementQuestion, joinedQuestion, questionLine, questionText, readQuestion, stuckQuestion } from "../server/flows/questions";
import { parseContract } from "../server/flows/replies";
import { contractReply, QUESTION } from "./support/fake-job";

describe("questions of the agents", () => {
  it("takes a short question with options and advice", () => {
    expect(readQuestion(QUESTION)).toEqual({ question: QUESTION });
    expect([null, "", {}, { text: " " }].map((value) => readQuestion(value).question)).toEqual([null, null, null, null]);
  });

  it.each([
    ["plain text", "Who may reject?", "recommended"],
    ["one option", { ...QUESTION, options: QUESTION.options.slice(0, 1) }, "2 or 3 options"],
    ["no advice", { ...QUESTION, recommended: "Somebody" }, "`recommended`"],
    ["a long question", { ...QUESTION, text: `${"Long ".repeat(60)}?` }, "too long"],
    ["a long option", { ...QUESTION, options: [{ answer: "Level 2", effect: "x".repeat(250) }, "Level 1"] }, "too long"],
  ])("sends back %s", (_case, value, problem) => {
    expect(readQuestion(value).problem).toContain(problem);
  });

  it("asks an agent to correct the question once, then takes what is there", () => {
    const raw = contractReply(["src/a.ts"], { businessQuestion: "Who may reject? The documents say nothing." });
    const options = { formal: false, formalFiles: "" };
    expect(parseContract(raw, "/app", options)).toMatchObject({ ok: false, problem: expect.stringContaining("`businessQuestion`") });
    expect(parseContract(raw, "/app", { ...options, last: true })).toMatchObject({ ok: true, value: { question: { text: "Who may reject? The documents say nothing." } } });
  });

  it("keeps the whole of a long text in the details", () => {
    const whole = `Who may reject a request that waits? ${"Background. ".repeat(40)}`.trim();
    expect(readQuestion(whole).question).toEqual({ text: "Who may reject a request that waits?", options: [], details: whole });
  });

  it("joins several questions of one flow", () => {
    const joined = joinedQuestion([QUESTION, { ...QUESTION, text: "Who may approve?" }]);
    expect(joined.text).toBe("Who may reject? Who may approve?");
    expect(joined.details).toContain("**Level 2** (đề xuất)");
  });
});

it("always advises one of the options in ADE's own questions", () => {
  const long = "x".repeat(5000);
  for (const question of [
    stuckQuestion({ why: "Test contract lỗi", times: 3, same: true, evidence: `The contract tests failed.\n\n$ mvn test\nATest FAILED ${long}` }),
    stuckQuestion({ why: "Test cuối lỗi", times: 8, same: false, evidence: "" }),
    disagreementQuestion({ rounds: 2, proposal: long, objections: [long] }),
    brokenStepQuestion(`${long}\n${long}`),
  ]) {
    expect(question.options.map(({ answer }) => answer)).toContain(question.recommended);
    expect(question.text.length).toBeLessThanOrEqual(240);
    expect(question.reason!.length).toBeLessThanOrEqual(160);
    expect(questionLine(question)).toContain("Đề xuất: ");
    expect(questionText(question)).toContain("(đề xuất)");
  }
});
