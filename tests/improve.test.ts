import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codePrompt, draftPrompt } from "../server/flows/prompts";
import { newFlow } from "../server/flows/runner";
import { readerMay } from "../server/hooks";
import { Improver, type ImproverDeps } from "../server/improve/improver";
import { judgeLesson, measureJob, projectOf } from "../server/improve/measure";
import { followUpPrompt, freeMetrics, lessonProblem, MAX_LESSON, readFinding, readingPrompt } from "../server/improve/reading";
import { ImproveStore } from "../server/improve/store";
import type { AdeRun } from "../shared/contracts";
import { FlowBoardSchema, type FlowState } from "../shared/flows";
import { ImproveStateSchema, type JobMeasure, type Lesson, projectCode } from "../shared/improve";
import { adeSettingsSchema } from "../shared/settings";
import { adeChangeText, changeText, lessonText, metricText } from "../client/lib/improve-helpers";
import { block } from "./support/fake-job";
import { jobEngine, waitUntil } from "./support/job-engine";

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const back = (why: string, counts = true) => ({ at: at(0), why, counts });

function flow(id: string, changes: Partial<FlowState> = {}): FlowState {
  return { ...newFlow(id, at(0)), version: 1, ...changes };
}

function job(id: string, flows: FlowState[], changes: Partial<AdeRun> = {}): AdeRun {
  return {
    id,
    title: `Job ${id}`,
    goal: "g",
    status: "completed",
    updatedAt: at(100),
    targets: [{ workspaceId: "w", cwd: "/p", name: "main", projectName: "Kho hàng", isGit: true }],
    tasksPlan: flows.map((f) => ({ id: f.id, title: `Flow ${f.id}` })),
    flows: FlowBoardSchema.parse({ checks: { groups: [], final: [] }, flows }),
    ...changes,
  } as unknown as AdeRun;
}

const measure = (runId: string, weak: number, extra: Partial<JobMeasure> = {}): JobMeasure => ({
  runId,
  title: runId,
  project: "P",
  at: at(0),
  flows: 10,
  sums: { minutes: 100, weak_tests: weak, contract_returns: 0, final_failures: 0 },
  returns: weak,
  lessons: [],
  ...extra,
});

const lesson = (changes: Partial<Lesson> = {}): Lesson => ({
  id: "B1",
  role: "coder",
  metric: "weak_tests",
  text: "Test every boundary.",
  note: "Test mọi biên.",
  runId: "r0",
  project: "P",
  at: at(0),
  baseline: { value: 0.5, jobs: 5, flows: 50, finalFailures: 0 },
  status: "trial",
  ...changes,
});

describe("measuring a job", () => {
  it("counts work, not waiting for the person, the final tests or a stopped machine", () => {
    const history = [
      { at: at(0), text: "Bắt đầu code." },
      { at: at(10), text: "Cần bạn trả lời để đi tiếp." },
      { at: at(200), text: "Đã nhận câu trả lời, quay lại tranh luận." },
      { at: at(205), text: "Test contract đạt. Đợi test cuối." },
      { at: at(400), text: "Test cuối lỗi: quay về tranh luận (lần 1)." },
      { at: at(1000), text: "Bắt đầu code." },
    ];
    // 10 and 5 minutes of work, and the ten hours after the last send-back count as one long step.
    expect(measureJob(job("r1", [flow("L1", { history })]), "P")?.sums.minutes).toBe(75);
  });

  it("sorts send-backs by their cause and leaves out those the flow is not to blame for", () => {
    const flows = [
      flow("L1", { weakCaught: 3, sendBacks: [back("Test yếu"), back("Contract trái với luồng khác"), back("Test cuối lỗi")] }),
      flow("L2", { sendBacks: [back("Contract không làm được như đã viết"), back("Bạn chỉ đạo", false)] }),
      flow("L3", { version: 0 }),
    ];
    const run = job("r1", flows, { lessons: [{ id: "B1", role: "coder", text: "x" }] });
    expect(measureJob(run, "P")).toMatchObject({ flows: 2, returns: 4, lessons: ["B1"], sums: { weak_tests: 1, contract_returns: 2, final_failures: 1 } });
  });

  it("has no numbers for a job that never locked a contract", () => {
    expect(measureJob(job("r1", [flow("L1", { version: 0 })]), "P")).toBeUndefined();
  });

  it("names a project by its own code, else by its name", () => {
    const run = job("r1", []);
    expect(projectOf(run, [])).toBe("KHOHANG");
    expect(projectOf(run, [{ projectName: "Kho hàng", code: "KHO" }])).toBe("KHO");
    expect([projectCode("Đơn vị"), projectCode("TCI_PE"), projectCode("--- !"), projectCode("a very long project name")]).toEqual(["DONVI", "TCI_PE", "---", "AVERYLONGP"]);
    expect(projectCode("!?")).toBe("DUAN");
  });
});

