import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeBundle } from "../bundle/write.js";
import { InputError } from "../model.js";
import type { ContainerExecution } from "../runner/container.js";
import { checkFreshLabOutput } from "./results.js";
import { containsProbeMarker, parseSelfCheckWorker, probeChecks } from "./self-check-evidence.js";
import { SELF_CHECK_CAPS, SELF_CHECK_PROBES, SELF_CHECK_SUMMARY_BYTES, type SelfCheckPlan } from "./self-check-plan.js";
import { runtimeChecks } from "./self-check-runtime.js";

export function assessSelfCheck(plan: SelfCheckPlan, planDigest: string, execution: ContainerExecution, interrupted: boolean) {
  const record = parseSelfCheckWorker(execution.stdout, planDigest, plan.sourceDigest);
  const runtime = record ? {
    evidence: record.runtime,
    checks: {
      ...runtimeChecks(record.runtime),
      cgroupVersionMatched: execution.daemonCgroupVersion !== null && record.runtime.cgroup.version === execution.daemonCgroupVersion,
    },
  } : null;
  const probes = SELF_CHECK_PROBES.map(id => {
    const probe = record?.probes.find(candidate => candidate.id === id);
    return {
      id,
      outcome: probe?.run.outcome ?? null,
      checks: probe ? { ...probeChecks(probe), exportWhitelist: true } : null,
      bundleBytes: probe?.bundleBytes ?? 0,
    };
  });
  const controllerComplete = !interrupted && execution.status === "completed" && execution.containerPreflightPassed
    && execution.containerStartAttempts === 1 && execution.removalAcknowledged && execution.removalVerified;
  const observationsComplete = record !== null && controllerComplete
    && !["cancelled", "budget_exhausted", "probe_error"].includes(record.status);
  const passed = observationsComplete && record.status === "complete" && runtime !== null
    && Object.values(runtime.checks).every(Boolean)
    && probes.every(probe => probe.checks !== null && Object.values(probe.checks).every(Boolean));
  return {
    record,
    report: {
      schemaVersion: "agentrepro.lab.self-check-report.v1",
      checkId: plan.checkId,
      status: passed ? "passed" as const : observationsComplete ? "failed" as const : "incomplete" as const,
      planDigest,
      sourceDigest: plan.sourceDigest,
      imageId: plan.imageId,
      nodeVersion: record?.nodeVersion ?? null,
      controller: {
        preflightPassed: execution.containerPreflightPassed,
        containerStartAttempts: execution.containerStartAttempts,
        daemonCgroupVersion: execution.daemonCgroupVersion,
        exitStatus: execution.status,
        failure: execution.failureReason,
        removalAcknowledged: execution.removalAcknowledged,
        removalVerified: execution.removalVerified,
        interrupted,
        usage: execution.control,
      },
      workerStatus: record?.status ?? null,
      runtime,
      probes,
      ledger: record?.ledger ?? null,
    },
  };
}

export async function persistSelfCheck(directory: string, plan: SelfCheckPlan, planDigest: string, execution: ContainerExecution,
  signal: AbortSignal) {
  const first = assessSelfCheck(plan, planDigest, execution, signal.aborted);
  const bundleBytes = first.report.probes.reduce((total, probe) => total + probe.bundleBytes, 0);
  if (bundleBytes > SELF_CHECK_CAPS.artifactsBytes) throw new InputError("Self-check report bundle budget exhausted.");
  const destination = await checkFreshLabOutput(directory);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch { throw new InputError("Self-check output must be a fresh directory under an existing parent."); }
  for (const probe of first.record?.probes ?? []) {
    await writeBundle(join(destination, probe.id), probe.run);
  }
  const report = signal.aborted && !first.report.controller.interrupted
    ? assessSelfCheck(plan, planDigest, execution, true).report : first.report;
  const serialized = JSON.stringify(report, null, 2) + "\n";
  if (Buffer.byteLength(serialized) > SELF_CHECK_SUMMARY_BYTES || containsProbeMarker(serialized)) {
    throw new InputError("Self-check summary did not meet the output contract.");
  }
  await writeFile(join(destination, "self-check.json"), serialized, { flag: "wx", mode: 0o600 });
  return { directory: destination, status: report.status };
}
