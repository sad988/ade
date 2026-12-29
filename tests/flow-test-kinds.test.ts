import { describe, expect, it } from "vitest";
import { splitPrompt } from "../server/flows/prompts";
import { parseContract, parseFlowPlan } from "../server/flows/replies";
import { finalGateSummary } from "../server/flows/job";
import { slowTest } from "../server/flows/workspace/test-kinds";
import type { AdeRun } from "../shared/contracts";
import { contractReply, flowsReply } from "./support/fake-job";

describe("slowTest", () => {
  it.each([
    "mvn -o verify", "./mvnw verify -DskipUTs", "mvn failsafe:integration-test", "mvn test -Dtest=OrderIT", "mvn test -Dtest=OrderTest,OrderIT#rejects",
    "mvn -Pit test", "gradle :core:integrationTest", "npm run test:it", "npm run test:integration", "node scripts/check.mjs it {tests}",
    "npx vitest run tests/integration/a.test.ts", "npx vitest run src/a.it.test.ts", "pytest tests/test_orders_integration.py", "OrderIntegrationTest",
  ])("sees integration tests in %s", (command) => {
    expect(slowTest(command.split(" "))).toBe("integration");
  });

  it.each(["npx playwright test", "npm run e2e", "npm run test:e2e", "npx vitest run tests/e2e/a.spec.ts", "npx vitest run e2e/a.spec.ts", "src/a.e2e.ts", "npx cypress run", "agent-browser --engine lightpanda open {tests}"])("sees end-to-end tests in %s", (command) => {
    expect(slowTest(command.split(" "))).toBe("e2e");
  });

  it.each([
    "mvn -o -pl core -am test -Dtest={tests} -Dsurefire.failIfNoSpecifiedTests=false", "mvn verify -DskipITs", "mvn install -DskipTests", "mvn test -Dtest=!*IT",
    "npx vitest run {tests}", "npx vitest run --exclude tests/integration", "gradle test -x integrationTest", "npx vue-tsc --noEmit", "node scripts/check.mjs unit",
    "src/i18n/it/labels.test.ts", "src/payment-integration.test.ts", "src/e2e-encryption/key.test.ts", "node --test .artifacts/e2e/orders/stack.test.mjs", "EditTest#commit", "src/split.test.ts",
  ])("lets %s through", (command) => {
    expect(slowTest(command.split(" "))).toBeNull();
  });

  it("looks into a shell command, but not into test titles", () => {
    expect(slowTest(["bash", "-c", "cd api && mvn verify"])).toBe("integration");
    expect(slowTest(["npx", "vitest", "-t", "rejects it"])).toBeNull();
    expect(slowTest(["tests/a.test.ts -t it"])).toBeNull();
  });
});

const target = { workspaceId: "w", cwd: "/app", name: "app", projectName: "app", isGit: true, targetRole: "full" as const };
const plan = (test: string[], final: unknown[], integrationTests?: boolean) =>
  parseFlowPlan(flowsReply("/app", undefined, { checks: { groups: [{ id: "g", flows: ["L1"], test: { name: "t", argv: test } }], final } }), [target], { integrationTests });
const UNIT = { name: "unit", kind: "unit", argv: ["mvn", "test"] };
const IT = { name: "IT", kind: "integration", argv: ["mvn", "verify", "-DskipUTs"] };
const E2E = { name: "E2E", argv: ["npx", "playwright", "test"] };
const FAST = ["mvn", "test", "-Dtest={tests}"];

describe("flows test only their contract", () => {
  it.each([undefined, false, true])("refuses slow tests in a flow, also when the job runs IT (%s)", (integrationTests) => {
    for (const test of [["mvn", "verify", "-Dit.test={tests}"], ["npx", "playwright", "test", "{tests}"]]) {
      expect(plan(test, [UNIT], integrationTests)).toMatchObject({ ok: false, problem: expect.stringContaining("`groups` run contract tests only") });
    }
  });

  it("refuses a contract with a slow test", () => {
    const read = (selector: string) => parseContract(contractReply(["src/a.ts"], { tests: [{ selector, covers: ["R1"] }] }), "/app", { formal: false, formalFiles: "" });
    expect(read("OrderIT")).toMatchObject({ ok: false, problem: expect.stringContaining("OrderIT is an integration") });
    expect(read("OrderTest").ok).toBe(true);
  });
});

describe("integration tests are an option of the job", () => {
  it("keeps them out of the final tests unless chosen", () => {
    expect(plan(FAST, [UNIT, IT])).toMatchObject({ ok: false, problem: expect.stringContaining("did not choose") });
    expect(plan(FAST, [UNIT, { name: "db", kind: "integration", argv: ["make", "check-db"] }]).ok).toBe(false);
    expect(plan(FAST, [UNIT, E2E]).ok).toBe(true);
    expect(plan(FAST, [UNIT, IT, E2E], true).ok).toBe(true);
  });

  it("tells the agent that cuts the job", () => {
    const run = (integrationTests?: boolean) => ({ goal: "g", targets: [target], docsContextSummary: "", config: { integrationTests } }) as unknown as AdeRun;
    expect(splitPrompt(run())).toContain("did not choose integration tests");
    expect(splitPrompt(run())).not.toContain('"-DskipUTs"');
    expect(splitPrompt(run(true))).toContain("The person chose integration tests");
  });

  it("has a job without a browser suite write one on Lightpanda, and keeps a suite that is there", () => {
    const prompt = splitPrompt({ goal: "g", targets: [target], docsContextSummary: "", config: {} } as unknown as AdeRun);
    expect(prompt).toContain("agent-browser --engine lightpanda");
    expect(prompt).toContain("keeps its tool and its command");
  });

  it("says in the result when they did not run", () => {
    const summary = (final: unknown[], integrationTests?: boolean) =>
      finalGateSummary({ config: { integrationTests }, flows: { flows: [], checks: { groups: [], final }, final: { status: "passed", round: 1, steps: [], open: [] } } } as unknown as AdeRun);
    expect(summary([UNIT])).toContain("Test IT không chạy");
    expect(summary([UNIT], true)).toContain("không có lệnh IT nào");
    expect(summary([UNIT, IT], true)).not.toContain("IT không");
  });
});