describe("judging a lesson", () => {
  const withLesson = (weak: number, extra: Partial<JobMeasure> = {}) => measure("r", weak, { lessons: ["B1"], ...extra });

  it("waits for enough jobs, then keeps what helped and removes what did not", () => {
    expect(judgeLesson(lesson(), [measure("old", 9)]).status).toBe("trial");
    expect(judgeLesson(lesson(), [withLesson(3), withLesson(3)])).toMatchObject({ status: "trial", after: { value: 0.3, jobs: 2, flows: 20 } });
    expect(judgeLesson(lesson(), [withLesson(3), withLesson(4), withLesson(4)]).status).toBe("kept");
    expect(judgeLesson(lesson(), [withLesson(5), withLesson(5), withLesson(5)]).status).toBe("removed");
  });

  it("removes early what makes the number much worse", () => {
    expect(judgeLesson(lesson(), [withLesson(8)]).status).toBe("removed");
    expect(judgeLesson(lesson(), [withLesson(8, { flows: 9 })]).status).toBe("trial");
  });

  it("removes a lesson that saves work but lets more mistakes through to the final tests", () => {
    const sums = { minutes: 10, weak_tests: 0, contract_returns: 0, final_failures: 2 };
    expect(judgeLesson(lesson(), [withLesson(0, { sums })])).toMatchObject({ status: "removed", reason: "Gỡ vì test cuối lỗi nhiều hơn trước." });
  });
});

