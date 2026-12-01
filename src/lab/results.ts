import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod/v4";
import { CountsSchema, PublicRunSchema } from "../bundle/public.js";
import { prepareBundle, writeBundle } from "../bundle/write.js";
import { exitBeforeHandshake, toolListReplies } from "../evidence/store.js";
import { InputError, type EvidenceEvent, type RunResult } from "../model.js";
import { allocation, COUNTERS, DISCOVERY_LIMITS, INSPECTOR_LOGGING_PROFILE, zeroCounts } from "../policy/budget.js";
import { LAB_EXPORT_METADATA_BYTES, LAB_WALL_MS, same } from "./plan.js";
import { CaseIdSchema, COMPARE_WALL_MS, INSPECTOR_WALL_MS, discoveryRpcAllowance, fixtureBatch, type FixtureBatchMode } from "./compare-plan.js";
import type { CaseComparison } from "./case-plan.js";
import { InspectorResultSchema, inspectorFiles } from "./inspector.js";
import { SdkLogSchema, renderSdkLog } from "./sdk-log.js";
import type { ContainerExecution } from "../runner/container.js";

const pool = z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), caps: CountsSchema, used: CountsSchema,
  reserved: CountsSchema, elapsedMs: z.number().int().nonnegative(), maxWallTimeMs: z.literal([LAB_WALL_MS, COMPARE_WALL_MS, INSPECTOR_WALL_MS]) });
const smokeUnitSchema = z.strictObject({ type: z.literal("unit"), unitId: z.string().max(64), caseId: CaseIdSchema,
  repetition: z.number().int().min(1).max(5), run: PublicRunSchema,
  artifactBytes: z.number().int().nonnegative().max(DISCOVERY_LIMITS.maxArtifactsBytes) });
const sdkUnitSchema = smokeUnitSchema.extend({ baselineId: z.literal("B0"), repetition: z.number().int().min(1).max(3), run: SdkLogSchema });
const inspectorUnitSchema = sdkUnitSchema.extend({ baselineId: z.literal("B1"), inspector: InspectorResultSchema });
const compareUnitSchema = smokeUnitSchema.extend({ baselineId: z.literal("B2"), repetition: z.number().int().min(1).max(3) });
const unitSchema = z.union([smokeUnitSchema, sdkUnitSchema, inspectorUnitSchema, compareUnitSchema]);
type FixtureUnit = z.infer<typeof unitSchema>;
const isSdkLog = (unit: FixtureUnit): unit is z.infer<typeof sdkUnitSchema> => "baselineId" in unit && unit.baselineId === "B0";
const isInspector = (unit: FixtureUnit): unit is z.infer<typeof inspectorUnitSchema> => "inspector" in unit;
const summarySchema = z.strictObject({ type: z.literal("summary"), schemaVersion: z.literal("agentrepro.lab.result.v1"),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/), sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["incomplete", "completed"]), completed: z.number().int().min(0).max(15),
  batch: pool, cases: z.array(pool).min(1).max(3) });

export function caseEvidence(expected: CaseComparison["expected"], run: Pick<RunResult, "events" | "budget">): EvidenceEvent | undefined {
  const { events, budget } = run;
  if (expected.kind === "spawn-error") {
    if (budget?.used.processStarts !== 1 || budget.processStartsSucceeded !== 0 || budget.rpcRequestsWritten !== 0) return undefined;
    return events.find(event => event.type === "process_spawn_failed" && event.stage === "launch" && event.data.reason === expected.reason);
  }
  if (expected.kind === "nonzero-exit-before-handshake") {
    const exit = exitBeforeHandshake(events);
    return exit?.data.exitCode === expected.exitCode ? exit : undefined;
  }
  if (expected.kind === "invalid-stdout-before-handshake") {
    const handshakeIndex = events.findIndex(event => event.type === "protocol_established");
    const startup = handshakeIndex < 0 ? events : events.slice(0, handshakeIndex);
    if (budget?.processStartsSucceeded !== 1) return undefined;
    return startup.find(event => event.type === "stdout_invalid" && event.stage === "protocol"
      && event.data.reason === "invalid_json" && (event.data.bytes ?? 0) >= expected.minBytes);
  }
  if (expected.kind === "discovery-error") {
    return toolListReplies(events, "error").find(event => event.data.errorCode === expected.errorCode);
  }
  const [reply] = toolListReplies(events, "response");
  if (budget?.processStartsSucceeded !== 1 || !reply) return undefined;
  const replyIndex = events.findIndex(event => event.id === reply.id);
  return events.slice(replyIndex + 1).find(event => event.type === "discovery_succeeded" && event.data.toolCount === expected.toolCount);
}

