import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCase } from "../src/config/case.js";
import { authorizePlan, preparePlan } from "../src/policy/plan.js";
import { runAuthorized } from "../src/runner/run.js";
import { prepareBundle } from "../src/bundle/write.js";
import { BudgetLedger, DISCOVERY_LIMITS, allocation, zeroCounts } from "../src/policy/budget.js";
import { root, testCase } from "./helpers.js";

// These integration cases are written but NOT run in the M1 implementation turn.
test("an OS launch failure charges one attempt and no successful start", async () => {
  const input = parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: "2025-11-25",
    target: { command: "/agentrepro-test-missing-executable-6148413" } });
  const plan = await preparePlan(input, root, {});
  const run = await runAuthorized(authorizePlan(plan, "explicit_cli_yes"));
  assert.equal(run.budget!.used.processStarts, 1);
  assert.equal(run.budget!.processStartsSucceeded, 0);
  assert.equal(run.budget!.used.rpcRequests, 0);
  assert.equal(run.isolation, "none");
  assert(run.events.some(event => event.type === "process_spawn_failed"));
});

test("pre-cancelled authorization never consumes a target-start attempt", async () => {
  const plan = await preparePlan(testCase("hang"), root, {});
  const abort = new AbortController(); abort.abort();
  const run = await runAuthorized(authorizePlan(plan, "explicit_cli_yes"), { signal: abort.signal });
  assert.equal(run.outcome, "cancelled");
  assert.equal(run.budget!.used.processStarts, 0);
  assert.equal(run.budget!.used.rpcRequests, 0);
  assert(!run.events.some(event => event.type === "process_started"));
});

test("healthy discovery and artifact charges reach both case and batch ledgers", async () => {
  const plan = await preparePlan(testCase("healthy", { public: true }), root, {});
  const batch = new BudgetLedger("batch", allocation(DISCOVERY_LIMITS), 15000);
  const casePool = new BudgetLedger("case", allocation(DISCOVERY_LIMITS), 15000);
  const unit = batch.openUnit(DISCOVERY_LIMITS, casePool);
  try {
    const run = await runAuthorized(authorizePlan(plan, "explicit_cli_yes"), { budget: unit });
    const exported = prepareBundle(run, unit);
    assert.equal(run.budget!.used.rpcRequests, 2);
    assert.equal(run.budget!.used.toolCalls, 0);
    assert.equal(run.budget!.rpcRequestsWritten, 2);
    assert.equal(batch.snapshot().used.artifactsBytes, exported.totalBytes);
    assert.deepEqual(batch.snapshot().used, casePool.snapshot().used);
  } finally { unit.close(); }
  assert.deepEqual(batch.snapshot().reserved, zeroCounts());
});