describe("the reading agent", () => {
  const state = ImproveStateSchema.parse({ measures: [measure("r1", 5), measure("r2", 5)] });

  it("may test one lesson per number, only where there is room and data", () => {
    expect(freeMetrics(state)).toEqual(["minutes", "weak_tests"]);
    expect(freeMetrics({ ...state, lessons: [lesson()] })).toEqual(["minutes"]);
    expect(freeMetrics({ ...state, measures: [measure("r1", 5, { flows: 9 })] })).toEqual([]);
    const full = Array.from({ length: 10 }, (_, i) => lesson({ id: `B${i}`, status: "kept" }));
    expect(freeMetrics({ ...state, lessons: full })).toEqual([]);
  });

  it("is told the numbers, the lessons so far, the noted weaknesses and where the records are", () => {
    const run = job("r9", [flow("L1", { sendBacks: [back("Test yếu")], weakSeen: [{ id: "R1", advice: "boundary missing" }] })]);
    const prompt = readingPrompt({
      run,
      runFile: "/runs/r9.json",
      state: { ...state, lessons: [lesson({ status: "removed", reason: "no use" })], changes: [{ id: "C1", title: "Slow", problem: "p", goal: "g", evidence: ["r1"], at: at(0) }] },
    });
    for (const text of ["/runs/r9.json", "Test yếu", "boundary missing", "B1 (coder, weak_tests, removed)", "[no use]", "C1 (1 jobs) Slow", "weak_tests 0.50"]) expect(prompt).toContain(text);
  });

  it("refuses lessons that are long, repeated, tied to a machine or a project", () => {
    const good = { role: "coder", metric: "weak_tests", text: "Test both sides of every boundary.", note: "n" } as const;
    expect(lessonProblem(good, state, ["TCI_PE", "app"])).toBeNull();
    expect(lessonProblem({ ...good, text: "Check the app and ade as usual." }, state, ["app", "ade"])).toBeNull();
    expect(lessonProblem({ ...good, text: "x".repeat(MAX_LESSON + 1) }, state, [])).toContain("dài");
    expect(lessonProblem({ ...good, text: "In tci_pe use Oracle." }, state, ["TCI_PE"])).toContain("dự án");
    expect(lessonProblem({ ...good, text: "Read /home/a/b first." }, state, [])).toContain("đường dẫn");
    expect(lessonProblem({ ...good, metric: "final_failures" }, state, [])).toContain("chỉ số");
    expect(lessonProblem(good, { ...state, lessons: [lesson({ text: good.text, status: "removed" })] }, [])).toContain("đã có");
  });

  it("may read ADE and the records of the jobs, and nothing else", () => {
    const may = (request: object) => readerMay({ id: "p", kind: "tool", name: "x", ...request } as never, ["/ade", "/runs"], "/ade");
    expect(may({ detail: { type: "read", filePath: "/runs/r1.json" } })).toBe(true);
    expect(may({ detail: { type: "read", filePath: "server/store.ts" } })).toBe(true);
    expect(may({ detail: { type: "read", filePath: "/home/x/.ssh/id" } })).toBe(false);
    expect(may({ detail: { type: "search", query: "q" }, input: { path: "/etc" } })).toBe(false);
    expect(may({ detail: { type: "edit", filePath: "/ade/a.ts" } })).toBe(false);
    expect(may({ detail: { type: "shell", command: "ls", cwd: "/ade" } })).toBe(false);
    expect(may({ kind: "plan" })).toBe(false);
  });

  it("answers in one block", () => {
    expect(readFinding(block("ade_improve", { summary: "s", lesson: null, change: null })).summary).toBe("s");
    expect(() => readFinding("no block")).toThrow("sai mẫu");
    expect(() => readFinding(" ")).toThrow("chưa trả lời");
    expect(followUpPrompt(block("ade_improve", { summary: "s" }))).toBeNull();
    expect(followUpPrompt("")).toContain("without the <ade_improve> block");
    expect(followUpPrompt(block("ade_improve", { lesson: null }))).toContain("cannot be used: summary");
  });
});

describe("lessons in the prompts", () => {
  it("reach only their role", () => {
    const own = flow("L1");
    const run = job("r1", [own], {
      docsContextSummary: "",
      config: {},
      lessons: [
        { id: "B1", role: "coder", text: "CODER LESSON" },
        { id: "B2", role: "proposer", text: "PROPOSER LESSON" },
      ],
    } as unknown as Partial<AdeRun>);
    const plans = new Map([["L1", { id: "L1", title: "t", description: "d", targetCwd: "/p", acceptanceCriteria: [], dependsOn: [] }]]) as never;
    const input = { run, board: run.flows!, plans, flow: own, cwd: "/p" };
    const draft = draftPrompt({ ...input, formal: false });
    const code = codePrompt({ ...input, properties: [], minorConcerns: [], misfits: [], hasEarlierCode: false });
    expect([draft.includes("PROPOSER LESSON"), draft.includes("CODER LESSON")]).toEqual([true, false]);
    expect([code.includes("PROPOSER LESSON"), code.includes("CODER LESSON")]).toEqual([false, true]);
    expect(draftPrompt({ ...input, run: { ...run, lessons: [] }, formal: false })).not.toContain("Learned from earlier jobs");
  });
});