export function parseLabOutput(raw: string, planDigest: string, sourceDigest: string, mode: FixtureBatchMode = "smoke", caseId?: string,
  repetitions?: number, profileId?: CaseComparison["profileId"]) {
  const { id, schedule, caps, caseCaps, wallMs, unitLimits } = fixtureBatch(mode, caseId, repetitions, profileId);
  const units: FixtureUnit[] = [];
  let summary: z.infer<typeof summarySchema> | undefined;
  let invalid = false;
  const sessions = new Set<string>();
  // A bounded prefix of completed units and one summary; raw failed lines are discarded.
  const lines = raw.split("\n", schedule.length + 4);
  if (lines.length > schedule.length + 3) invalid = true;
  for (const line of lines.slice(0, schedule.length + 2)) {
    if (!line) continue;
    if (Buffer.byteLength(line) > 4194304) { invalid = true; break; }
    let record: unknown;
    try { record = JSON.parse(line); } catch { invalid = true; break; }
    const unit = unitSchema.safeParse(record);
    if (unit.success && !summary) {
      const value = unit.data;
      const { unitId, caseId, repetition, run, artifactBytes } = value;
      const slot = { unitId, caseId, repetition, ...("baselineId" in value ? { baselineId: value.baselineId } : {}) };
      const budget = run.budget;
      const unitCaps = allocation(unitLimits, discoveryRpcAllowance(slot.baselineId ?? "B2", profileId));
      const loggingRequests = run.events.filter(event => event.type === "message_sent" && event.data.method === "logging/setLevel");
      if (!same(slot, schedule[units.length]) || sessions.has(run.sessionId) || !budget
        || run.isolation !== "container_candidate" || run.runtime?.platform !== "linux" || run.runtime.architecture !== "x64"
        || budget.used.runUnits !== 1 || budget.used.toolCalls !== 0 || budget.used.processStarts > 1
        || !same(budget.limits, unitLimits) || budget.used.events !== run.events.length
        || COUNTERS.some(key => key !== "unitTimeMs" && budget.used[key] > unitCaps[key]) || budget.toolCallsWritten !== 0
        || loggingRequests.length > (slot.baselineId === "B1" && profileId === INSPECTOR_LOGGING_PROFILE ? 1 : 0)
        || budget.processStartsSucceeded > budget.used.processStarts || budget.rpcRequestsWritten > budget.used.rpcRequests
        || budget.observedOutputBytes < budget.used.outputBytes || budget.totalMs !== budget.used.unitTimeMs
        || budget.peakConcurrency > 1 || !["complete", "closed"].includes(budget.phase)
        || budget.used.artifactsBytes !== artifactBytes
        || run.events.some(event => event.sessionId !== run.sessionId)
        || new Set(run.events.map(event => event.id)).size !== run.events.length) { invalid = true; break; }
      try {
        let size: number;
        if (isInspector(value)) {
          const inspector = value.inspector;
          if (inspector.stdoutBytes + inspector.stderrBytes > budget.used.outputBytes || (inspector.trafficRejection && !inspector.trafficRejected)
            || (inspector.status !== "incomplete" && (inspector.trafficRejected || !inspector.cleanupCompleted
              || inspector.clientStarts !== 1 || inspector.relayConnections !== 1 || inspector.exitCode === null))
            || (inspector.status === "cli_error" && inspector.exitCode === 0)
            || (inspector.status === "listed" && (inspector.exitCode !== 0 || inspector.toolCount === null
              || !run.events.some(event => event.type === "discovery_succeeded" && event.data.toolCount === inspector.toolCount)))) {
            invalid = true; break;
          }
          size = Object.values(inspectorFiles(inspector, run.events)).reduce((sum, file) => sum + Buffer.byteLength(file), 0);
        } else size = isSdkLog(value) ? Buffer.byteLength(renderSdkLog(run.events)) : prepareBundle(value.run).totalBytes;
        if (size !== artifactBytes) { invalid = true; break; }
      } catch { invalid = true; break; }
      sessions.add(value.run.sessionId); units.push(value); continue;
    }
    const last = summarySchema.safeParse(record);
    if (last.success && !summary) summary = last.data;
    else { invalid = true; break; }
  }
  if (summary) {
    const counts = zeroCounts();
    const byCase = new Map(schedule.map(item => [item.caseId, zeroCounts()]));
    for (const unit of units) for (const key of COUNTERS) {
      const used = unit.run.budget!.used[key];
      counts[key] += used;
      byCase.get(unit.caseId)![key] += used;
    }
    if (summary.planDigest !== planDigest || summary.sourceDigest !== sourceDigest || summary.completed !== units.length || summary.batch.id !== id
      || !same(summary.batch.caps, caps) || summary.batch.maxWallTimeMs !== wallMs || !same(summary.batch.reserved, zeroCounts())
      || summary.cases.some(value => !same(value.caps, caseCaps) || value.maxWallTimeMs !== wallMs || !same(value.reserved, zeroCounts()))
      || summary.cases.length !== byCase.size || new Set(summary.cases.map(value => value.id)).size !== byCase.size
      || summary.cases.some(value => !byCase.has(value.id))
      || COUNTERS.some(key => summary!.batch.used[key] < counts[key])
      || summary.cases.some(value => COUNTERS.some(key => value.used[key] < byCase.get(value.id)![key]))
      || COUNTERS.some(key => key !== "unitTimeMs" && summary!.batch.used[key] > caps[key])
      || (summary.status === "completed" && (units.length !== schedule.length || summary.batch.elapsedMs > wallMs
        || units.some(value => {
          const budget = value.run.budget!;
          return budget.denied.length > 0 || budget.totalMs > unitLimits.maxWallTimeMs + unitLimits.cleanupAllowanceMs
            || budget.executionMs > unitLimits.maxWallTimeMs || budget.cleanupMs > unitLimits.cleanupAllowanceMs
            || ("outcome" in value.run && value.run.outcome === "cancelled")
            || (isInspector(value) && value.inspector.status === "incomplete")
            || value.run.events.some(event => event.type === "cleanup_failed" || event.type === "cancelled");
        })
        || summary.cases.some(value => COUNTERS.some(key => value.used[key] !== byCase.get(value.id)![key]))
        || COUNTERS.some(key => summary!.batch.used[key] !== counts[key])))) invalid = true;
  }
  return { units, summary: invalid ? undefined : summary, invalid,
    completed: !invalid && summary?.status === "completed" && units.length === schedule.length };
}

