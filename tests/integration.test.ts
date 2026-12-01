import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { preparePlan, authorizePlan } from "../src/policy/plan.js";
import { runAuthorized } from "../src/runner/run.js";
import { assertPidGone, execute, root, secret, testCase, waitForFile, workspace } from "./helpers.js";

test("healthy and stderr-only SDK fixtures pass without confirmed faults", async () => {
  for (const mode of ["healthy", "stderr-log"]) {
    const run = await execute(mode, { public: true, env: { AGENTREPRO_TEST_SECRET: { fromEnv: "SECRET_SOURCE" } } }, { SECRET_SOURCE: secret });
    assert.equal(run.outcome, "healthy");
    assert.equal(run.findings.length, 0);
    assert(run.events.some(event => event.type === "discovery_succeeded"));
    if (mode === "stderr-log") assert(run.events.some(event => event.type === "stream_bytes" && event.data.stream === "stderr"));
    assert(!JSON.stringify(run).includes(secret));
  }
});

test("stdout log pollution is confirmed by a concrete evidence reference", async () => {
  const run = await execute("stdout-noise", { public: true });
  assert.equal(run.outcome, "failed");
  const finding = run.findings.find(item => item.ruleId === "stdio.invalid-output");
  assert.equal(finding?.verdict, "confirmed");
  assert(finding?.evidenceIds.every(id => run.events.some(event => event.id === id && event.type === "stdout_invalid")));
  assert(!JSON.stringify(run).includes("fixture startup log"));
});

test("non-protocol JSON and invalid UTF-8 are confirmed, but partial lines remain uncertain", async () => {
  for (const mode of ["invalid-object", "invalid-utf8"]) {
    const run = await execute(mode);
    assert.equal(run.outcome, "failed");
    assert(run.findings.some(finding => finding.ruleId === "stdio.invalid-output" && finding.verdict === "confirmed"));
  }
  const partial = await execute("partial");
  assert.equal(partial.outcome, "inconclusive");
  assert(!partial.findings.some(finding => finding.verdict === "confirmed"));
  assert(partial.events.some(event => event.type === "stdout_incomplete"));
});

test("chunked UTF-8 and an empty tool list are valid observations", async () => {
  for (const mode of ["split-utf8", "healthy-empty"]) {
    const run = await execute(mode);
    assert.equal(run.outcome, "healthy");
    assert(!run.events.some(event => event.type === "stdout_incomplete"));
    assert(run.events.some(event => event.type === "discovery_succeeded" && event.data.toolCount === 0));
  }
});

test("unsupported versions, unmatched IDs, malformed initialization and discovery errors do not invent a root cause", async () => {
  for (const mode of ["older-version", "wrong-id", "malformed-initialize", "discovery-error"]) {
    const run = await execute(mode, { env: { AGENTREPRO_TEST_SECRET: { fromEnv: "SECRET" } } }, { SECRET: secret });
    assert.equal(run.outcome, "inconclusive");
    assert(!run.findings.some(finding => finding.verdict === "confirmed"));
    assert(!JSON.stringify(run).includes(secret));
    if (mode === "older-version") assert(run.events.some(event => event.type === "unsupported_protocol"));
    if (mode === "discovery-error") assert(run.findings.some(finding => finding.category === "discovery"));
  }
});

test("byte, line and event budgets stop collection without labelling the server broken", async () => {
  for (const [mode, options] of [
    ["flood-stderr", { maxOutputBytes: 1024 }],
    ["long-line", {}], ["event-flood", {}],
  ] as const) {
    const run = await execute(mode, options);
    assert.equal(run.outcome, "inconclusive");
    assert(run.events.some(event => event.type === "collection_limit"));
    assert(!run.findings.some(finding => finding.verdict === "confirmed"));
    assert(run.events.length <= run.limits.maxEvents);
  }
});

test("OS launch rejection is distinguished from a protocol failure", async () => {
  const input = testCase("healthy");
  input.target.command = join(root, "missing-executable-for-test");
  const run = await runAuthorized(authorizePlan(await preparePlan(input, root, {}), "explicit_cli_yes"));
  assert.equal(run.outcome, "failed");
  assert(run.events.some(event => event.type === "process_spawn_failed" && event.data.reason === "ENOENT"));
  assert(!run.events.some(event => event.type === "process_started"));
});

test("a timeout cleans a stubborn process and its ordinary child in the same group", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const parent = join(dir, "parent.pid");
  const child = join(dir, "child.pid");
  const run = await execute("child-hang", { timeout: 1200, env: {
    AGENTREPRO_PID_FILE: { fromEnv: "PARENT_FILE" }, AGENTREPRO_CHILD_PID_FILE: { fromEnv: "CHILD_FILE" },
  } }, { PARENT_FILE: parent, CHILD_FILE: child });
  assert.equal(run.outcome, "inconclusive");
  assert(run.events.some(event => event.type === "deadline_exceeded"));
  assert(run.events.some(event => event.type === "cleanup_completed"));
  await assertPidGone(parent);
  await assertPidGone(child);
});

test("cancellation after startup cleans the process; pre-cancellation starts nothing", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const marker = join(dir, "cancel.pid");
  const plan = await preparePlan(testCase("hang", { env: { AGENTREPRO_PID_FILE: { fromEnv: "PID_FILE" } } }), root, { PID_FILE: marker });
  const controller = new AbortController();
  const running = runAuthorized(authorizePlan(plan, "explicit_cli_yes"), { signal: controller.signal });
  try { await waitForFile(marker); } finally { controller.abort(); }
  const run = await running;
  assert.equal(run.outcome, "cancelled");
  assert(run.events.some(event => event.type === "cleanup_completed"));
  await assertPidGone(marker);

  const preCancelled = new AbortController();
  preCancelled.abort();
  const before = await runAuthorized(authorizePlan(plan, "explicit_cli_yes"), { signal: preCancelled.signal });
  assert.equal(before.outcome, "cancelled");
  assert(!before.events.some(event => event.type === "process_started"));
});

test("only initialization and discovery are sent, and unrelated environment secrets are excluded", async t => {
  const dir = await workspace(t);
  const requests = join(dir, "requests.txt");
  const run = await execute("env-assert", { env: { AGENTREPRO_REQUESTS_FILE: { fromEnv: "REQUEST_LOG" } } }, {
    REQUEST_LOG: requests, AGENTREPRO_UNLISTED_SECRET: secret,
  });
  assert.equal(run.outcome, "healthy");
  assert.deepEqual((await readFile(requests, "utf8")).trim().split("\n"), ["initialize", "notifications/initialized", "tools/list"]);
});