describe("the improver", () => {
  const dirs: string[] = [];
  const stores: ImproveStore[] = [];
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store.flush()));
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function world(options: { reply?: () => string; runs?: AdeRun[]; auto?: boolean; mode?: string; git?: (args: readonly string[]) => string } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ade-improve-"));
    dirs.push(dir);
    await writeFile(path.join(dir, "paseo-plugin.json"), '{ "id": "ade" }', "utf8");
    const runs = options.runs ?? [];
    const store = new ImproveStore(path.join(dir, "improve.json"));
    stores.push(store);
    await store.init();
    const prompts: string[] = [];
    const created: Record<string, unknown>[] = [];
    const submitted: { title?: string; goal: string; projectPath?: string; source: string }[] = [];
    const agent = {
      id: "reader",
      run: async (prompt: string) => {
        prompts.push(prompt);
        return { status: "idle", final: null, error: null, lastMessage: options.reply?.() ?? block("ade_improve", { summary: "Không có gì chung" }) };
      },
      timeline: { refetch: async () => ({ entries: [] }) },
      archive: async () => {},
    };
    const provider = { provider: "fake", enabled: true, status: "ready", label: "F", models: [{ provider: "fake", id: "m", label: "M", isDefault: true }], modes: [{ id: options.mode ?? "plan" }] };
    const deps = {
      paseo: {
        providers: { waitForReady: async () => ({ entries: [provider] }), snapshot: async () => ({ entries: [provider] }), listModels: async () => ({ models: [] }) },
        projects: { list: async () => ({ projects: [{ projectRootPath: "/nowhere" }, { projectRootPath: dir }] }) },
        agents: {
          create: async (input: Record<string, unknown>) => {
            created.push(input);
            return agent;
          },
        },
      },
      runs: { get: (id: string) => runs.find((run) => run.id === id) ?? null, listRuns: () => runs, runFilePath: (id: string) => `/runs/${id}.json`, flush: async () => {} },
      store,
      settings: { read: async () => ({ status: "ready", values: adeSettingsSchema.parse({ autoImprove: options.auto ?? true }) }) },
      exec: async (_cmd: string, args: readonly string[]) => ({ stdout: options.git?.(args) ?? "", stderr: "" }),
      projects: () => [],
      submitJob: async (input: (typeof submitted)[number]) => {
        submitted.push(input);
        const run = job(`own-${submitted.length}`, [], { status: "queued", intake: { source: "self_improvement" } } as unknown as Partial<AdeRun>);
        runs.push(run);
        return { run };
      },
      isExhausted: () => false,
    };
    return { dir, store, runs, prompts, created, submitted, improver: new Improver(deps as unknown as ImproverDeps) };
  }

  const flows = (count: number, changes: Partial<FlowState> = {}) => Array.from({ length: count }, (_, i) => flow(`L${i}`, changes));
  const rough = (id: string) => job(id, flows(10, { weakCaught: 1, sendBacks: [back("Test yếu")] }));
  const findLesson = () => block("ade_improve", { summary: "Test thiếu biên", lesson: { role: "coder", metric: "weak_tests", text: "Test both sides of every boundary.", note: "Test hai phía của mọi biên." } });

  it("reads a rough job and gives its lesson to the next one", async () => {
    const w = await world({ runs: [rough("r1")], reply: findLesson });
    await w.improver.jobFinished("r1");
    expect(w.created).toEqual([expect.objectContaining({ cwd: w.dir, background: true, config: { provider: "fake/m", modeId: "plan" }, metadata: { "ade.role": "improver" } })]);
    expect(await w.improver.lessonsForNewJob()).toEqual([{ id: "B1", role: "coder", text: "Test both sides of every boundary." }]);
    expect(w.store.get().lessons[0]).toMatchObject({ status: "trial", project: "KHOHANG", baseline: { value: 1, jobs: 1, flows: 10 } });
    expect(w.store.get().reviews).toEqual([expect.objectContaining({ runId: "r1", status: "done", text: "Test thiếu biên" })]);
    await w.improver.jobFinished("r1");
    expect(w.prompts).toHaveLength(1);
  });

  it("takes a lesson back when the next jobs get no better, and when the person says so", async () => {
    const w = await world({ runs: [rough("r1")], reply: findLesson });
    await w.improver.jobFinished("r1");
    for (const id of ["r2", "r3", "r4"]) {
      w.runs.push({ ...rough(id), lessons: [{ id: "B1", role: "coder", text: "x" }] });
      await w.improver.jobFinished(id);
    }
    expect(w.store.get().lessons[0]).toMatchObject({ status: "removed", after: { value: 1, jobs: 3 } });
    expect(await w.improver.lessonsForNewJob()).toEqual([]);
    w.store.mutate((state) => state.lessons.push(lesson({ id: "B7", status: "kept" })));
    w.improver.removeLesson("B7");
    expect(w.improver.view().lessons.map(({ id, status }) => [id, status])).toEqual([["B7", "removed"], ["B1", "removed"]]);
  });

  it("does not read a smooth job or a job on ADE's own code, and does nothing when switched off", async () => {
    const own = { ...rough("r2"), intake: { source: "self_improvement" } } as unknown as AdeRun;
    const w = await world({ runs: [job("r1", flows(3)), own] });
    await w.improver.jobFinished("r1");
    await w.improver.jobFinished("r2");
    expect(w.prompts).toEqual([]);
    expect(w.store.get().reviews.map(({ status }) => status)).toEqual(["skipped", "skipped"]);
    const off = await world({ runs: [rough("r1")], auto: false });
    off.store.mutate((state) => state.lessons.push(lesson()));
    await off.improver.jobFinished("r1");
    expect([off.prompts, off.store.get().reviews, off.store.get().measures.length, await off.improver.lessonsForNewJob()]).toEqual([[], [], 1, []]);
  });

  it("changes its own code only after two jobs show the same weakness, one job at a time", async () => {
    const change = (same: string) => ({ same, title: "Soi test lặp", problem: "p", goal: "Repair the loop", evidence: ["unknown"] });
    let same = "";
    const w = await world({ runs: [rough("r1"), rough("r2"), rough("r3")], reply: () => block("ade_improve", { summary: "s", change: change(same) }) });
    await w.improver.jobFinished("r1");
    expect(w.store.get().changes[0]).toMatchObject({ id: "C1", evidence: ["r1"] });
    expect(w.submitted).toEqual([]);
    same = "C1";
    await w.improver.jobFinished("r2");
    expect(w.submitted).toEqual([expect.objectContaining({ projectPath: w.dir, source: "self_improvement", title: "Soi test lặp", goal: expect.stringContaining("Seen in the ADE jobs r1, r2") })]);
    expect(w.store.get().changes[0]?.jobId).toBe("own-1");
    w.store.mutate((state) => state.changes.push({ id: "C2", title: "t", problem: "p", goal: "g", evidence: ["r1", "r2"], at: at(0) }));
    await w.improver.jobFinished("r3");
    expect(w.submitted).toHaveLength(1);
  });

  it("starts no further change while three finished ones wait to be merged", async () => {
    const done = [1, 2, 3].map((n) => job(`d${n}`, [], { intake: { source: "self_improvement" }, delivery: [{ cwd: "/w", commitSha: `sha${n}` }] } as unknown as Partial<AdeRun>));
    const due = (w: Awaited<ReturnType<typeof world>>) => w.store.mutate((state) => state.changes.push({ id: "C1", title: "t", problem: "p", goal: "g", evidence: ["r1", "r2"], at: at(0) }));
    const notMerged = (args: readonly string[]) => {
      if (args[0] === "merge-base") throw new Error("not an ancestor");
      return "refs/heads/x";
    };
    const waiting = await world({ runs: [...done], git: notMerged });
    due(waiting);
    await waiting.improver.start();
    expect(waiting.submitted).toEqual([]);
    const merged = await world({ runs: [...done], git: () => "refs/heads/x" });
    due(merged);
    await merged.improver.start();
    expect(merged.submitted).toHaveLength(1);
  });

  it("counts older jobs without reading them, goes on after a stop and gives up after three failures", async () => {
    const w = await world({ runs: [rough("r1"), rough("r2")], reply: () => "nonsense" });
    w.store.mutate((state) => state.reviews.push({ runId: "r2", title: "t", project: "P", at: at(0), status: "reading", tries: 0, text: "" }));
    await w.improver.start();
    expect(w.store.get().measures.map(({ runId }) => runId)).toEqual(["r1", "r2"]);
    expect(w.store.get().reviews).toEqual([expect.objectContaining({ runId: "r2", status: "waiting", tries: 1 })]);
    await w.improver.start();
    await w.improver.start();
    expect(w.store.get().reviews[0]).toMatchObject({ status: "failed", tries: 3 });
    expect(w.created).toHaveLength(3);
    expect(w.prompts).toHaveLength(15);
  });

  it("tells an agent whose turn a refusal ended to go on in the same session", async () => {
    const replies = ["", "", block("ade_improve", { summary: "Đọc xong" })];
    const w = await world({ runs: [rough("r1")], reply: () => replies.shift() ?? "" });
    await w.improver.jobFinished("r1");
    expect(w.created).toHaveLength(1);
    expect(w.prompts).toHaveLength(3);
    expect(w.prompts[1]).toContain("Go on where you stopped");
    expect(w.store.get().reviews[0]).toMatchObject({ status: "done", text: "Đọc xong", tries: 1 });
  });

  it("never reads with a model that could write", async () => {
    const w = await world({ runs: [rough("r1")], mode: "auto" });
    await w.improver.jobFinished("r1");
    expect(w.created).toEqual([]);
    expect(w.store.get().reviews[0]?.text).toContain("chỉ đọc");
  });

  it("keeps a file it cannot read", async () => {
    const w = await world();
    const file = path.join(w.dir, "broken.json");
    await writeFile(file, "{ broken", "utf8");
    const store = new ImproveStore(file);
    await store.init();
    store.mutate((state) => state.measures.push(measure("r1", 1)));
    await store.flush();
    expect(await readFile(file, "utf8")).toBe("{ broken");
  });
});

