import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { prepareBundle } from "../bundle/write.js";
import { parseCase } from "../config/case.js";
import { PROTOCOL_VERSION } from "../model.js";
import { BudgetExceeded, BudgetLedger, type UnitBudget } from "../policy/budget.js";
import { authorizePlan, preparePlan } from "../policy/plan.js";
import { runAuthorized } from "../runner/run.js";
import { LAB_NODE } from "./plan.js";
import { containsProbeMarker, probeChecks, type ProbeEvidence, type ProbeId, type SelfCheckWorkerRecord } from "./self-check-evidence.js";
import { PROBE_ARG_MARKER, PROBE_ENV_MARKER, PROBE_ENV_NAME, PROBE_STDERR_BYTES, SELF_CHECK_CAPS, SELF_CHECK_ID,
  SELF_CHECK_LIMITS, SELF_CHECK_PROBES, SELF_CHECK_WORKER_MS } from "./self-check-plan.js";
import { observeRuntime, runtimeChecks } from "./self-check-runtime.js";

async function runProbe(id: ProbeId, budget: UnitBudget, signal: AbortSignal): Promise<ProbeEvidence | null> {
  const fixture = fileURLToPath(new URL("./self-check-target.js", import.meta.url));
  const input = parseCase({
    schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
    target: { command: process.execPath, args: [fixture, PROBE_ARG_MARKER], env: { [PROBE_ENV_NAME]: { fromEnv: PROBE_ENV_NAME } } },
    limits: { maxWallTimeMs: SELF_CHECK_LIMITS.maxWallTimeMs, maxOutputBytes: SELF_CHECK_LIMITS.maxOutputBytes },
  });
  const plan = await preparePlan(input, dirname(fixture), { PATH: "/usr/local/bin:/usr/bin:/bin", [PROBE_ENV_NAME]: PROBE_ENV_MARKER });
  const cancel = new AbortController();
  let stderrBytes = 0;
  let cancelledAfterMarker = false;
  const run = await runAuthorized(authorizePlan(plan, "explicit_cli_yes"), {
    budget,
    isolation: "container_candidate",
    signal: AbortSignal.any([signal, cancel.signal]),
    onEvent: event => {
      if (id !== "cancel" || event.type !== "stream_bytes" || event.data.stream !== "stderr" || signal.aborted) return;
      stderrBytes += event.data.bytes ?? 0;
      if (stderrBytes === PROBE_STDERR_BYTES) {
        cancelledAfterMarker = true;
        cancel.abort();
      }
    },
  });
  const prepared = prepareBundle(run, budget);
  if (containsProbeMarker(JSON.stringify(prepared.run)) || Object.values(prepared.files).some(containsProbeMarker)) return null;
  return { id, cancelledAfterMarker, run: prepared.run, bundleBytes: prepared.totalBytes };
}

export async function runSelfCheck(planDigest: string, sourceDigest: string, signal: AbortSignal): Promise<SelfCheckWorkerRecord> {
  const ledger = new BudgetLedger(SELF_CHECK_ID, { ...SELF_CHECK_CAPS }, SELF_CHECK_WORKER_MS);
  const runtime = await observeRuntime();
  const probes: ProbeEvidence[] = [];
  let status: SelfCheckWorkerRecord["status"] = "complete";
  if (signal.aborted) status = "cancelled";
  else if (ledger.remainingMs === 0) status = "budget_exhausted";
  else if (Object.values(runtimeChecks(runtime)).includes(false)) status = "runtime_check_failed";

  for (const id of SELF_CHECK_PROBES) {
    if (status !== "complete") break;
    if (signal.aborted) { status = "cancelled"; break; }
    let unit: UnitBudget | undefined;
    try {
      unit = ledger.openUnit(SELF_CHECK_LIMITS);
      const probe = await runProbe(id, unit, signal);
      if (probe) probes.push(probe);
      if (signal.aborted) status = "cancelled";
      else if (!probe) status = "marker_in_export";
      else if (Object.values(probeChecks(probe)).includes(false)) status = "probe_check_failed";
    } catch (error) { status = error instanceof BudgetExceeded ? "budget_exhausted" : "probe_error"; }
    finally { unit?.close(); }
  }
  if (status === "complete" && ledger.remainingMs === 0) status = "budget_exhausted";
  return { schemaVersion: "agentrepro.lab.self-check-worker.v1", planDigest, sourceDigest, nodeVersion: LAB_NODE,
    status, runtime, probes, ledger: { ...ledger.snapshot(), id: SELF_CHECK_ID, maxWallTimeMs: SELF_CHECK_WORKER_MS } };
}
