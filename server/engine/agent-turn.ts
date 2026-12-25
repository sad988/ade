import type { PaseoAgentHandle, PaseoAgentRunResult } from "@getpaseo/client";
import { detectQuotaExhaustion, QuotaExhaustedError } from "../provider-fallback";

/** One wait slice for an agent turn; an agent still running after it keeps its turn. */
const AGENT_TURN_TIMEOUT_MS = 10 * 60_000;
/** Longest a single turn may keep running before it counts as timed out. */
const MAX_AGENT_TURN_MS = 60 * 60_000;
const MAX_TURN_ATTEMPTS = 3;
const TURN_RETRY_DELAY_MS = 2_000;

/** Run `fn`, retrying failures with linear backoff (abort-aware). */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts: number; delayMs: number; signal: AbortSignal; onRetry?: (attempt: number, message: string) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (opts.signal.aborted || attempt >= opts.attempts) throw error;
      opts.onRetry?.(attempt, error instanceof Error ? error.message : String(error));
      await sleepWithAbort(opts.delayMs * attempt, opts.signal);
    }
  }
}

async function extractAssistantText(
  agent: PaseoAgentHandle,
  result: PaseoAgentRunResult,
): Promise<string> {
  if (result.lastMessage && result.lastMessage.trim()) {
    return result.lastMessage.trim();
  }
  try {
    const page = await agent.timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const texts: string[] = [];
    for (const entry of page.entries) {
      if (entry.item.type === "assistant_message" && entry.item.text.trim()) {
        texts.push(entry.item.text.trim());
      }
    }
    return texts.join("\n\n").trim();
  } catch {
    return "";
  }
}

export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runTurnWithPermissionWait(
  agent: PaseoAgentHandle,
  prompt: string,
  signal: AbortSignal,
  onPermissionPause: () => void,
  onRetry?: (attempt: number, maxAttempts: number, error: string) => void,
  /** Treat detected quota exhaustion as an ordinary retryable failure (pre-fallback behaviour). */
  quotaAsOrdinaryError = false,
): Promise<{ text: string; result: PaseoAgentRunResult }> {
  for (let attempt = 1; attempt <= MAX_TURN_ATTEMPTS; attempt += 1) {
    if (signal.aborted) {
      throw new Error("Run canceled.");
    }
    try {
      let result = await agent.run(prompt, { timeoutMs: AGENT_TURN_TIMEOUT_MS });
      let waitedMs = AGENT_TURN_TIMEOUT_MS;
      for (;;) {
        while (result.status === "permission" && !signal.aborted) {
          onPermissionPause();
          await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              unsub();
              signal.removeEventListener("abort", done);
              resolve();
            };
            const unsub = agent.subscribe((update) => {
              if (update.kind === "remove") {
                done();
                return;
              }
              if (
                update.agent.pendingPermissions.length === 0 &&
                update.agent.status !== "running"
              ) {
                done();
              }
            });
            const timer = setTimeout(done, 5000);
            signal.addEventListener("abort", done, { once: true });
          });

          if (signal.aborted) break;
          const refreshed = await agent.refresh().catch(() => null);
          if (refreshed && refreshed.agent.status === "idle" && refreshed.agent.pendingPermissions.length === 0) {
            const text = await extractAssistantText(agent, result);
            const quota = detectQuotaExhaustion({ status: "idle", text });
            if (quota) throw new QuotaExhaustedError("Provider quota exhausted.", quota, text);
            return { text, result: { ...result, status: "idle" } };
          }
          result = await agent.waitForFinish(AGENT_TURN_TIMEOUT_MS);
        }

        if (signal.aborted) {
          throw new Error("Run canceled.");
        }

        if (result.status !== "timeout") break;
        // The wait ran out, not necessarily the turn: long builds and test suites take more than
        // one slice. Sending the prompt again would interrupt that work, so keep waiting while
        // the agent is alive (idle = it finished just now) and only then give up.
        const snapshot = await agent.refresh().catch(() => null);
        const status = snapshot?.agent.status;
        if ((status !== "running" && status !== "idle") || waitedMs >= MAX_AGENT_TURN_MS) {
          throw new Error("Agent turn timed out.");
        }
        waitedMs += AGENT_TURN_TIMEOUT_MS;
        result = await agent.waitForFinish(AGENT_TURN_TIMEOUT_MS);
      }
      if (result.status === "error") {
        const quota = detectQuotaExhaustion({ status: "error", error: result.error ?? "" });
        if (quota) throw new QuotaExhaustedError(result.error ?? "Provider quota exhausted.", quota);
        throw new Error(result.error ?? "Agent turn failed.");
      }
      const text = await extractAssistantText(agent, result);
      const quota = detectQuotaExhaustion({ status: result.status, text });
      if (quota) throw new QuotaExhaustedError("Provider quota exhausted.", quota, text);
      return { text, result };
    } catch (error) {
      // Quota exhaustion is not a transient failure: it escapes the retry budget so the
      // fallback wrapper can switch models instead of retrying the same exhausted one.
      // When the wrapper asks for the legacy behaviour it is retried like any other error.
      if (error instanceof QuotaExhaustedError && !quotaAsOrdinaryError) throw error;
      if (signal.aborted || attempt >= MAX_TURN_ATTEMPTS) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      onRetry?.(attempt, MAX_TURN_ATTEMPTS, message);
      await sleepWithAbort(TURN_RETRY_DELAY_MS * attempt, signal);
    }
  }
  throw new Error("Agent turn failed.");
}

const isWorking = (status: string | undefined): boolean => status === "running" || status === "initializing";

/**
 * Ends a turn that outlived its caller (ADE restarted, or gave up waiting), so nobody else edits the
 * workspace. "gone": the agent cannot be used any more. An agent that is not working stays as it is.
 */
export async function stopLeftoverTurn(agent: PaseoAgentHandle): Promise<"idle" | "stopped" | "gone"> {
  try {
    const now = await agent.refresh();
    if (now?.agent.archivedAt) return "gone";
    if (!isWorking(now?.agent.status)) return "idle";
    // Interrupts the turn and keeps the conversation.
    const after = await agent.reload();
    if (after && !isWorking(after.agent.status)) return "stopped";
  } catch {
    // Unknown state: archive it below.
  }
  await agent.archive();
  return "gone";
}