describe("the engine", () => {
  it("gives a job the lessons in use, keeps them on the job and reads it at the end", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ade-improve-"));
    const improvements = new ImproveStore(path.join(dir, "improve.json"));
    improvements.mutate((state) => state.lessons.push(lesson({ text: "CODER LESSON" })));
    let weak = true;
    const w = await jobEngine({
      improvements,
      onStep: ({ step, prompt }) => {
        if (step !== "test-review" || !weak) return undefined;
        weak = false;
        return block("ade_test_review", { checks: [...prompt.matchAll(/^- (\S+) \(rule\):/gm)].map(([, id]) => ({ id, red: false, gap: "g", fix: "f" })) });
      },
    });
    try {
      await writeFile(path.join(w.appDir, "paseo-plugin.json"), '{ "id": "ade" }', "utf8");
      const id = await w.start();
      const run = await w.settled(id);
      expect(run.lessons).toEqual([{ id: "B1", role: "coder", text: "CODER LESSON" }]);
      expect(w.turns.find(({ step }) => step === "code")?.prompt).toContain("CODER LESSON");
      await waitUntil(() => improvements.get().reviews.find(({ status }) => status === "done"), "the job to be read");
      expect(improvements.get().measures).toEqual([expect.objectContaining({ runId: id, lessons: ["B1"], flows: 1 })]);
      expect(w.turns.at(-1)?.prompt).toContain(w.store.runFilePath(id));
    } finally {
      await w.close();
      await improvements.flush();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("texts of the screen", () => {
  it("say what changed, for people", () => {
    expect(changeText(0.3, 0.6)).toEqual({ text: "giảm 50%", better: true });
    expect(changeText(3, 2)).toEqual({ text: "tăng 50%", better: false });
    expect(changeText(1, null).better).toBeNull();
    expect([metricText("weak_tests", 0.456), metricText("minutes", 20.4), metricText("final_failures", 0.125)]).toEqual(["46%", "20", "0,13"]);
    expect(lessonText(lesson({ after: { value: 0.3, jobs: 2, flows: 20 } }))).toContain("50% → 30% sau 2 job");
    const change = { id: "C1", title: "t", problem: "p", goal: "g", evidence: ["r1"], at: at(0) };
    expect(adeChangeText(change)).toContain("Mới thấy ở 1 job");
    expect(adeChangeText({ ...change, evidence: ["r1", "r2"], jobId: "j", jobStatus: "completed" })).toContain("chờ bạn gộp nhánh");
  });
});
