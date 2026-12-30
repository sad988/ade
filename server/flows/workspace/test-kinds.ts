/** Tells slow tests from fast ones by how they are started, so the rules about them do not depend on what an agent says. */
import type { FlowCheckStep } from "../../../shared/flows";

export type SlowTest = "integration" | "e2e";

const TEST_DIRECTORIES = new Set(["test", "tests", "__tests__"]);
/** `e2e/`, `e2e-orders/`: an end-to-end runner with its data and helpers. */
const E2E_DIRECTORY = /^e2e([-_][^.]+)?$/i;
const TEST_NAMES = [/\.(test|spec)\./i, /Tests?\.java$/, /^test_.*\.py$/, /_tests?\.[^.]+$/];

/** Part of an end-to-end runner: by its folder, whatever the file is called. */
export const isEndToEndFile = (file: string): boolean => file.split("/").some((part) => E2E_DIRECTORY.test(part));

/** A test file by its folder or its name; every other changed file is code. */
export function isTestFile(file: string): boolean {
  const parts = file.split("/");
  const name = parts.pop() ?? "";
  return isEndToEndFile(parts.join("/")) || parts.some((part) => TEST_DIRECTORIES.has(part)) || TEST_NAMES.some((pattern) => pattern.test(name));
}

const E2E = [
  /^(.*\/)?(playwright|cypress|agent-browser)$/i,
  /(^|:)e2e([-_]?tests?)?(:|$)/i,
  // Only where a project keeps its tests: a helper script under another `e2e/` can have unit tests of its own.
  /(^|\/)tests?\/e2e\//i,
  /^(\.\/)?e2e([-_]?tests?)?\//i,
  /[._]e2e([._](test|spec))?\.\w+$/i,
  /[a-z0-9*]E2E(Tests?)?(\.java)?(#|$)/,
];

const INTEGRATION = [
  // A word of its own or a part of a script or task name: `check.mjs it`, `test:it`, `:core:integrationTest`.
  /(^|:)(it|integration|integration[-_]?tests?)(:|$)/i,
  // Java classes: `OrderIT`, `OrderIT#rejects`, `*IT`, `OrderITCase`, `OrderIntegrationTest`.
  /[a-z0-9*]IT(Case)?(\.java)?(#|$)/,
  /[A-Za-z0-9*]IntegrationTests?(\.java)?(#|$)/,
  // Files and directories. `i18n/it/` is Italian and `payment-integration.test.ts` a module, so neither counts.
  /[._](it|integration)([._](test|spec))?\.\w+$/i,
  /(^|\/)(src\/it|tests?\/(it|integration)|integration[-_]?tests?)(\/|$)/i,
  /^(\.\/)?integration\//i,
  // Maven and Gradle switches that select them.
  /^-D(it\.test|skipUTs)$/,
  /^-P(it|integration|integration[-_]?tests?)$/i,
  /(^|:)failsafe(:|$)|maven-failsafe-plugin/,
];

/** Maven phases that run the integration tests, unless a switch leaves them out. */
const MAVEN_PHASES = new Set(["integration-test", "verify", "install", "deploy"]);
const SKIPS_INTEGRATION = /^-D(skipITs|skipTests|maven\.test\.skip)(=true)?$/;
/** What follows one of these is left out of the run. */
const EXCLUDES = /^(-x|--exclude|--ignore|--skip|--deselect|--testPathIgnorePatterns)$/;

/** The arguments that say what runs: without exclusions, and without test titles, which are free text. */
function meaningful(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const before = args[index - 1] ?? "";
    if (EXCLUDES.test(before) || EXCLUDES.test(arg.split("=")[0]!)) return [];
    const parts = arg.trim().split(/\s+/);
    // `bash -c "mvn verify"` hides a whole command in one argument.
    return /^-l?c$/.test(before) ? meaningful(parts) : parts.slice(0, 1);
  });
}

/** The kind of slow test these arguments or test names start; null for unit tests, builds and type checks. */
export function slowTest(args: readonly string[]): SlowTest | null {
  const parts = meaningful(args);
  const words = parts.flatMap((part) => part.split(/[=,]/)).filter((word) => word && !word.startsWith("!"));
  if (words.some((word) => E2E.some((pattern) => pattern.test(word)))) return "e2e";
  if (words.some((word) => INTEGRATION.some((pattern) => pattern.test(word)))) return "integration";
  const maven = words.some((word) => /(^|\/)mvnw?(\.cmd)?$/.test(word));
  if (maven && words.some((word) => MAVEN_PHASES.has(word)) && !parts.some((part) => SKIPS_INTEGRATION.test(part))) return "integration";
  return null;
}

export const isIntegrationStep = (step: FlowCheckStep): boolean => step.kind === "integration" || slowTest(step.argv) === "integration";
