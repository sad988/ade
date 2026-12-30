/** What the agents of a job are told. Replies are read by `replies.ts`. */
import type { AdeRun, WorkspaceTaskPlan } from "../../shared/contracts";
import type { FlowBoard, FlowCheckGroup, FlowCheckStep, FlowState } from "../../shared/flows";
import type { FormalPropertyState } from "../../shared/formal";
import type { LessonRole } from "../../shared/improve";
import { PAYOFF } from "../payoff";
import { capSpecMarkdown } from "./workspace/text";
import { dependencies, isLocked, type Plans } from "./schedule";
import { hasRedCases, NEW_FLOW } from "./replies";
import { isEndToEndFile, slowTest } from "./workspace/test-kinds";

const MAX_CONTEXT = 24_000;
const MAX_SPEC = 16_000;
const MAX_EVIDENCE = 8_000;

const section = (title: string, body: string | undefined): string => (body?.trim() ? `## ${title}\n${body.trim()}` : "");
const list = (items: readonly string[]): string => items.map((item) => `- ${item}`).join("\n");
const join = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join("\n\n");
const json = (tag: string, example: unknown): string => `<${tag}>\n${JSON.stringify(example, null, 2)}\n</${tag}>`;

const LANGUAGE = "Write all text a person reads in the language of the goal. Keep ids, paths, code and commands as they are.";
const READ_ONLY = "Read whatever you need, but change nothing: no edits, no git commands that change state, no test runs. Answer directly in text: nobody approves a plan or a question here, so do not call tools like ExitPlanMode or AskUserQuestion.";

export const retryPrompt = (problem: string): string =>
  `ADE could not use your reply: ${problem}\n\nSend the complete reply again in the required form. Do not repeat your analysis.`;

// ---------------------------------------------------------------------------
// Splitting the job
// ---------------------------------------------------------------------------

const QUESTION_EXAMPLE = {
  text: "Who may reject a cancellation request?",
  options: [
    { answer: "Every approver", effect: "level 2 is not needed" },
    { answer: "Level 2 only", effect: "level 1 has to pass it on" },
  ],
  recommended: "Level 2 only",
  reason: "The approval of the same request works like this",
};

const QUESTION_RULE =
  "The person decides in a few seconds: one plain sentence in `text` (at most 240 characters, no file names, ids or background), 2 or 3 `options` that can really be chosen, each with its effect in a few words, and always your own advice in `recommended` with one sentence in `reason`. What only helps to look closer goes into `details`.";

const planExample = (integrationTests: boolean) => ({
  summary: "What is wrong or missing today, and how the flows cover it",
  spec: { title: "...", markdown: "## Requirements\n- REQ-1: ..." },
  alreadyDone: ["REQ-4: the code does this already (src/x.ts)"],
  questions: [{ flow: "L1", ...QUESTION_EXAMPLE }],
  parallel: 6,
  setup: "",
  flows: [
    {
      id: "L1",
      title: "Short name",
      question: "The one question this flow answers",
      difficulty: "normal",
      description: "fix or new, what the document asks for, what the code does today, where",
      targetCwd: "/exact/path",
      files: ["src/a.ts", "tests/a.test.ts"],
      dependsOn: [],
      requirementIds: ["REQ-1"],
      acceptanceCriteria: ["..."],
    },
  ],
  checks: {
    groups: [
      {
        id: "api",
        flows: ["L1"],
        build: [],
        test: { name: "contract tests", argv: ["mvn", "-o", "-pl", "core", "-am", "test", "-Dtest={tests}", "-Dsurefire.failIfNoSpecifiedTests=false"], cwd: "src/api", timeoutMinutes: 15 },
        testJoin: ",",
      },
      {
        id: "web",
        flows: ["L2"],
        build: [{ name: "type check", argv: ["npx", "vue-tsc", "--noEmit"], cwd: "src/web", timeoutMinutes: 10 }],
        test: { name: "contract tests", argv: ["npx", "vitest", "run", "{tests}"], cwd: "src/web", timeoutMinutes: 10 },
      },
    ],
    final: [
      { name: "unit", kind: "unit", argv: ["mvn", "-o", "test"], cwd: "src/api", timeoutMinutes: 30 },
      ...(integrationTests ? [{ name: "IT", kind: "integration", argv: ["mvn", "-o", "verify", "-DskipUTs"], cwd: "src/api", timeoutMinutes: 60 }] : []),
      { name: "E2E", kind: "e2e", argv: ["npm", "run", "test:e2e"], cwd: "src/web", timeoutMinutes: 60 },
    ],
  },
});

