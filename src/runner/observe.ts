import { consumeGrant, type ExecutionGrant } from "../policy/plan.js";
import { EvidenceStore } from "../evidence/store.js";
import { LegacyProtocolAdapter } from "../protocol/legacy.js";
import { InputError, PROTOCOL_VERSION, RunStopped, VERSION, type EvidenceEvent, type RunResult } from "../model.js";
import { ObservedStdioTransport } from "./stdio.js";
import { standaloneBudget, type UnitBudget } from "../policy/budget.js";

export interface DiscoveryDriver {
  inspect(transport: ObservedStdioTransport, evidence: EvidenceStore, timeout: number, stop: () => void): Promise<void>;
  forwardOutput?(stream: "stdout" | "stderr", bytes: Buffer): void;
  close?(): Promise<void>;
}
export interface ObservationOptions {
  signal?: AbortSignal;
  budget?: UnitBudget;
  isolation?: "container_candidate";
  onEvent?: (event: Readonly<EvidenceEvent>) => void;
  driver?: DiscoveryDriver;
  cleanTemporaryDirectory?: () => Promise<void>;
}
export type RunObservation = Omit<RunResult, "outcome" | "findings">;

/** Common SDK observations. The caller owns any diagnosis or report. */
export async function observeAuthorized(grant: ExecutionGrant, options: ObservationOptions = {}): Promise<RunObservation> {
  const spec = consumeGrant(grant); // Reject before a transport, timer, or process is created.
  const budget = options.budget ?? standaloneBudget(spec.plan.budget);
  if (Object.entries(spec.plan.budget).some(([key, value]) => budget.limits[key as keyof typeof budget.limits] > value)) {
    throw new InputError("A run budget cannot expand the authorized plan.");
  }
  const evidence = new EvidenceStore(budget.limits.maxEvents, budget, options.onEvent);
  evidence.add("authorized", "policy"); // Authorization is not a process-start attempt.
  let rejectStop!: (error: RunStopped) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStop = reject; });
  const stop = (): void => rejectStop(new RunStopped());
  const driver = options.driver;
  const transport = new ObservedStdioTransport(spec, evidence, stop, budget, driver?.forwardOutput?.bind(driver));
  const cancel = (): void => { evidence.add("cancelled", transport.stage); stop(); };
  const timer = setTimeout(() => {
    budget.recordLimit("wallTime");
    evidence.add("deadline_exceeded", transport.stage);
    stop();
  }, Math.max(1, Math.ceil(budget.remainingExecutionMs)));
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (options.signal?.aborted) {
      evidence.add("cancelled", "policy");
    } else {
      await Promise.race([
        stopped,
        (driver ?? new LegacyProtocolAdapter()).inspect(transport, evidence, budget.limits.maxWallTimeMs + 1000, () => {
          evidence.add("operation_failed", transport.stage, { reason: "sdk_rejected" });
          stop();
        }),
      ]);
    }
  } catch {
    const hasStopReason = evidence.events.some(event => [
      "process_spawn_failed", "stdout_invalid", "unsupported_protocol", "collection_limit",
      "deadline_exceeded", "cancelled", "operation_failed",
    ].includes(event.type));
    if (!hasStopReason) evidence.add("operation_failed", transport.stage, { reason: "sdk_rejected" });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    budget.beginCleanup();
    await Promise.all([transport.close(), driver?.close?.()]);
    try { await options.cleanTemporaryDirectory?.(); }
    catch { evidence.add("cleanup_failed", "cleanup"); }
    evidence.seal();
    budget.completeExecution();
    if (!options.budget) budget.close();
  }
  return {
    schemaVersion: "1", toolVersion: VERSION, sessionId: evidence.sessionId,
    scope: "harness_execution", configurationFidelity: "explicit_target_only",
    protocolVersion: PROTOCOL_VERSION, events: evidence.events,
    limits: { maxWallTimeMs: budget.limits.maxWallTimeMs, maxOutputBytes: budget.limits.maxOutputBytes,
      maxLineBytes: budget.limits.maxLineBytes, maxEvents: budget.limits.maxEvents },
    budget: budget.snapshot(), isolation: options.isolation ?? "none",
    runtime: { platform: process.platform === "linux" || process.platform === "darwin" ? process.platform : "other",
      architecture: process.arch === "x64" || process.arch === "arm64" ? process.arch : "other", nodeMajor: Number(process.versions.node.split(".")[0]) },
  };
}
