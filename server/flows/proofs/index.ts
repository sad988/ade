/** Proves the properties of one contract with AnTT, and checks all proofs again at the end. */
import type { AdeRun } from "../../../shared/contracts";
import { type FormalProperty, type FormalState, formatTraceabilityTable } from "../../../shared/formal";
import {
  type AnttConfig,
  applyVerification,
  approvedPropertiesHash,
  ensureFormalProject,
  FORMAL_LIBRARY_NAME,
  type FormalVerification,
  finalKernelRecheck,
  initialPropertyStates,
  verifyFormalProject,
} from "../../formal";
import { runProcess } from "../../process-runner";
import { contractText } from "../prompts";
import { proverFixPrompt, proverPrompt } from "./prompts";

const MAX_CHECKS = 30;

export interface ProofHost {
  getRun: () => AdeRun;
  mutate: (fn: (run: AdeRun) => void) => void;
  log: (level: "info" | "warn", message: string) => void;
  config: (formal: FormalState | null) => Promise<{ cfg: AnttConfig; useCoreKernel: boolean }>;
  /** One turn of the agent that proves this flow. */
  prover: (flowId: string, label: string, prompt: (fresh: boolean) => string, signal: AbortSignal) => Promise<string>;
}

export async function newFormalState(host: ProofHost, root: string, properties: readonly FormalProperty[]): Promise<FormalState> {
  const { cfg } = await host.config(null);
  return {
    root,
    libraryName: FORMAL_LIBRARY_NAME,
    allowedAxioms: cfg.allowedAxioms,
    nativeExtensions: cfg.nativeExtensions,
    properties: initialPropertyStates(properties, FORMAL_LIBRARY_NAME),
    proofAttempts: 0,
    checks: [],
  };
}

const formalOf = (host: ProofHost, flowId: string): FormalState => {
  const formal = host.getRun().flows?.flows.find(({ id }) => id === flowId)?.formal;
  if (!formal) throw new Error(`Luồng ${flowId} không có tính chất nào để chứng minh.`);
  return formal;
};

function record(host: ProofHost, flowId: string, kind: "proof" | "final", result: FormalVerification, change?: (formal: FormalState) => void): void {
  const now = new Date().toISOString();
  host.mutate((run) => {
    const flow = run.flows?.flows.find(({ id }) => id === flowId);
    if (!flow?.formal) return;
    const formal = applyVerification(flow.formal, result);
    if (kind === "proof") {
      formal.proofAttempts += 1;
      if (result.ok && result.modelHash) {
        // Later checks compare the whole model with this one.
        formal.modelHash = result.modelHash;
        formal.modelLockedAt = now;
        formal.approvedHash = approvedPropertiesHash(formal.properties);
        formal.approvedAt = now;
      }
    }
    formal.checks = [
      ...formal.checks,
      {
        at: now,
        kind,
        ok: result.ok,
        outcome: result.outcome,
        ...(result.verdict ? { verdict: result.verdict } : {}),
        durationMs: result.durationMs,
        holes: result.holes,
        axioms: result.axioms,
        issues: result.issues.map((issue) => issue.slice(0, 2000)).slice(0, 20),
        freshCache: kind === "final",
      },
    ].slice(-MAX_CHECKS);
    change?.(formal);
    flow.formal = formal;
  });
}

