import { describe, expect, it } from "vitest";
import {
  forumRoleTone,
  forumVerdictTone,
  layoutThreadPosts,
  pickDefaultThreadId,
  sortThreads,
  summarizeThreads,
} from "../client/lib/forum-helpers";
import type { ForumPost, ForumThread } from "../shared/forum";

function thread(id: string, kind: ForumThread["kind"], taskId?: string, createdAt = "2026-12-18T00:00:00Z"): ForumThread {
  return { id, kind, ...(taskId ? { taskId } : {}), title: id, status: "open", createdAt, updatedAt: createdAt };
}

function post(id: string, threadId: string, createdAt: string, extra: Partial<ForumPost> = {}): ForumPost {
  return {
    id,
    threadId,
    authorRole: "executor",
    agentId: null,
    kind: "progress",
    status: "completed",
    summary: id,
    body: id,
    createdAt,
    ...extra,
  };
}

describe("forum client helpers (REQ-6)", () => {
  it("sorts threads debate → tasks in plan order → general", () => {
    const sorted = sortThreads(
      [thread("g", "general"), thread("tb", "task", "b"), thread("d", "debate"), thread("ta", "task", "a")],
      ["a", "b"],
    );
    expect(sorted.map((t) => t.id)).toEqual(["d", "ta", "tb", "g"]);
  });

  it("lays out posts chronologically with single-level reply indentation", () => {
    const posts = [
      post("p2", "t", "2026-12-18T00:00:02Z", { parentId: "p1" }),
      post("p1", "t", "2026-12-18T00:00:01Z"),
      post("p3", "t", "2026-12-18T00:00:03Z", { parentId: "missing" }),
      post("other", "x", "2026-12-18T00:00:00Z"),
    ];
    const laid = layoutThreadPosts(posts, "t");
    expect(laid.map((l) => [l.post.id, l.depth])).toEqual([
      ["p1", 0],
      ["p2", 1],
      ["p3", 0],
    ]);
    expect(laid[1]!.parent?.id).toBe("p1");
  });

  it("summarizes threads with part progress, open issues and live posts", () => {
    const summaries = summarizeThreads({
      tasksPlan: [],
      executions: [
        {
          taskId: "a",
          title: "A",
          description: "",
          targetCwd: "/r",
          isWorktree: false,
          status: "executing",
          reviewCycles: 0,
          partsTotal: 3,
          partsCompleted: 1,
          openIssues: 2,
          updatedAt: "2026-12-18T00:00:00Z",
        },
      ],
      forum: {
        threads: [thread("d", "debate"), thread("ta", "task", "a")],
        posts: [
          post("p1", "d", "2026-12-18T00:00:01Z"),
          post("p2", "ta", "2026-12-18T00:00:02Z", { status: "running" }),
        ],
      },
    });
    const task = summaries.find((s) => s.thread.id === "ta")!;
    expect(task.partsTotal).toBe(3);
    expect(task.partsCompleted).toBe(1);
    expect(task.openIssues).toBe(2);
    expect(task.runningCount).toBe(1);
    expect(pickDefaultThreadId(summaries)).toBe("ta");
  });

  it("handles empty forums and maps tones", () => {
    expect(summarizeThreads({ tasksPlan: [], executions: [], forum: { threads: [], posts: [] } })).toEqual([]);
    expect(pickDefaultThreadId([])).toBeUndefined();
    expect(forumVerdictTone("APPROVED")).toBe("success");
    expect(forumVerdictTone("CHANGES_REQUESTED")).toBe("warning");
    expect(forumVerdictTone("ERROR")).toBe("danger");
    expect(forumRoleTone("human")).toBe("neutral");
  });
});