const planRules = (integrationTests: boolean): string[] => [
  "First compare the goal and the documents with the real code. Sort every requirement: wrong today (fix), missing (new), already right (`alreadyDone`).",
  "Then cut the work into flows as small as possible. A flow answers ONE question with one answer (\"Who may reject a cancellation?\"), has a contract of a few lines and can be tested without another flow being finished. Stop cutting when two parts would edit the same piece of code.",
  "Do not solve the questions and do not design the contracts: every flow is debated on its own later. Name the question, the facts and the places in the code.",
  "Work several flows need (a shared rule, a type, a file all of them edit) becomes a base flow the others depend on. Prefer that to letting flows share a file: flows with a common file are coded one after another. Test helpers and fixtures several flows need belong to a base flow too; otherwise every flow writes its own.",
  "`files`: everything the flow may create, edit or delete, tests included, relative to its `targetCwd`: exact paths, directories ending in `/`, or globs. Look at the code to find them.",
  "`dependsOn`: only flows whose contract this flow needs to know.",
  "`checks.groups`: how the project runs selected tests. ADE runs these commands without a shell for 2 or 3 flows at once and replaces `{tests}` with their tests. Each flow is in exactly one group. `build` holds a compile or type check only when the test command does not do it anyway. Use the versions and options this project really uses; check them in its files.",
  "Mandatory: a flow is tested only against its contract, with AnTT and fast unit tests. No command in `checks.groups` may run integration or end-to-end tests or need a database, browser, container or network, and no flow has running them among its `acceptanceCriteria`. ADE refuses such a list.",
  `\`checks.final\`: the project's full ${integrationTests ? "unit, integration and end-to-end" : "unit and end-to-end"} test commands, each with its \`kind\` (unit, integration, e2e or other). ADE runs them once, after every flow has passed. Leave out a kind the project does not have, and say so in \`summary\`.`,
  "End-to-end tests that take longer than about 30 minutes: put a sample of a few cases, one per kind of case, before them in `checks.final`. The sample has the same `argv` as the full command plus the arguments that select its cases; ADE recognises it by that and runs it first. When the runner can repeat only what failed, give the full command `retryArgs`, the arguments for that: after a red round ADE runs with them first, and runs the full command once when that is green. Split a full command that needs more than 4 hours.",
  "When the end-to-end tests are a list of cases (a test sheet, one row per case), ADE follows every case. One base flow writes or extends the runner; it lives in a directory `e2e` or `e2e-<name>` with everything only the tests need. The full command gets `caseArgs`, the arguments that select cases, with `{cases}` for the ids (`caseJoin` joins them, a comma when absent). The runner prints one `ADE-CASE` line per case. ADE then shows the progress, has red cases corrected while the rest runs, then repeats first what was red, then runs only the cases without a pass. Leave out `caseArgs` when the command cannot do that.",
  "A runner that a flow of this job writes gets the shortest command: the script and what selects cases. It finds the root of the code from its own place, so pass no directory. The description of its flow quotes the command, because the flow has to take it exactly so.",
  "Browser tests: an end-to-end suite the project has already (Playwright, Cypress, a runner of its own) keeps its tool and its command. When this job needs browser tests and the project has no such suite, one base flow writes a runner in a directory `e2e` or `e2e-<name>` that drives the browser with `agent-browser --engine lightpanda`, and `checks.final` starts that runner with the kind `e2e`. Do not add Playwright or Cypress to a project without them.",
  "The sample of such a list covers every way a case is set up and judged: per criterion or group one case that must be allowed and one that must be refused, plus every case with a set-up of its own. Most red cases of a first run come from wrong test data, and the sample is where that is cheap to find.",
  integrationTests
    ? "The person chose integration tests for this job: `checks.final` must have the command that runs them, when the project has any."
    : "The person did not choose integration tests for this job: no command in `checks.final` may run them, even when the goal or a document asks for them.",
  "Every `cwd` in `checks` is relative to the worktree of the flows. Commands must not push, deploy or reach anything outside this machine.",
  "`setup`: what must happen once in a fresh worktree before the code compiles (submodules, dependencies, generated files), as an instruction to an agent; empty when nothing is needed.",
  "`difficulty` of every flow decides how often it may be debated and come back from failed tests: `normal` (one clear rule, code like what is there), `hard` (several rules or states that affect each other, unclear documents, risky code) or `very_hard` (concurrency, money, permissions across modules, a change of data). Most flows are `normal`.",
  "`stallMinutes` of a command, optional: ADE stops a command that neither writes anything nor uses the processor for 15 minutes. Give a higher number only when the command really waits silently for longer, for example for a slow container.",
  "`parallel`: how many agents work at the same time, 1 to 16. Judge by the amount and weight of the work: about one per flow that can go on without another, less when flows share files or their tests are heavy for one machine.",
  "`questions`: only business decisions the documents leave open and nobody may guess. That flow waits until the person has answered, the others go on; nobody approves the list. When several flows need the answer, ask it in a base flow they depend on. " + QUESTION_RULE,
];

/** How a runner of many end-to-end cases has to work, so that ADE can repeat single cases and tell a wrong test from wrong code. */
const caseRunnerRules: string[] = [
  "Before anything runs, print `ADE-CASE planned <id>` for every selected case; after each case `ADE-CASE passed <id>`, `ADE-CASE failed <id> <reason>` or `ADE-CASE undecided <id> <reason>`. One line each, no spaces in the id, the reason short: what was expected, what came, the code and message of the innermost error. No personal data and no secrets.",
  "`undecided` is only for a case whose expected result contradicts an agreed rule, so that the person has to decide; the reason names both sides. It is neither for a case that is hard to set up nor for one that sometimes fails.",
  "Accept the selection of single cases on the command line. An unknown id is an error. The environment variable `ADE_DONE_CASES` holds ids, joined by commas, that already have a result: list them as planned like the others, but do not run them. The exit code is 1 as soon as one case failed or has no result; undecided cases alone leave it 0.",
  "A case that could not be set up is `failed` with the step and the error of the system. Never report it as passed, skipped or a business reason.",
  "Every case sets up its own data, checks it before judging (the value the system measured is the one the case wants) and puts back what it changed, also after an error and on SIGTERM. When putting back fails, stop: later cases would run on a wrong state.",
  "A result needs evidence from every layer the case names (response, stored state, screen). A case that must be refused or allowed has a control that differs in exactly one condition and ends the other way; otherwise an unrelated refusal looks like a pass.",
  "Save time where it does not change the result: keep the login session of a user until it expires, reuse the browser, wait for a condition and never for a fixed time. Run cases one after another when they change shared settings.",
];

/** What a runner this job writes owes the commands that were agreed before it existed. */
const finalCommandRules: string[] = [
  "The commands above are fixed. A script of this job that one of them starts takes it exactly as written, from the directory shown: every option has the name used there, and a relative path counts from that directory. A contract or a test that refuses one of them is wrong.",
  "With `ADE_DRY_RUN=1` in the environment that script reads and checks its arguments as always, lists the selected cases as planned without running one, and ends with 0. It starts and changes nothing then: no container, database, browser, network or file. An argument it does not take still ends it with an error. The script the command names reads the variable itself.",
  "ADE makes this dry run of every command before the flow passes, also with single cases selected, and sends the flow back when one is refused. One unit test of the runner starts each command above this way, with the same arguments.",
  "A test tool the project has already (Playwright, Cypress, a package script) needs none of this.",
];

/** How new browser tests drive the browser. Lightpanda is fast but has no CSS layout, so Chrome judges what depends on it. */
const browserTestRules: string[] = [
  "A suite that is there already keeps its tool; the points below are only for a runner this job writes new, and for cases without a browser they do not apply.",
  "Drive the browser with `agent-browser --engine lightpanda --session <name>`, the same session name in every command of a run and another one for every run. Read `agent-browser skills get core` before you write the runner. Start it with a list of arguments, never through a shell string, and close the session at the end, also after an error and on SIGTERM.",
  "Set `LIGHTPANDA_DISABLE_TELEMETRY=true` in its environment: tests send nothing out of this machine.",
  "`click` returns before the next page has loaded. Wait with `wait --url` or `wait --text` before you check anything. That something is missing on the screen counts only after a text that proves the page is ready.",
  "Lightpanda does not apply CSS layout. A case about layout, colours, or what is covered or hidden, and every screenshot kept as evidence, runs with `--engine chrome` from the start.",
  "A case that is red on Lightpanda is set up again and runs once more with `--engine chrome` before its result is printed. The result of Chrome counts; when it is green, print a line that names the case and what Lightpanda could not do.",
  "When `lightpanda` is not installed, run everything with `--engine chrome` and say so once in the output. Never install a browser from the runner.",
];