/** Resolves with what AnTT still refuses; empty when everything is proved. */
export async function prove(host: ProofHost, flowId: string, signal: AbortSignal): Promise<string[]> {
  const run = host.getRun();
  const formal = formalOf(host, flowId);
  const { cfg } = await host.config(formal);
  const maxAttempts = run.config.verification?.maxProofAttempts ?? 3;
  const { created } = await ensureFormalProject(formal.root, formal.libraryName, cfg);
  if (created) host.log("info", `${flowId}: đã tạo dự án AnTT tại ${formal.root}.`);
  const probe = await runProcess(cfg.binary, ["--version"], { cwd: formal.root, timeoutMs: 30_000, signal });
  if (probe.outcome === "unavailable") {
    throw new Error(`Không chạy được AnTT (${probe.stderr.trim()}). Hãy đặt "AnTT binary path" trong cài đặt ADE.`);
  }

  let issues: string[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = formalOf(host, flowId);
    const flow = host.getRun().flows!.flows.find(({ id }) => id === flowId)!;
    const first = () =>
      proverPrompt({
        question: run.tasksPlan.find(({ id }) => id === flowId)?.description ?? run.goal,
        contract: contractText(flow),
        properties: current.properties,
        root: current.root,
        library: current.libraryName,
        allowedAxioms: current.allowedAxioms,
        nativeExtensions: current.nativeExtensions,
        maxAttempts,
      });
    const known = issues;
    const label = `${flowId} · Chứng minh (lần ${attempt}/${maxAttempts})`;
    await host.prover(
      flowId,
      label,
      (fresh) => [fresh || attempt === 1 ? first() : "", known.length > 0 ? proverFixPrompt({ attempt, maxAttempts, issues: known }) : ""].filter(Boolean).join("\n\n"),
      signal,
    );
    const { root, libraryName, properties } = formalOf(host, flowId);
    const result = await verifyFormalProject({ cfg, root, libraryName, properties, signal });
    if (signal.aborted) throw new Error("Run canceled.");
    record(host, flowId, "proof", result);
    host.log(result.ok ? "info" : "warn", `${label}: AnTT ${result.ok ? "chấp nhận" : `từ chối (${result.outcome}), còn ${result.issues.length} vấn đề`}.`);
    if (result.outcome === "unavailable") throw new Error(result.issues.join(" ") || "Không chạy được AnTT.");
    if (result.ok) return [];
    issues = result.issues.length > 0 ? result.issues : [`AnTT refused the model (${result.outcome}).`];
  }
  return issues;
}

/** Checks every proof again without a cache. Returns the section for the final gate. */
export async function recheckProofs(host: ProofHost, signal: AbortSignal): Promise<string> {
  const flows = host.getRun().flows?.flows.filter(({ formal }) => formal?.properties.length) ?? [];
  if (flows.length === 0) return "";
  const problems: string[] = [];
  let withKernel = false;
  for (const { id } of flows) {
    const { root, libraryName, properties, modelHash, approvedHash } = formalOf(host, id);
    const { cfg, useCoreKernel } = await host.config(formalOf(host, id));
    withKernel ||= useCoreKernel;
    try {
      const result = await finalKernelRecheck({ cfg, root, libraryName, properties, useCoreKernel, lockedModelHash: modelHash, signal });
      if (signal.aborted) throw new Error("Run canceled.");
      record(host, id, "final", result.verification, (formal) => {
        for (const property of formal.properties) {
          const check = result.perProperty[property.id];
          if (!check) continue;
          property.kernelRecheck = check.kernel;
          if (check.standalonePrint) property.standalonePrint = check.standalonePrint;
          if (check.kernelOutput) property.kernelOutput = check.kernelOutput;
          if (check.error && check.kernel === "failed") property.lastError = check.error.slice(0, 1000);
          if (!result.ok && property.status === "proved" && check.kernel === "failed") property.status = "failed";
        }
      });
      if (approvedHash && approvedHash !== approvedPropertiesHash(properties)) problems.push(`${id}: danh sách tính chất khác với lúc khoá contract.`);
      else if (!result.ok) problems.push(`${id}: ${result.verification.issues[0] ?? "kernel không chấp nhận chứng minh"}`);
    } catch (error) {
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`${id}: không kiểm lại được (${message})`);
      host.mutate((run) => {
        // Not checked is not proved: a person has to look at it.
        for (const property of run.flows?.flows.find((flow) => flow.id === id)?.formal?.properties ?? []) property.status = "failed";
      });
    }
  }
  const formal = host.getRun().formal;
  return [
    "## Kiểm chứng AnTT",
    problems.length === 0
      ? `Mọi chứng minh đã được kiểm lại từ cache trống${withKernel ? " và bởi kernel đã chứng minh" : ""}.`
      : `⚠ Kiểm lại chứng minh có vấn đề:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    formal ? formatTraceabilityTable(formal) : "",
    "Chứng minh nói về mô hình của quy tắc. Test contract kiểm tra cùng các tính chất đó trên code thật.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The proofs of all flows as one list, for the screens and the final decision. */
export function mergedFormal(run: AdeRun): FormalState | null {
  const parts = run.flows?.flows.flatMap(({ id, formal }) => (formal?.properties.length ? [{ id, formal }] : [])) ?? [];
  const first = parts[0]?.formal;
  if (!first) return null;
  return {
    ...first,
    properties: parts.flatMap(({ id, formal }) => formal.properties.map((property) => ({ ...property, id: `${id}/${property.id}` }))),
    proofAttempts: parts.reduce((sum, { formal }) => sum + formal.proofAttempts, 0),
    checks: parts.flatMap(({ formal }) => formal.checks).sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_CHECKS),
  };
}
