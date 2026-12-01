import { z } from "zod/v4";
import { prepareBundle } from "../bundle/write.js";
import { CountsSchema, PublicRunSchema } from "../bundle/public.js";
import type { RunResult } from "../model.js";
import { allocation, COUNTERS, zeroCounts } from "../policy/budget.js";
import { DigestSchema, LAB_NODE, same } from "./plan.js";
import { PROBE_ARG_MARKER, PROBE_ENV_MARKER, PROBE_STDERR_BYTES, SELF_CHECK_CAPS, SELF_CHECK_ID, SELF_CHECK_LIMITS,
  SELF_CHECK_PROBES, SELF_CHECK_WORKER_MS, SELF_CHECK_WORKER_OUTPUT_BYTES } from "./self-check-plan.js";
import { RuntimeEvidenceSchema } from "./self-check-runtime.js";

const ProbeSchema = z.strictObject({
  id: z.enum(SELF_CHECK_PROBES),
  cancelledAfterMarker: z.boolean(),
  bundleBytes: z.number().int().min(1).max(SELF_CHECK_LIMITS.maxArtifactsBytes),
  run: PublicRunSchema,
});
export type ProbeEvidence = Omit<z.infer<typeof ProbeSchema>, "run"> & { run: RunResult };
export type ProbeId = ProbeEvidence["id"];
export const SelfCheckWorkerSchema = z.strictObject({
  schemaVersion: z.literal("agentrepro.lab.self-check-worker.v1"),
  planDigest: DigestSchema,
  sourceDigest: DigestSchema,
  nodeVersion: z.literal(LAB_NODE),
  status: z.enum(["complete", "runtime_check_failed", "probe_check_failed", "marker_in_export", "cancelled", "budget_exhausted", "probe_error"]),
  runtime: RuntimeEvidenceSchema,
  probes: z.array(ProbeSchema).max(SELF_CHECK_PROBES.length),
  ledger: z.strictObject({
    id: z.literal(SELF_CHECK_ID), caps: CountsSchema, used: CountsSchema, reserved: CountsSchema,
    elapsedMs: z.number().int().nonnegative(), maxWallTimeMs: z.literal(SELF_CHECK_WORKER_MS),
  }),
});
export type SelfCheckWorkerRecord = Omit<z.infer<typeof SelfCheckWorkerSchema>, "probes"> & { probes: ProbeEvidence[] };

export function containsProbeMarker(text: string): boolean {
  return text.includes(PROBE_ARG_MARKER) || text.includes(PROBE_ENV_MARKER);
}

const UNIT_CAPS = allocation(SELF_CHECK_LIMITS);
export function probeChecks(probe: ProbeEvidence) {
  const { run, id, cancelledAfterMarker, bundleBytes } = probe;
  const { events, budget } = run;
  const stopType = id === "deadline" ? "deadline_exceeded" : "cancelled";
  const trigger = events.findIndex(event => event.type === stopType && event.stage === "protocol");
  const stderrBytes = events.slice(0, Math.max(0, trigger)).reduce((total, event) =>
    event.type === "stream_bytes" && event.data.stream === "stderr" ? total + (event.data.bytes ?? 0) : total, 0);
  const exit = events.findIndex(event => event.type === "process_exited" && event.stage === "cleanup");
  const cleanup = events.findIndex(event => event.type === "cleanup_completed");
  return {
    markerObserved: stderrBytes === PROBE_STDERR_BYTES,
    expectedStop: trigger >= 0 && (id === "deadline" ? run.outcome === "inconclusive" && !cancelledAfterMarker
      : run.outcome === "cancelled" && cancelledAfterMarker)
      && !events.some(event => [id === "deadline" ? "cancelled" : "deadline_exceeded", "operation_failed", "process_spawn_failed", "collection_limit"].includes(event.type)),
    processGroupCleaned: trigger >= 0 && exit > trigger && cleanup > exit && !events.some(event => event.type === "cleanup_failed"),
    budgetRespected: budget !== undefined && budget.phase === "complete" && same(budget.limits, SELF_CHECK_LIMITS)
      && COUNTERS.every(key => budget.used[key] <= UNIT_CAPS[key])
      && budget.used.runUnits === 1 && budget.used.processStarts === 1 && budget.processStartsSucceeded === 1
      && budget.used.rpcRequests === 1 && budget.rpcRequestsWritten === 1 && budget.peakConcurrency === 1
      && budget.toolCallsWritten === 0
      && budget.used.events === events.length && budget.used.artifactsBytes === bundleBytes
      && budget.observedOutputBytes === PROBE_STDERR_BYTES && budget.used.outputBytes === PROBE_STDERR_BYTES
      && budget.used.unitTimeMs === budget.totalMs && budget.cleanupMs <= SELF_CHECK_LIMITS.cleanupAllowanceMs
      && same(budget.denied, id === "deadline" ? ["wallTime"] : [])
      && events.some(event => event.type === "message_sent" && event.data.method === "initialize"),
  };
}

export function parseSelfCheckWorker(raw: string, planDigest: string, sourceDigest: string): SelfCheckWorkerRecord | null {
  if (!raw || Buffer.byteLength(raw) > SELF_CHECK_WORKER_OUTPUT_BYTES || containsProbeMarker(raw)) return null;
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return null; }
  const parsed = SelfCheckWorkerSchema.safeParse(json);
  if (!parsed.success) return null;
  const record = parsed.data;
  if (record.planDigest !== planDigest || record.sourceDigest !== sourceDigest
    || !same(record.ledger.caps, SELF_CHECK_CAPS) || !same(record.ledger.reserved, zeroCounts())) return null;
  const summed = zeroCounts();
  const sessions = new Set<string>();
  for (const [index, probe] of record.probes.entries()) {
    const { run, bundleBytes } = probe;
    if (probe.id !== SELF_CHECK_PROBES[index] || !run.budget || run.isolation !== "container_candidate"
      || run.runtime?.platform !== "linux" || run.runtime.architecture !== "x64" || run.runtime.nodeMajor !== 22
      || sessions.has(run.sessionId) || !same(run.budget.limits, SELF_CHECK_LIMITS)) return null;
    try {
      const prepared = prepareBundle(run);
      if (!same(run, prepared.run) || prepared.totalBytes !== bundleBytes
        || Object.values(prepared.files).some(containsProbeMarker)) return null;
    } catch { return null; }
    sessions.add(run.sessionId);
    for (const key of COUNTERS) summed[key] += run.budget.used[key];
  }
  if (COUNTERS.some(key => record.ledger.used[key] < summed[key])) return null;
  if (record.status === "complete" && (record.probes.length !== SELF_CHECK_PROBES.length
    || record.ledger.elapsedMs > SELF_CHECK_WORKER_MS || !same(record.ledger.used, summed)
    || COUNTERS.some(key => record.ledger.used[key] > SELF_CHECK_CAPS[key]))) return null;
  return record;
}