/** Only for the flow that owns files of the end-to-end tests; the rules about cases only when ADE follows them. */
function endToEndSection({ board, flow, plans }: Pick<FlowPromptInput, "board" | "flow" | "plans">): string {
  const commands = board.checks.final.filter(({ kind }) => kind === "e2e");
  const files = [...(flow.contract?.files ?? []), ...(plans.get(flow.id)?.files ?? [])];
  if (commands.length === 0 || !files.some((file) => slowTest([file]) === "e2e" || isEndToEndFile(file))) return "";
  return join(
    section(
      "Commands of the final tests",
      `${list(commands.map(({ argv, cwd, caseArgs, retryArgs }) => `in \`${cwd || "."}\`: ${JSON.stringify(argv)}${caseArgs ? `, single cases with ${JSON.stringify(caseArgs)}` : ""}${retryArgs ? `, only what was red with ${JSON.stringify(retryArgs)}` : ""}`))}\n\n${list(finalCommandRules)}`,
    ),
    commands.some(({ caseArgs }) => caseArgs) && section("The runner of the end-to-end cases", list(caseRunnerRules)),
    section("Tests in the browser", list(browserTestRules)),
  );
}

/** What the person said while the job ran, for the whole job and for one flow. */
export function directionsFor(run: Pick<AdeRun, "directives">, flowId?: string): string {
  const own = run.directives?.filter((directive) => !directive.flowId || !flowId || directive.flowId === flowId) ?? [];
  if (own.length === 0) return "";
  return section(
    "Directions of the person",
    `They come before the goal, the documents and every contract; a later one comes before an earlier one.\n${list(own.map((directive) => (directive.flowId && !flowId ? `(${directive.flowId}) ${directive.text}` : directive.text)))}`,
  );
}

/** What ADE learned from earlier jobs for this role. */
const lessonsFor = ({ lessons = [] }: Pick<AdeRun, "lessons">, role: LessonRole): string => {
  const own = lessons.filter((lesson) => lesson.role === role);
  if (own.length === 0) return "";
  return section(
    "Learned from earlier jobs",
    `They add to the rules above and never relax one. The contract and the directions of the person come first.\n${list(own.map(({ text }) => text))}`,
  );
};

const planContext = (run: AdeRun): string =>
  join(
    section("Goal", run.goal),
    directionsFor(run),
    section("Workspaces", list(run.targets.map((t) => `${t.cwd} (${t.projectName}${t.targetRole === "docs_only" ? ", documents only" : ""})`))),
    section("Documents", run.docsContextSummary.slice(0, MAX_CONTEXT)),
    run.spec?.markdown.trim() ? section(`Specification: ${run.spec.title}`, capSpecMarkdown(run.spec.markdown, MAX_SPEC)) : "",
  );

export function splitPrompt(run: AdeRun): string {
  const integrationTests = run.config.integrationTests === true;
  return join(
    "You cut a job into small flows. Other agents then debate, code and test each flow on its own, many at the same time.",
    planContext(run),
    section("Rules", list(planRules(integrationTests))),
    READ_ONLY,
    `${LANGUAGE}\nReply with exactly one block:\n${json("ade_flows", planExample(integrationTests))}`,
  );
}

export function splitReviewPrompt(run: AdeRun, plan: string): string {
  return join(
    "You check how a job was cut into flows, before anybody works on them.",
    planContext(run),
    section("The flows", plan),
    section("Rules the flows must follow", list(planRules(run.config.integrationTests === true))),
    [
      "Compare with the real code and report as `blocking`:",
      "- a requirement no flow covers, or a claim in `alreadyDone` that is not true;",
      "- a flow that hides two questions, and how to cut it;",
      "- a missing base flow, a missing or needless dependency, a needed file nobody owns;",
      "- a command in `checks` that does not work in this project, or that runs tests the rules do not allow there (look into scripts it calls);",
      "- a `difficulty` or `parallel` that is clearly wrong, or a question the documents answer already.",
      "Do not debate the questions themselves. Everything else is `minor`.",
    ].join("\n"),
    READ_ONLY,
    `${LANGUAGE}\nReply with exactly one block, an empty list when you agree:\n${json("ade_contract_review", {
      summary: "...",
      concerns: [{ severity: "blocking", text: "L3 asks two questions: ..." }],
    })}`,
  );
}

export function splitRevisionPrompt(run: AdeRun, concerns: readonly string[]): string {
  return join(
    section("The check found", list(concerns)),
    directionsFor(run),
    "Correct the flows. When a point is wrong, say why in `summary`. Reply with the complete `<ade_flows>` block again.",
  );
}

// ---------------------------------------------------------------------------
// One flow
// ---------------------------------------------------------------------------

export interface FlowPromptInput {
  run: AdeRun;
  board: FlowBoard;
  plans: Plans;
  flow: FlowState;
  /** Directory the code is written in. */
  cwd: string;
  /** Checkout to read while the worktree is still being prepared. */
  sourceCwd?: string | undefined;
}

const planOf = ({ plans, flow }: FlowPromptInput): WorkspaceTaskPlan => plans.get(flow.id)!;

/** The agreed content, without what only ADE needs. */
export function contractText(flow: FlowState): string {
  const { contract, formal } = flow;
  if (!contract) return "";
  const { declinedCases, ...agreed } = contract;
  const declined = new Set((declinedCases ?? []).map(({ id }) => id.toUpperCase()));
  const cases = flow.cases.filter(({ id }) => !declined.has(id.toUpperCase())).map(({ id, input, wrong, right }) => ({ id, input, wrong, right }));
  const properties = formal?.properties.map(({ id, statement, theorem }) => ({ id, statement, theorem }));
  return JSON.stringify(
    { ...agreed, ...(cases.length ? { cases } : {}), ...(properties?.length ? { formalProperties: properties } : {}) },
    null,
    2,
  );
}

const CONCERN_RULE =
  "A blocking concern needs a checkable place. For a wrong behaviour give `case`: {input, wrong, right}, the input or situation, the result the contract gives wrongly and the right one. For any other error (a missing file, code that exists already, a clash with a direction or another contract) give `where`: the path, the name or the code (R1, REQ-1, CASE-1, BUG-1) it is about. A concern with neither is asked once more; if it still has neither, it becomes a remark that does not block.";

/** The cases the Critic raised, each with its answer: covered by a test, or declined with a reason. */
function casesSection(flow: FlowState): string {
  return section(
    "Cases the Critic raised",
    [
      ...flow.cases.map(({ id, input, wrong, right }) => `- ${id}: input: ${input}; wrong: ${wrong}; right: ${right}`),
      flow.cases.length > 0
        ? "Each case needs an answer: name its id in the `covers` of a test that fails while the result is wrong and passes when it is right, or refuse it with `declinedCases: [{id, reason}]` and the reason. A declined case is still read by the Critic."
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

/** The cases a Proposer declined, with its reasons, so that the Critic can judge them. */
function declinedSection(flow: FlowState): string {
  const declined = (flow.contract?.declinedCases ?? []).flatMap(({ id, reason }) => {
    const found = flow.cases.find((candidate) => candidate.id.toUpperCase() === id.toUpperCase());
    return found ? [`- ${found.id}: input: ${found.input}; wrong: ${found.wrong}; right: ${found.right}; declined because: ${reason}`] : [];
  });
  return section("Cases the Proposer declined, with its reasons", declined.join("\n"));
}

function otherContracts({ board, plans, flow }: FlowPromptInput): string {
  const needed = new Set(dependencies(flow, board, plans).map(({ id }) => id));
  const locked = board.flows.filter((other) => other.id !== flow.id && other.contract && isLocked(other));
  return locked
    .sort((a, b) => Number(needed.has(b.id)) - Number(needed.has(a.id)))
    .map((other) => {
      const title = `${other.id} "${plans.get(other.id)?.title}"${needed.has(other.id) ? " (this flow builds on it)" : ""}`;
      const { answer, inputs, outputs, errors, rules, files } = other.contract!;
      return `### ${title}\n${JSON.stringify(needed.has(other.id) ? { answer, inputs, outputs, errors, rules, files } : { answer, rules })}`;
    })
    .join("\n")
    .slice(0, MAX_CONTEXT);
}

