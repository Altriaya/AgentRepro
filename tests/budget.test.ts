import assert from "node:assert/strict";
import { test } from "node:test";
import { allocation, BudgetExceeded, BudgetLedger, DISCOVERY_LIMITS, UnitBudget, zeroCounts } from "../src/policy/budget.js";
import { EvidenceStore } from "../src/evidence/store.js";
import { prepareBundle } from "../src/bundle/write.js";
import { PROTOCOL_VERSION, VERSION, type RunResult } from "../src/model.js";

// Written acceptance cases only. Do not run without a separate test budget.
test("failed start attempts consume quota; successful starts remain a separate count", () => {
  const unit = new UnitBudget(DISCOVERY_LIMITS);
  unit.beforeProcessStart(); // Simulate an OS rejection; no success callback.
  assert.equal(unit.snapshot().used.processStarts, 1);
  assert.equal(unit.snapshot().processStartsSucceeded, 0);
  assert.throws(() => unit.beforeProcessStart(), BudgetExceeded);
  unit.close();
});

test("batch and case reservations are atomic and prevent oversubscription", () => {
  let now = 0;
  const clock = (): number => now;
  const caps = allocation(DISCOVERY_LIMITS);
  const batch = new BudgetLedger("batch", caps, 20000, clock);
  const blocked = new BudgetLedger("case-blocked", zeroCounts(), 20000, clock);
  assert.throws(() => batch.openUnit(DISCOVERY_LIMITS, blocked), BudgetExceeded);
  assert.deepEqual(batch.snapshot().reserved, zeroCounts());
  const casePool = new BudgetLedger("case", caps, 20000, clock);
  const unit = batch.openUnit(DISCOVERY_LIMITS, casePool);
  assert.throws(() => batch.openUnit(DISCOVERY_LIMITS, casePool), BudgetExceeded);
  unit.beforeProcessStart(); now = 10;
  unit.beginCleanup(); now = 20; unit.close();
  assert.deepEqual(batch.snapshot().reserved, zeroCounts());
  assert.equal(batch.snapshot().used.processStarts, 1);
  assert.deepEqual(batch.snapshot().used, casePool.snapshot().used);
});

test("RPC/tool debits are atomic, writes are separate and timed out requests are not refunded", () => {
  const unit = new UnitBudget({ ...DISCOVERY_LIMITS, maxToolCalls: 1, maxRpcRequests: 3 });
  unit.beforeRequest(1, true);
  assert.throws(() => unit.beforeRequest(2), /concurrency/);
  unit.requestWritten(true);
  unit.settleRequest(1); // timeout or response frees a slot, never the attempt.
  const before = unit.snapshot().used;
  assert.throws(() => unit.beforeRequest(2, true), /toolCalls/);
  assert.deepEqual(unit.snapshot().used, before);
  unit.beforeRequest(2); unit.settleRequest(2);
  assert.equal(unit.snapshot().used.rpcRequests, 2);
  assert.equal(unit.snapshot().rpcRequestsWritten, 1);
  assert.equal(unit.snapshot().used.toolCalls, 1);
  unit.close();
});

test("a full unit including cleanup must fit before opening; cleanup cannot start targets or requests", () => {
  let now = 0;
  const clock = (): number => now;
  const pool = new BudgetLedger("batch", allocation(DISCOVERY_LIMITS), 6500, clock);
  now = 1;
  assert.throws(() => pool.openUnit(DISCOVERY_LIMITS), /wallTime/);
  const unit = new UnitBudget(DISCOVERY_LIMITS, clock);
  now = 5001;
  assert.throws(() => unit.beforeProcessStart(), /wallTime/);
  unit.beginCleanup();
  assert.throws(() => unit.beforeRequest(1), /phase/);
  assert.throws(() => unit.beforeProcessStart(), /phase/);
  now = 5201; unit.completeExecution();
  assert.equal(unit.snapshot().cleanupMs, 200);
  unit.close();
});

test("observed output overshoot is visible and event slots remain for stop and cleanup", () => {
  const unit = new UnitBudget({ ...DISCOVERY_LIMITS, maxOutputBytes: 1024, maxLineBytes: 1024, maxEvents: 20 });
  const evidence = new EvidenceStore(20, unit);
  for (let i = 0; i < 20; i++) evidence.add("stream_bytes", "protocol", { bytes: 1 });
  assert.equal(evidence.events.length, 4);
  assert.throws(() => unit.observeOutput(1025), /outputBytes/);
  assert.equal(unit.snapshot().used.outputBytes, 1024);
  assert.equal(unit.snapshot().observedOutputBytes, 1025);
  evidence.add("collection_limit", "protocol", { budgetReason: "outputBytes" });
  unit.beginCleanup(); evidence.add("cleanup_completed", "cleanup"); evidence.seal();
  evidence.add("protocol_established", "protocol");
  assert.equal(unit.snapshot().used.events, evidence.events.length);
  assert.equal(evidence.events.length, 6);
  unit.close();
});

test("actual time overruns are retained and block another batch allocation", () => {
  let now = 0;
  const pool = new BudgetLedger("batch", { ...allocation(DISCOVERY_LIMITS), runUnits: 2 }, 30000, () => now);
  const unit = pool.openUnit(DISCOVERY_LIMITS);
  now = 8000; unit.close();
  assert.equal(pool.snapshot().used.unitTimeMs, 8000);
  assert.equal(unit.snapshot().totalMs, 8000);
  assert.throws(() => pool.openUnit(DISCOVERY_LIMITS), BudgetExceeded);
  assert.deepEqual(pool.snapshot().reserved, zeroCounts());
});

test("artifact accounting includes checksums and the final manifest without refunding failed writes", () => {
  const unit = new UnitBudget(DISCOVERY_LIMITS);
  unit.completeExecution();
  const run: RunResult = { schemaVersion: "1", toolVersion: VERSION,
    sessionId: "0cce914b-7685-43db-97e2-a3a893c5f087", scope: "harness_execution",
    configurationFidelity: "explicit_target_only", protocolVersion: PROTOCOL_VERSION, outcome: "inconclusive",
    events: [], findings: [], budget: unit.snapshot(), isolation: "none",
    limits: { maxWallTimeMs: 5000, maxOutputBytes: 1048576, maxLineBytes: 262144, maxEvents: 2048 } };
  const report = prepareBundle(run, unit);
  assert.equal(unit.snapshot().used.artifactsBytes, report.totalBytes);
  assert.equal(report.run.budget!.used.artifactsBytes, report.totalBytes);
  assert.equal(prepareBundle(report.run).totalBytes, report.totalBytes);
  assert.equal(report.totalBytes, Object.values(report.files).reduce((sum, value) => sum + Buffer.byteLength(value), 0));
  assert.throws(() => unit.recordArtifacts(4194304), BudgetExceeded);
  assert.equal(unit.snapshot().used.artifactsBytes, report.totalBytes);
  unit.close();
});
