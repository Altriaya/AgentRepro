import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../model.js";
import type { Counts } from "../policy/budget.js";
import { authorizeIsolation } from "../policy/isolation.js";
import { executeIsolated } from "../runner/container.js";
import { makeCaseComparePlan } from "./case-plan.js";
import { FORMAL_DISCOVERY_LOGGING_SCHEMA, type FormalDiscoveryPlan } from "./formal-plan.js";
import { DigestSchema } from "./plan.js";
import { checkFreshLabOutput, persistLabResults } from "./results.js";

interface FormalOptions {
  root: string;
  docker: string;
  socket: string;
  out: string;
  approve: string | undefined;
  yes: boolean;
  signal: AbortSignal;
}

interface CaseUsage {
  caseId: string;
  containers: number;
  containerTimeMs: number;
  managementTimeMs: number;
  worker: Counts | null;
  inspectorStarts: number | null;
  relayConnections: number | null;
}

function totalUsage(cases: readonly CaseUsage[]) {
  const attached = cases.filter(row => row.containers > 0);
  const sumWorker = (key: keyof Counts): number | null => attached.every(row => row.worker !== null)
    ? attached.reduce((sum, row) => sum + row.worker![key], 0) : null;
  const sumInspector = (key: "inspectorStarts" | "relayConnections"): number | null => attached.every(row => row[key] !== null)
    ? attached.reduce((sum, row) => sum + row[key]!, 0) : null;
  return {
    containers: cases.reduce((sum, row) => sum + row.containers, 0),
    runUnits: sumWorker("runUnits"), processStarts: sumWorker("processStarts"),
    rpcRequests: sumWorker("rpcRequests"), toolCalls: sumWorker("toolCalls"),
    inspectorStarts: sumInspector("inspectorStarts"), relayConnections: sumInspector("relayConnections"),
    unitTimeMs: sumWorker("unitTimeMs"),
    containerTimeMs: cases.reduce((sum, row) => sum + row.containerTimeMs, 0),
    managementTimeMs: cases.reduce((sum, row) => sum + row.managementTimeMs, 0),
  };
}

export async function runFormalDiscovery(plan: FormalDiscoveryPlan, digest: string, options: FormalOptions): Promise<number> {
  if (!options.yes || !DigestSchema.safeParse(digest).success || options.approve !== digest) {
    throw new InputError("Review the formal discovery plan and approve its exact SHA-256 before running.");
  }
  const destination = await checkFreshLabOutput(options.out);
  await mkdir(destination, { mode: 0o700 });
  const results = plan.cases.map(({ input, inputSha256, schedule }) => ({
    caseId: input.caseId, inputSha256, imageId: input.imageId, assignments: schedule,
    status: "not_run" as "not_run" | "completed" | "incomplete", unitsExported: 0,
  }));
  const usage: CaseUsage[] = [];
  try {
    for (const [index, row] of plan.cases.entries()) {
      if (options.signal.aborted) break;
      const result = results[index]!;
      result.status = "incomplete";
      const grant = authorizeIsolation(makeCaseComparePlan(row.input), row.inputSha256, row.inputSha256, true);
      const execution = await executeIsolated(grant, options);
      const caseUsage: CaseUsage = { caseId: result.caseId, containers: execution.containerStartAttempts,
        containerTimeMs: execution.control.batchElapsedMs, managementTimeMs: execution.control.managementMs,
        worker: null, inspectorStarts: null, relayConnections: null };
      usage.push(caseUsage);
      const batch = await persistLabResults(join(destination, result.caseId), execution, row.inputSha256,
        plan.sourceDigest, "compare-case", row.input);
      result.unitsExported = batch.units;
      caseUsage.worker = batch.workerUsage ?? null;
      if (batch.workerUsage?.runUnits === batch.units && batch.inspectorUsage) {
        caseUsage.inspectorStarts = batch.inspectorUsage.clientStarts;
        caseUsage.relayConnections = batch.inspectorUsage.relayConnections;
      }
      if (!batch.complete) break;
      result.status = "completed";
    }
  } finally {
    const complete = results.every(result => result.status === "completed");
    const summary = { planDigest: digest,
      protocolRevision: plan.protocolRevision, status: complete ? "completed" : "incomplete",
      assignedUnits: plan.limits.runUnits, unitsExported: results.reduce((total, result) => total + result.unitsExported, 0),
      cases: results };
    const report = plan.schemaVersion === FORMAL_DISCOVERY_LOGGING_SCHEMA
      ? { schemaVersion: "agentrepro.lab.formal-discovery-result.v2", ...summary, profileId: plan.profileId,
        previousRun: plan.previousRun, developmentAcceptanceSha256: plan.developmentAcceptanceSha256,
        budget: { limits: plan.limits, used: totalUsage(usage), cases: usage } }
      : { schemaVersion: "agentrepro.lab.formal-discovery-result.v1", ...summary };
    await writeFile(join(destination, "suite.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    process.stdout.write(`Formal comparison ${summary.status}; ${summary.unitsExported}/${summary.assignedUnits} unit reports exported.\n`);
  }
  return options.signal.aborted ? 130 : results.every(result => result.status === "completed") ? 0 : 2;
}