const PLACEHOLDER = "{tests}";
const NO_GROUP = "This flow is in no group yet; ADE picks one by its files when its tests run";
const COMMANDS_INTRO =
  "ADE runs these commands itself, without a shell. Each cwd is relative to the root of the worktree. Write test selectors for that cwd, with no shell flags.";
/** Arguments that name a whole test run, not one selector. */
const WHOLE_RUN_WORD = /^(run|test|tests|unit|check)$|^test:/;

const where = ({ cwd }: FlowCheckStep): string => `in \`${cwd || "."}\``;

/** How testArguments in checks.ts puts the tests into an argument that holds `{tests}`. */
const placeholderNote = (group: FlowCheckGroup, arg: string): string =>
  `; ${JSON.stringify(arg)} ${group.testJoin === undefined && arg === PLACEHOLDER ? "is replaced by one argument per test" : `is joined into one argument with ${JSON.stringify(group.testJoin ?? " ")}`}`;

function groupLines(group: FlowCheckGroup): string[] {
  const { test } = group;
  const joinNote = group.testJoin === undefined ? "" : `, testJoin ${JSON.stringify(group.testJoin)}`;
  const placeholders = test.argv.filter((arg) => arg.includes(PLACEHOLDER)).map((arg) => placeholderNote(group, arg)).join("");
  return [
    ...group.build.map((step) => `- build ${where(step)}: ${JSON.stringify(step.argv)}`),
    `- test ${where(test)}: ${JSON.stringify(test.argv)}${joinNote}${placeholders}`,
  ];
}

/** Without a selector every test file runs: each argument after argv[0] is a flag, a word for the whole run, or a fixed argument of the test command. */
const runsEveryFile = (argv: readonly string[], fixed: ReadonlySet<string>): boolean =>
  argv.slice(1).every((arg) => fixed.has(arg) || (arg.startsWith("-") && !arg.includes("=")) || WHOLE_RUN_WORD.test(arg));

/** The commands of the group the flow is in and the final unit tests; without a group, every group, with its id. */
function commandsSection({ board, flow }: Pick<FlowPromptInput, "board" | "flow">): string {
  const { groups, final } = board.checks;
  const own = groups.find((group) => group.flows.includes(flow.id));
  const units = final.filter(({ kind }) => kind === "unit");
  // The fixed arguments of the flow's own test command; without a group, those of any group.
  const fixed = new Set((own ? [own] : groups).flatMap(({ test }) => test.argv.filter((arg) => !arg.includes(PLACEHOLDER))));
  const lines = [
    ...(own ? groupLines(own) : []),
    ...(!own && groups.length > 0 ? [NO_GROUP, ...groups.flatMap((group) => [`Group \`${group.id}\`:`, ...groupLines(group)])] : []),
    ...(units.length > 0
      ? [
          "Final unit tests, run once after every flow has passed:",
          ...units.map((step) => `- unit ${where(step)}: ${JSON.stringify(step.argv)}${runsEveryFile(step.argv, fixed) ? "; runs every test file" : ""}`),
        ]
      : []),
  ];
  return lines.length > 0 ? section("Build and test commands", `${COMMANDS_INTRO}\n${lines.join("\n")}`) : "";
}

function flowContext(input: FlowPromptInput): string {
  const { run, board, plans, flow, cwd, sourceCwd } = input;
  const plan = planOf(input);
  const others = board.flows.filter((other) => other.id !== flow.id).map((other) => `${other.id}: ${plans.get(other.id)?.title}`);
  return join(
    section("Goal of the whole job", run.goal),
    directionsFor(run, flow.id),
    section(`Your flow: ${flow.id} "${plan.title}"`, plan.description),
    section("Acceptance criteria", list(plan.acceptanceCriteria)),
    section(
      "Code",
      `The code is written in ${cwd}.${sourceCwd && sourceCwd !== cwd ? ` While that is still being prepared, read ${sourceCwd} instead; never change anything there.` : ""} Planned files: ${(plan.files ?? []).join(", ")}`,
    ),
    commandsSection(input),
    section("Other flows (not yours)", list(others)),
    section("Contracts already locked", otherContracts(input)),
    run.spec?.markdown.trim() ? section(`Specification: ${run.spec.title}`, capSpecMarkdown(run.spec.markdown, MAX_SPEC)) : "",
    section("Answers of the person to this flow", list(flow.answers)),
    endToEndSection(input),
  );
}

const signed = (value: number): string => `${value > 0 ? "+" : ""}${value}`;