export async function checkFreshLabOutput(directory: string): Promise<string> {
  const requested = resolve(directory);
  if ((await lstat(dirname(requested))).isSymbolicLink()) throw new InputError("Lab output parent cannot be a symlink.");
  const destination = join(await realpath(dirname(requested)), basename(requested));
  try { await lstat(destination); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return destination; throw error; }
  throw new InputError("Lab output already exists. Choose a fresh directory before starting the batch.");
}

export async function persistLabResults(directory: string, execution: ContainerExecution, planDigest: string, sourceDigest: string,
  mode: FixtureBatchMode = "smoke", caseInput?: CaseComparison) {
  const { id, schedule, caps, wallMs } = fixtureBatch(mode, caseInput?.caseId, caseInput?.repetitions, caseInput?.profileId);
  const result = parseLabOutput(execution.stdout, planDigest, sourceDigest, mode, caseInput?.caseId, caseInput?.repetitions, caseInput?.profileId);
  const destination = await checkFreshLabOutput(directory);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch { throw new InputError("Lab output must be a fresh directory under an existing parent."); }
  let artifacts = 0;
  for (const unit of result.units) {
    artifacts += unit.artifactBytes;
    if (artifacts > caps.artifactsBytes - LAB_EXPORT_METADATA_BYTES) throw new InputError("Batch artifact budget exhausted.");
    const unitDirectory = join(destination, unit.unitId);
    if (isInspector(unit)) {
      await mkdir(unitDirectory, { mode: 0o700 });
      for (const [name, content] of Object.entries(inspectorFiles(unit.inspector, unit.run.events))) {
        await writeFile(join(unitDirectory, name), content, { flag: "wx", mode: 0o600 });
      }
    } else if (isSdkLog(unit)) {
      await mkdir(unitDirectory, { mode: 0o700 });
      await writeFile(join(unitDirectory, "sdk-log.jsonl"), renderSdkLog(unit.run.events), { flag: "wx", mode: 0o600 });
    } else await writeBundle(unitDirectory, unit.run);
  }
  const complete = execution.status === "completed" && execution.removalAcknowledged && result.completed
    && execution.control.batchElapsedMs <= wallMs;
  const comparison = mode !== "smoke" ? {
    batchId: id, containerPreflightPassed: execution.containerPreflightPassed, containerStartAttempts: execution.containerStartAttempts,
    pendingContainerName: execution.pendingContainerName,
    unitReports: result.units.map(unit => {
      const { type: _type, run, ...slot } = unit;
      return { ...slot, sessionId: run.sessionId, scope: run.scope, runtime: run.runtime, budget: run.budget,
        path: `${slot.unitId}/${isInspector(unit) ? "inspector.json" : isSdkLog(unit) ? "sdk-log.jsonl" : "report.md"}` };
    }),
  } : {};
  const inspectorSlots = schedule.filter(slot => "baselineId" in slot && slot.baselineId === "B1").length;
  const inspectorUsage = inspectorSlots > 0 ? {
    clientStarts: result.units.filter(isInspector).reduce((sum, unit) => sum + unit.inspector.clientStarts, 0),
    relayConnections: result.units.filter(isInspector).reduce((sum, unit) => sum + unit.inspector.relayConnections, 0),
    maxClientStarts: inspectorSlots, maxRelayConnections: inspectorSlots,
  } : undefined;
  const reproduction = caseInput && {
    caseId: caseInput.caseId, caseSha256: planDigest, imageId: caseInput.imageId, expected: caseInput.expected,
    units: result.units.map(unit => {
      const match = caseEvidence(caseInput.expected, unit.run);
      const exit = exitBeforeHandshake(unit.run.events);
      return { unitId: unit.unitId, matched: match !== undefined,
        exitCode: exit?.data.exitCode ?? null, evidenceId: match?.id ?? null };
    }),
  };
  const reproductionStatus = reproduction && (!complete ? "incomplete" : reproduction.units.every(unit => unit.matched)
    ? "reproduced" : "not_reproduced");
  const metadata = JSON.stringify({ schemaVersion: "agentrepro.lab.export.v1", planDigest, sourceDigest, profileId: caseInput?.profileId,
    status: complete ? "completed" : "incomplete", unitsExported: result.units.length,
    removalAcknowledged: execution.removalAcknowledged, controllerFailure: execution.failureReason, invalidWorkerOutput: result.invalid,
    control: execution.control, ledger: result.summary ?? null, ...comparison, ...(inspectorUsage && { inspectorUsage }),
    ...(reproduction ? { reproduction: { ...reproduction, status: reproductionStatus } } : {}),
    limitations: [caseInput ? "One reviewed case in the fixed image; no host-client observation or holdout evaluation."
      : "Curated development fixtures only; not holdout evaluation.", "Container settings and worker counters do not authenticate a report.",
      "No summary means final target counters are unavailable; do not infer zero usage."] }, null, 2) + "\n";
  const total = artifacts + Buffer.byteLength(metadata);
  if (Buffer.byteLength(metadata) > LAB_EXPORT_METADATA_BYTES || total > caps.artifactsBytes) throw new InputError("Lab metadata exceeds its reserved artifact budget.");
  await writeFile(join(destination, "batch.json"), metadata, { flag: "wx", mode: 0o600 });
  return { directory: destination, complete, units: result.units.length, reproductionStatus,
    workerUsage: result.summary?.batch.used, inspectorUsage };
}
