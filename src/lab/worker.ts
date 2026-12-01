import { fileURLToPath } from "node:url";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseCase } from "../config/case.js";
import { prepareBundle } from "../bundle/write.js";
import { authorizePlan, preparePlan } from "../policy/plan.js";
import { BudgetLedger, INSPECTOR_LOGGING_PROFILE } from "../policy/budget.js";
import { runAuthorized } from "../runner/run.js";
import type { RunObservation } from "../runner/observe.js";
import { InputError, PROTOCOL_VERSION } from "../model.js";
import { sha256 } from "./plan.js";
import { discoveryRpcAllowance, fixtureBatch, type FixtureBatchMode } from "./compare-plan.js";
import { CASE_TARGET_ROOT, type WorkerCase } from "./case-plan.js";
import { runSdkLog } from "./sdk-log.js";
import { runInspector, type InspectorResult } from "./inspector.js";

async function verifyImageFile(path: string, digest: string): Promise<void> {
  const file = await lstat(path);
  if (!file.isFile() || file.size > 32 * 1024 * 1024 || await realpath(path) !== path
    || sha256(await readFile(path)) !== digest) {
    throw new InputError("The image case artifact does not match the case file.");
  }
}

async function prepareImageCase({ target }: WorkerCase) {
  const entrypoint = join(CASE_TARGET_ROOT, target.entrypoint);
  const cwd = join(CASE_TARGET_ROOT, target.cwd);
  await verifyImageFile(entrypoint, target.sha256);
  if (await realpath(cwd) !== cwd) throw new InputError("The image case working directory must be a real directory.");
  let command = process.execPath;
  let args = [entrypoint, ...target.args];
  if (target.runtime === "native") {
    command = entrypoint;
    args = [...target.args];
  } else if (target.runtime === "python") {
    command = join(CASE_TARGET_ROOT, target.interpreter);
    await verifyImageFile(command, target.interpreterSha256);
    args = ["-B", "-s", ...args];
  }
  return parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
    target: { command, cwd, args, env: { HOME: { fromEnv: "HOME" }, TMPDIR: { fromEnv: "TMPDIR" } } } });
}

/** Executes reviewed image targets through the same authorization and process runner. */
export async function runFixtureBatch(mode: FixtureBatchMode, planDigest: string, sourceDigest: string,
  emit: (record: unknown) => Promise<void>, signal: AbortSignal, caseInput?: WorkerCase): Promise<void> {
  if ((mode === "compare-case") !== Boolean(caseInput)) throw new InputError("The case must match the worker mode.");
  const profileId = caseInput?.profileId;
  const { id, schedule, caps, caseCaps, wallMs, unitLimits } = fixtureBatch(mode, caseInput?.caseId, caseInput?.repetitions, profileId);
  const batch = new BudgetLedger(id, caps, wallMs);
  const caseIds = new Set(schedule.map(item => item.caseId));
  const cases = new Map([...caseIds].map(caseId => [caseId, new BudgetLedger(caseId, caseCaps, wallMs)]));
  const fixture = fileURLToPath(new URL("../../../fixtures/mcp-server.mjs", import.meta.url));
  const imageCase = caseInput && await prepareImageCase(caseInput);
  let completed = 0;
  let incomplete = false;
  for (const item of schedule) {
    if (signal.aborted) { incomplete = true; break; }
    const baseline = "baselineId" in item ? item.baselineId : "B2";
    let unit;
    try { unit = batch.openUnit(unitLimits, cases.get(item.caseId)!, discoveryRpcAllowance(baseline, profileId)); }
    catch { incomplete = true; break; }
    let stopBatch = false;
    let temporaryDirectory: string | undefined;
    try {
      const input = imageCase ?? parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
        target: { command: process.execPath, args: [fixture, item.caseId] } });
      if (imageCase) temporaryDirectory = await mkdtemp("/tmp/agentrepro-case-");
      const environment = temporaryDirectory
        ? { PATH: "/usr/bin:/bin", HOME: temporaryDirectory, TMPDIR: temporaryDirectory }
        : { PATH: "/usr/local/bin:/usr/bin:/bin" };
      const plan = await preparePlan(input, dirname(fixture), environment, profileId);
      const grant = authorizePlan(plan, "explicit_cli_yes");
      const cleanTemporaryDirectory = async (): Promise<void> => {
        if (!temporaryDirectory) return;
        await rm(temporaryDirectory, { recursive: true, force: true });
        temporaryDirectory = undefined;
      };
      let prepared: { run: RunObservation; artifactBytes: number; inspector?: InspectorResult };
      if (baseline === "B0") prepared = await runSdkLog(grant, unit, signal, cleanTemporaryDirectory);
      else if (baseline === "B1") prepared = await runInspector(grant, unit, signal, cleanTemporaryDirectory, profileId === INSPECTOR_LOGGING_PROFILE);
      else {
        const bundle = prepareBundle(await runAuthorized(grant, { signal, budget: unit, isolation: "container_candidate", cleanTemporaryDirectory }), unit);
        prepared = { run: bundle.run, artifactBytes: bundle.totalBytes };
      }
      await emit({ type: "unit", ...item, ...prepared });
      completed++;
      stopBatch = signal.aborted || unit.snapshot().denied.length > 0 || prepared.inspector?.status === "incomplete"
        || prepared.run.events.some(event => event.type === "cleanup_failed" || event.type === "cancelled");
    } catch { incomplete = true; stopBatch = true; }
    finally {
      // The container is removed on failure, including failures before observation starts.
      unit.close();
    }
    if (stopBatch) { incomplete = true; break; }
  }
  await emit({ type: "summary", schemaVersion: "agentrepro.lab.result.v1", planDigest, sourceDigest,
    status: incomplete || completed !== schedule.length ? "incomplete" : "completed", completed,
    batch: batch.snapshot(), cases: [...cases.values()].map(ledger => ledger.snapshot()) });
}