/** What a role is told about the score of its flow. The numbers come from PAYOFF; ADE computes the score from its record. */
export function scoreSection(role: "proposer" | "critic" | "coder", formal: boolean): string {
  const record = "ADE works out this score from what it records, not from what you report. The score does not decide pass or fail; the tests do.";
  const contractPass = `Contract tests pass: ${signed(PAYOFF.contractPass)}.`;
  const sendBack = `Each send-back of the flow into the debate: ${signed(PAYOFF.perReturn)}. A change the person asks for does not count.`;
  const finalPass = `The final tests and quality gates of the job pass: ${signed(PAYOFF.finalPass)}.`;
  const formalTested = `Every formal property tested (property or differential test): ${signed(PAYOFF.formalTested)}, once.`;
  const items = {
    proposer: [
      contractPass,
      sendBack,
      `Each bug fixed with a test that keeps it from coming back: ${signed(PAYOFF.guardedBug)}, at most ${PAYOFF.guardedBugCap} in all.`,
      `Each bug fixed without a test of its own: ${signed(PAYOFF.unguardedBug)}.`,
      ...(formal ? [formalTested] : []),
      finalPass,
    ],
    critic: [
      sendBack,
      "You have no points of your own. ADE records, for the person to see and not scored: whether you agreed without naming evidence, whether a blocking concern changed the contract, and whether each reopen was right.",
      "Still block a contract that is wrong: a send-back never justifies letting it pass.",
    ],
    coder: [
      contractPass,
      `${sendBack} A contract problem sends the flow back as well.`,
      `Each changed file that no flow owns: ${signed(PAYOFF.strayFile)}.`,
      `Each existing test you weaken (assertions or cases lost, or skipped): ${signed(PAYOFF.weakenedTest)}.`,
      ...(formal ? [formalTested] : []),
      finalPass,
      "Still report a contract problem or needFiles when you need one; never hide it to keep the score.",
      "A stray file or a weakened test makes ADE ask the person even when the tests pass.",
    ],
  };
  return section("How this flow is scored", list([record, ...items[role]]));
}

const CONTRACT_EXAMPLE = {
  answer: "Only a level-2 approver may ...",
  cause: "Fixes only: why it goes wrong today",
  inputs: ["POST /x/{id}/reject { reason: string }"],
  outputs: ["200 { status: \"REJECTED\" }"],
  errors: ["409 X_NOT_PENDING when it is not waiting for approval"],
  rules: [{ id: "R1", text: "..." }],
  files: ["src/a.ts", "tests/a.test.ts"],
  reuse: ["src/permissions.ts#mayApprove", "tests/helpers.ts#requestFixture"],
  tests: [{ selector: "what replaces {tests} to run it", covers: ["R1", "FP-1"] }],
  untestedBugs: [],
  formalProperties: [{ id: "FP-1", statement: "...", theorem: "reject-needs-approver", requirementIds: ["REQ-1"], codeRefs: ["src/a.ts#mayReject"] }],
  businessQuestion: null,
};

const contractRules = (formal: boolean): string[] => [
  "Answer only the question of this flow. Short is good: a few lines of input, output, errors and rules that somebody can code and test without asking.",
  "Build on the locked contracts as they are; use their names exactly.",
  "`files`: everything that must change, tests included, relative to the targetCwd of the flow. A file you forget cannot be changed. Do not list files of other flows without need: flows that share a file wait for each other.",
  "Plan the smallest change that answers the question: no option, layer, fallback or compatibility code nobody asked for. Search the code first and name in `reuse` what is there already for this (functions, components, test helpers); empty only when there is nothing.",
  "`tests`: unit tests of this contract only, fast. Mandatory: no integration or end-to-end test and nothing that needs a database, browser, container or network; ADE refuses those. `selector` is what the project's test command takes. Every rule and property has a test, but keep them few: one test per behaviour, more cases of the same behaviour in one parametrised test, and one test may cover several rules, properties and bugs. Extend the test file this code has already; a new file only when there is none. When only a database could show a rule in full, test what the code decides or builds for it.",
  "`covers` names only what a unit test can turn red: behaviour of the code. A condition of acceptance (tests are green, nothing was deleted), a document or an AnTT model is no rule with a test; leave it to the final tests or the proof. A `BUG-…` in `covers` is one of \"Bugs of this flow\" or the one in `cause`.",
  "Before you answer, open every file you name and follow the real path of the code to the place you change. Each file, component, function and field the contract relies on is there in the code of this flow, or the contract says that it is new. A check or call that runs earlier and can fail with the same error belongs to the contract too. An existing test that pins what you change belongs in `files`.",
  "Ask nothing of the coder that it may not do: it runs no test, build or measurement, and no git command that changes state (commit, checkout). ADE does that itself.",
  "Every bug gets a regression test, so that no later change brings it back unnoticed: a test that fails while the bug is there and passes once it is fixed, with the id of the bug in `covers`. The ids are under \"Bugs of this flow\"; when nothing is listed there and this flow fixes something, give `cause` and call it `BUG-1`. A test that covers a rule may cover a bug too when it really checks that case. Keep the tests of bugs that are fixed already.",
  "`untestedBugs`: `[{ id, reason }]`, only for a bug no unit test can show or that was none (the test or the machine was wrong, or the person has a new wish). Say which other test shows it, if any.",
  ...(formal
    ? ["`formalProperties`: what AnTT proves about the rule, on a small model. One to three properties that matter (who may, never both, always ends). Only when the flow has no rule at all (a label, a colour): leave the list empty and give `noProofReason`."]
    : ["Leave `formalProperties` empty."]),
  "`businessQuestion`: only a decision the documents and the person have not taken and that you must not take. Otherwise `null`. Its form: " + JSON.stringify(QUESTION_EXAMPLE) + ". " + QUESTION_RULE,
];

export function draftPrompt(input: FlowPromptInput & { formal: boolean }): string {
  const { flow, formal } = input;
  return join(
    "You answer one small question of a job and write it down as a contract. A Critic checks it, then it is locked, coded and tested.",
    flowContext(input),
    scoreSection("proposer", formal),
    evidenceSection(flow),
    bugsSection(flow),
    casesSection(flow),
    flow.contract && (flow.evidence || flow.concerns.length > 0) ? section("The contract so far", contractText(flow)) : "",
    section("The Critic objects to it", list(flow.concerns)),
    section("Rules", list(contractRules(formal))),
    lessonsFor(input.run, "proposer"),
    READ_ONLY,
    `${LANGUAGE}\nReply with exactly one block:\n${json("ade_contract", CONTRACT_EXAMPLE)}`,
  );
}

function bugsSection({ bugs }: FlowState): string {
  return section(
    "Bugs of this flow",
    list(bugs.map(({ id, text, fixedAt, tests }) => `${id}${fixedAt ? ` (fixed, tested by ${tests.join(", ") || "no test"})` : ""}: ${text.replace(/\s*\n\s*/g, " / ")}`)),
  );
}

function evidenceSection(flow: FlowState): string {
  if (!flow.evidence) return "";
  return section(
    "Why this flow is back in the debate",
    `${flow.evidence.slice(0, MAX_EVIDENCE)}\n\nFind the cause first: is the rule wrong, the contract unclear, a file missing, or only the code wrong? Put the cause in \`cause\` and change the contract only as far as needed. When only the code is wrong, keep the contract and say in \`cause\` what the code must do differently.`,
  );
}

export function redraftPrompt(input: FlowPromptInput): string {
  return join(
    section("The Critic objects", list(input.flow.concerns)),
    directionsFor(input.run, input.flow.id),
    section("Contracts already locked", otherContracts(input)),
    section("Answers of the person", list(input.flow.answers)),
    bugsSection(input.flow),
    casesSection(input.flow),
    "Correct the contract. When an objection is wrong, keep your point and say why in `answer`. Reply with the complete `<ade_contract>` block again.",
  );
}

export function reviewPrompt(input: FlowPromptInput & { formal: boolean; fresh: boolean }): string {
  const { flow, fresh, formal } = input;
  return join(
    fresh ? "You are the Critic of one small flow of a job. You check its contract against the documents and the real code." : "The Proposer sends a new version.",
    fresh ? flowContext(input) : join(directionsFor(input.run, flow.id), section("Contracts already locked", otherContracts(input))),
    fresh && scoreSection("critic", formal),
    fresh ? section("Why this flow is back in the debate", flow.evidence?.slice(0, MAX_EVIDENCE)) : "",
    bugsSection(flow),
    section("Contract to check", contractText(flow)),
    declinedSection(flow),
    fresh && section("Rules the contract must follow", list(contractRules(formal))),
    [
      "Report as `blocking` only what would make the result wrong: a wrong or missing rule, a clash with a direction of the person, with the document or with a locked contract, a file that must change but is not listed, a name the code does not have and the contract does not call new, a test that cannot show the rule, a bug without a test that would have caught it or with an untrue reason in `untestedBugs`, a property that says nothing. Also `blocking`: surplus work, which means writing again what the code has already (name the place), work no requirement asks for, or several tests that show the same thing. Give the exact correction.",
      CONCERN_RULE,
      "Everything else is `minor`: it goes to the coder and does not hold the flow up. Look only at this flow.",
      "`reopen`: only when a LOCKED contract of another flow contradicts this one and the other one is wrong.",
      `\`businessQuestion\`: only when you both would have to guess a business decision, otherwise \`null\`. Its form: ${JSON.stringify(QUESTION_EXAMPLE)}. ${QUESTION_RULE}`,
    ].join("\n"),
    fresh && READ_ONLY,
    `Reply with exactly one block, an empty \`concerns\` list when you agree:\n${json("ade_contract_review", {
      summary: "...",
      concerns: [{ severity: "blocking", text: "...", case: { input: "...", wrong: "...", right: "..." } }],
      reopen: [{ id: "L2", reason: "..." }],
      businessQuestion: null,
    })}`,
  );
}

/** Sent once when the Critic agreed without naming anything it checked. */
export function reviewEvidencePrompt(flow: FlowState): string {
  return join(
    `You are the Critic of flow ${flow.id}. Your last review agreed with the contract but named nothing you actually checked. An agreement without anchors is not a review.`,
    section("Contract to check", contractText(flow)),
    "Check it against the documents and the real code, then reply with the same `<ade_contract_review>` block: either raise `blocking` concerns, or name in `summary` or `minor` the concrete things you verified — rule ids (R1…), test selectors, file paths.",
    CONCERN_RULE,
    `Reply with exactly one block:\n${json("ade_contract_review", {
      summary: "What you checked, naming rule ids, test selectors or files",
      concerns: [{ severity: "blocking", text: "...", case: { input: "...", wrong: "...", right: "..." } }],
      reopen: [],
      businessQuestion: null,
    })}`,
  );
}

/** Asks once for the case or the place of blocking concerns that have neither. `open` holds their numbers in the review. */
export function concernFixPrompt(flow: FlowState, open: readonly { n: number; text: string }[]): string {
  return join(
    `You are the Critic of flow ${flow.id}. These blocking concerns of your last review name neither a case nor a place, so the Proposer cannot check them:`,
    section("Concerns without a case or a place", open.map(({ n, text }) => `${n}. ${text}`).join("\n")),
    section("Contract to check", contractText(flow)),
    `${CONCERN_RULE}\nAnswer each number with the \`case\` or the \`where\` that makes it checkable. Leave out a concern that does not hold.`,
    `Reply with exactly one block:\n${json("ade_concern_fix", { concerns: [{ n: 1, case: { input: "...", wrong: "...", right: "..." } }, { n: 2, where: "src/a.ts#mayReject" }] })}`,
  );
}

// ---------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------

export interface CodePromptInput extends FlowPromptInput {
  properties: readonly FormalPropertyState[];
  minorConcerns: readonly string[];
  /** Patches of an earlier attempt that did not apply. */
  misfits: readonly string[];
  /** Earlier code is back in the worktree. */
  hasEarlierCode: boolean;
  /** Extra files the flow got since its last turn. */
  moreFiles?: readonly string[] | undefined;
}

const codeRules = (integrationTests: boolean): string[] => [
  "Create, edit and delete only the files of the contract. Other agents work in this same worktree right now; their half-finished code is not your problem.",
  "Do what the contract says, no more. Write its tests with exactly the given selectors.",
  "Use what `reuse` names, and search before you write any other helper or fixture. When your change makes code unused, delete it if its file is yours. Leave behind no unused code, no commented-out code, no debug output and no comment that only repeats the code.",
  "Scratch files, reports and test results go into `.artifacts/`, never beside the code. ADE does not commit new files there.",
  "Every rule in `covers` needs a test that fails when the code breaks that rule. For each rule think of the simplest wrong code (a condition left out, a boundary off by one, the wrong role or value, an error swallowed), use an input for which it gives another result, and assert that exact result, not only that something came back. Once the tests are green the Critic checks every rule and bug this way, and weak tests come back to you.",
  "A test that covers a `BUG-…` must fail without the fix: set up the exact case that went wrong. It belongs to the normal unit tests of the project and is named after the behaviour, not after the id. Never delete, skip or weaken an existing test to get a green run; change one only when the contract changes what it checks.",
  "Do NOT compile, type check or run any test, and do not start servers or containers. ADE tests 2 or 3 flows together as soon as they are coded. Read your code again carefully instead.",
  `Write integration or end-to-end tests when the acceptance criteria ask for them, but do not run them: ${integrationTests ? "they run once at the end" : "end-to-end tests run once at the end, integration tests not at all in this job"}.`,
  "Never run git commands that change state (add, commit, stash, checkout, restore, reset, clean). Reading (status, diff, log) is fine.",
  "Keep files compiling after every edit where you can: a test run of another flow may read them.",
  'When a file outside the contract must change, do not touch it. When the contract cannot be met as written, stop. In both cases end your reply with <ade_code>{ "needFiles": ["path"], "contractProblem": "", "modelRemark": "" }</ade_code>.',
  "The AnTT model (`flows/<flow>/`) is read-only and never a reason to stop, also when a file list or a rule names it. Finish the code and the tests, and write what does not fit the model into `modelRemark`, not into `contractProblem`.",
  "End with a short report: what changed and what is left.",
];

export function codePrompt(input: CodePromptInput): string {
  const { properties, minorConcerns, misfits, hasEarlierCode, moreFiles, cwd } = input;
  if (moreFiles) {
    return `You may now also change ${moreFiles.join(", ")}. Finish the flow. The rules stay the same.`;
  }
  // The model belongs to the flow too, but a coder who finds it among the files to change reports a contradiction.
  const files = input.flow.contract?.files.filter((file) => !file.endsWith(`flows/${input.flow.id}/`)) ?? [];
  const flow = { ...input.flow, ...(input.flow.contract ? { contract: { ...input.flow.contract, files } } : {}) };
  const root = flow.formal?.root;
  const deslop = flow.deslop?.findings ?? [];
  return join(
    "You code one small flow of a job. Its contract is agreed and locked.",
    flowContext(input),
    scoreSection("coder", properties.length > 0),
    section("Contract", contractText(flow)),
    section("Files you may change, relative to the target directory", list(files)),
    deslop.length > 0 &&
      section(
        "New deslop findings in your files",
        `The deslop gate reports these findings, new since the job began. Fix the code. Do not turn the lint off and do not hide the finding with a comment:\n${list(deslop)}`,
      ),
    properties.length > 0 &&
      section(
        "Proved model",
        `${root} holds an AnTT model in which these properties are proved. Read it, never change it. Your tests must check the same properties on the real code, over many inputs in one loop or parametrised test each:\n${list(properties.map((p) => `${p.id}: ${p.statement}`))}`,
      ),
    bugsSection(flow),
    section("Remarks of the Critic", list(minorConcerns)),
    flow.evidence &&
      section(
        "This flow failed before",
        `${flow.evidence.slice(0, MAX_EVIDENCE)}\n\n${flow.contract?.cause ? `Cause found in the debate: ${flow.contract.cause}` : ""}`,
      ),
    hasEarlierCode && `Your earlier code is in ${cwd}. Look at \`git diff\` and the files first; keep what is right.`,
    misfits.length > 0 && `Earlier code could not be put back because the files changed since. Read it here and carry over what is right:\n${list(misfits)}`,
    section("Rules", list(codeRules(input.run.config.integrationTests === true))),
    lessonsFor(input.run, "coder"),
  );
}

export interface TestFixPromptInput extends FlowPromptInput {
  /** The weak tests the Critic named, with its advice. */
  weakTests: readonly { id: string; advice: string }[];
  /** They come from red final tests: the tests are wrong, the code is not. */
  testFault: boolean;
}

const weakTestRules: string[] = [
  "Change only the tests of the contract, so that each weak item turns red on the wrong code it names. The code is done and stays as it is.",
  "Never weaken a test to get it green: add the exact case the Critic describes.",
];
const wrongTestRules: string[] = [
  "Change only tests, their data and their runner, so that each item checks what the contract says. The code is done and stays as it is.",
  "Find the root cause in the test and fix it once, for every case it affects, also those that are not red yet. The expected result of a case stays unless it contradicts the contract; never skip a case, catch its error or accept more results to get it green.",
  "When you find that the code is wrong after all, change nothing and say so in `contractProblem`.",
];

const testFixRules: string[] = [
  "Do NOT compile, type check or run any test, and do not start servers or containers. ADE runs the tests again after your change.",
  "Never run git commands that change state (add, commit, stash, checkout, restore, reset, clean). Reading (status, diff, log) is fine.",
  "Scratch files, reports and test results go into `.artifacts/`, never beside the code.",
  'When a weak item cannot be fixed without a change to the code or to a file outside the contract, stop. In that case end your reply with <ade_code>{ "needFiles": ["path"], "contractProblem": "", "modelRemark": "" }</ade_code>.',
  "End with a short report: what changed and what is left.",
];

export function testFixPrompt(input: TestFixPromptInput): string {
  const { flow, weakTests, testFault } = input;
  return join(
    testFault
      ? `You correct the tests of flow ${flow.id}. The final tests of the job are red because these tests are wrong, not the code: change tests only.`
      : `You fix the tests of flow ${flow.id}. Its contract tests stay green with wrong code, so the Critic found them too weak. The code is done: change tests only.`,
    flowContext(input),
    section("Contract", contractText(flow)),
    !testFault &&
      flow.testFixes > 1 &&
      `This is fix ${flow.testFixes}: after the last one these items were still weak. Do not repeat it. Take the wrong code each item names, work out by hand what your test gives on it, and change the input or the assertion until that differs from the right result.`,
    section(testFault ? "Wrong tests" : "Weak items", list(weakTests.map(({ id, advice }) => `${id}: ${advice}`))),
    section("Test selectors", list(flow.contract?.tests.map(({ selector, covers }) => `${selector} covers ${covers.join(", ")}`) ?? [])),
    section("Rules", list([...(testFault ? wrongTestRules : weakTestRules), ...testFixRules])),
  );
}

export function setupPrompt(input: { cwd: string; setup: string; builds: readonly string[] }): string {
  return join(
    `Prepare the fresh worktree ${input.cwd} so that other agents can code in it.`,
    section("What to do", input.setup),
    section("These commands must be able to run afterwards", list(input.builds)),
    list([
      "Do only the preparation. Do not change, fix or format any source file, and do not commit.",
      "Change nothing outside the worktree except caches of the package manager. Never push.",
      "Do not run the tests.",
      "End with one line per step: done or not, and why.",
    ]),
  );
}

// ---------------------------------------------------------------------------
// Who has to fix it
// ---------------------------------------------------------------------------

const MAX_GOAL = 12_000;

const CASE_BLAME_RULES = [
  "The failures hold red cases (`ADE-CASE failed <id> <reason>`). For them:",
  "- Name them by id in `cases` of an entry, for example `\"cases\": [\"90\", \"157\"]`; `evidence` can then stay empty. Every red case needs a place: `cases` of one flow, or `open` with its id and your proof.",
  "- Group them by cause, not by message. Take one case of each group from its message to the line that produces it: the check in the product that refused, and the data or the user the runner sent. `reason` names both places as file:line, what was sent and what was expected.",
  "- That a commit touched the area is no proof. When a similar case passed, say what differs between the two.",
  "- A refusal of the product before the point a case checks (invalid data, a sum or date that does not fit, no approver, a missing record or user) is nearly always the runner's data: `\"fault\": \"test\"`, in the flow whose files hold that runner.",
].join("\n");

/** What the final tests find in the product may have no flow yet; without one it would stay red in every round. */
const newFlowRules = (goal: string): string =>
  [
    `- A bug of the product that no flow covers, when the goal below asks for product bugs to be fixed or for what the red cases check: an entry with the id "${NEW_FLOW}", with \`question\` (what the new flow has to answer, one sentence), \`reason\` (the cause as file:line, what is right, and which rule or case says so) and \`cases\`. That it was there before the job does not matter.`,
    "- One such entry per bug and per repository: a flow is tested with the tools of one repository.",
    "- It goes to `open` instead when the goal forbids the change or leaves it to a person, when it needs a decision nobody has made, or when only code shared with other products can fix it. Say which.",
    section("Goal of the job", goal.slice(0, MAX_GOAL)),
  ].join("\n");

const ASSIGN_OPENING = {
  tests: "Every flow of a job passed its own tests, but the final tests of the whole job failed. Find out which flow caused each failure.",
  note: "The person looked at the finished job and wants changes. Decide which flow each change belongs to.",
  directive:
    "The person directs a job that is still running. Every flow gets the direction for its next steps anyway. Decide which flows have a contract or code that goes against it now and must go back.",
} as const;

export function assignPrompt(input: {
  run: Pick<AdeRun, "directives" | "goal">;
  board: FlowBoard;
  plans: Plans;
  cwd: string;
  problems: string;
  /** Whether an entry may ask for a new flow (final tests only). */
  mayAdd?: boolean;
  /** `note`: a person asks for changes to the result; `directive`: to the running job; `tests`: the final tests failed. */
  kind: "note" | "directive" | "tests";
  /** Flows that passed since the last early unit run: the first ones to check. */
  suspects?: readonly string[];
}): string {
  const { run, board, plans, cwd, problems, kind, suspects, mayAdd } = input;
  const flows = board.flows.map((flow) => {
    const plan = plans.get(flow.id);
    const { answer, rules, files } = flow.contract ?? { answer: plan?.description ?? "", rules: [], files: plan?.files ?? [] };
    const details = kind === "directive" ? `\n${rules.map(({ id, text }) => `${id}: ${text}`).join("\n")}` : "";
    return `### ${flow.id} "${plan?.title}"${kind === "directive" ? ` (${flow.phase})` : ""}\nFiles: ${files.join(", ")}\n${answer}${details}`;
  });
  return join(
    ASSIGN_OPENING[kind],
    kind === "tests" ? directionsFor(run) : "",
    section(kind === "tests" ? "Failures" : "What the person wrote", problems),
    kind === "tests" && suspects && suspects.length > 0 ? section("Main suspects", `Check these flows first: ${suspects.join(", ")}.`) : "",
    section("Flows", flows.join("\n")),
    kind === "directive" ? section("Final commands", list(board.checks.final.map(({ name, argv }) => `${name}: ${argv.join(" ")}`))) : "",
    [
      `The code is in ${cwd}. Read the failing tests and the code; compare with the state before the job (git log, git diff). ${READ_ONLY}`,
      kind === "tests"
        ? "- `flows`: each flow that must work again, with `reason` (the cause), `evidence` and `root`. `evidence` is one whole line of Failures, copied exactly as it is there, without colours. `root` is true when this flow is the cause of that line. It goes back into its debate with your text, so make it complete. Name the flow that is wrong, not the one where it shows. Several flows may cite the same line, but only one of them is its root; a failure with several real causes cites a different line for each.\n- `fault`, optional: `\"fault\": \"test\"` in the entry when the code does what the contract says and the test is wrong: its data breaks another rule before the point it checks, it reads the wrong place of the screen, waits too short, or expects something the contract does not say. Name the flow whose files hold that test, and give the proof from the code in `reason`. ADE then has only the test corrected. Leave `fault` out when the code is wrong or you are not sure. Red cases of one cause are one entry; look at each red case before you say they share it."
        : "- `flows`: each flow that must work again, with the cause and the exact evidence (test name, message). It goes back into its debate with your text, so make it complete. Name the flow that is wrong, not the one where it shows.",
      ...(kind === "tests"
        ? ["- `open`: failures no flow caused and no flow has to fix, with your proof: they were there before the job, or the machine is the reason (port, container, network, memory). Say so only when you are sure. Each entry is one plain text: the failing test, then the proof."]
        : ["- `newFlow`: a change no flow covers, written as one question plus what is wanted. Otherwise empty.",
            kind === "directive"
              ? "- `run`: names of final commands, only when the person wants something run or tested now. ADE runs them at once and shows you the output; you run nothing.\n- `open`: what the person asked to know, in one to three short sentences with the cause; also one short sentence when no flow goes against the direction. A flow whose contract already fits stays out of `flows`, and so does every flow when they only want a run or a report."
              : "- `open`: what needs no change in the code, such as only running the final tests again."]),
    ].join("\n"),
    kind === "tests" && hasRedCases(problems) ? CASE_BLAME_RULES : "",
    mayAdd ? newFlowRules(run.goal) : "",
    `${LANGUAGE}\nReply with exactly one block:\n${json("ade_assign", {
      flows: [kind === "tests" ? { id: "L3", reason: "...", evidence: "...", root: true } : { id: "L3", reason: "..." }],
      open: [],
      newFlow: "",
      ...(kind === "directive" ? { run: [] } : {}),
    })}`,
  );
}
