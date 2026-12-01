import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { EvidenceStore } from "../src/evidence/store.js";
import { CONTROL_LIMITS, LAB_NODE, LAB_RESOURCES, makeLabPlan, same, sha256, smokeSchedule, validateLabPlan } from "../src/lab/plan.js";
import { compareSchedule, discoveryRpcAllowance, fixtureBatch, makeComparePlan, makeInspectorComparePlan, validateComparePlan, validateInspectorComparePlan } from "../src/lab/compare-plan.js";
import { CASE_COMPARE_SCHEMA, decodeCaseComparison, makeCaseComparePlan } from "../src/lab/case-plan.js";
import { InspectorDiscoveryPolicy, InspectorRequestRejected } from "../src/lab/inspector-policy.js";
import { inspectorFiles, type InspectorResult } from "../src/lab/inspector.js";
import { renderSdkLog } from "../src/lab/sdk-log.js";
import { PROTOCOL_VERSION, VERSION, type EvidenceEvent, type Stage } from "../src/model.js";
import { BudgetLedger, DISCOVERY_LIMITS, INSPECTOR_LOGGING_LIMITS, INSPECTOR_LOGGING_PROFILE, UnitBudget } from "../src/policy/budget.js";
import { authorizeIsolation, consumeIsolation, containerCreateArgs, verifyContainer, verifyImage, workerArgs, type IsolationGrant } from "../src/policy/isolation.js";
import { executeIsolated } from "../src/runner/container.js";
import { parseLabOutput } from "../src/lab/results.js";
import { FORMAL_DISCOVERY_CAPS, FORMAL_DISCOVERY_LOGGING_CAPS, FORMAL_DISCOVERY_LOGGING_REVISION, FORMAL_DISCOVERY_LOGGING_SCHEMA,
  FORMAL_DISCOVERY_REVISION, validateFormalDiscovery } from "../src/lab/formal-plan.js";
import { runFormalDiscovery } from "../src/lab/formal-run.js";
import { INSPECTOR_BASELINE } from "../src/lab/inspector-pin.js";
import { makeSelfCheckPlan, validateSelfCheckPlan } from "../src/lab/self-check-plan.js";
import { runtimeChecks, type RuntimeEvidence } from "../src/lab/self-check-runtime.js";
import { assessSelfCheck } from "../src/lab/self-check-results.js";

const digest = "a".repeat(64);
test("draft plans cannot authorize; grants are bound snapshots and one-use", () => {
  const plan = makeLabPlan(digest);
  assert.throws(() => authorizeIsolation(plan, digest, digest, true), /not authorized/);
  plan.executionAuthorized = true; plan.imageId = `sha256:${"b".repeat(64)}`;
  for (const key of Object.keys(plan.readiness) as (keyof typeof plan.readiness)[]) plan.readiness[key] = true;
  assert.throws(() => authorizeIsolation(plan, digest, "c".repeat(64), true));
  assert.throws(() => authorizeIsolation(plan, digest, digest, false));
  const grant = authorizeIsolation(plan, digest, digest, true);
  plan.imageId = null;
  assert.notEqual(consumeIsolation(grant).plan.imageId, null);
  assert.throws(() => consumeIsolation(grant), /already consumed/);
});

test("scope expansion, extra cases, mounts and larger limits are rejected", () => {
  const plan = makeLabPlan(digest);
  for (const invalid of [
    { ...plan, unitLimits: { ...plan.unitLimits, maxToolCalls: 1 } },
    { ...plan, schedule: smokeSchedule().reverse() },
    { ...plan, resources: { ...plan.resources, network: "bridge" } },
    { ...plan, imageId: "latest" }, { ...plan, shell: true },
  ]) assert.throws(() => validateLabPlan(invalid));
});

test("container argv is fixed, offline, unprivileged and has no host mounts", () => {
  const plan = makeLabPlan(digest); plan.imageId = `sha256:${"b".repeat(64)}`;
  const args = containerCreateArgs(plan, digest, "00000000-0000-0000-0000-000000000001");
  for (const flag of ["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--no-healthcheck", "--log-driver=none"]) assert(args.includes(flag));
  assert(!args.some(arg => ["--mount", "--volume", "--privileged", "--publish", "--env-file"].includes(arg)));
  assert(!args.includes("run")); // create and inspect precede start.
  assert.throws(() => containerCreateArgs(plan, "--privileged", "wrong"));
});

test("untrusted image configuration and malformed worker output do not pass preflight", () => {
  const plan = makeLabPlan(digest); plan.imageId = `sha256:${"b".repeat(64)}`;
  const image = { Id: plan.imageId, Os: "linux", Architecture: "amd64",
    Config: { Labels: { "org.agentrepro.source-sha256": digest }, Env: ["PATH=/usr/bin"], Volumes: null } };
  verifyImage(JSON.stringify([image]), plan);
  assert.throws(() => verifyImage(JSON.stringify([{ ...image, Config: { ...image.Config, Volumes: { "/host": {} } } }]), plan));
  assert.throws(() => verifyImage(JSON.stringify([{ ...image, Config: { ...image.Config, Env: ["API_KEY=secret"] } }]), plan));
  assert.equal(parseLabOutput("secret raw line\n", digest, digest).invalid, true);
  assert.equal(parseLabOutput("", digest, digest).completed, false);
  assert(same({ a: 1, b: 2 }, { b: 2, a: 1 }));
});

test("a forged isolation grant rejects before checking or invoking any executable", async () => {
  await assert.rejects(executeIsolated({} as IsolationGrant, { root: "/missing", docker: "/missing", socket: "/missing", signal: new AbortController().signal }), /authorization/);
});

test("stopped container settings must prove required restrictions before starting the worker", () => {
  const plan = makeLabPlan(digest); plan.imageId = `sha256:${"b".repeat(64)}`;
  const nonce = "00000000-0000-0000-0000-000000000001";
  const info = { Id: "d".repeat(64), Name: `/agentrepro-${nonce}`, Image: plan.imageId, State: { Status: "created" },
    Mounts: [], Config: { Labels: { "org.agentrepro.run": nonce }, User: "10001:10001", WorkingDir: "/app", Tty: false,
      Entrypoint: ["/usr/local/bin/node"], Cmd: workerArgs(digest, digest), Healthcheck: { Test: ["NONE"] }, Volumes: null,
      Env: ["PATH=/usr/bin", "AGENTREPRO_LAB_WORKER=1", "HOME=/tmp", "TMPDIR=/tmp"] },
    HostConfig: { ReadonlyRootfs: true, NetworkMode: "none", Privileged: false, Init: true,
      Memory: 536870912, MemorySwap: 536870912, NanoCpus: 1000000000, PidsLimit: 64, ShmSize: 16777216,
      CgroupnsMode: "private", IpcMode: "private", RestartPolicy: { Name: "no" }, LogConfig: { Type: "none" },
      PublishAllPorts: false, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: { "/tmp": `rw,noexec,nosuid,nodev,size=${LAB_RESOURCES.tmpfsBytes},mode=1777` } } };
  assert.equal(verifyContainer(JSON.stringify([info]), plan, digest, nonce), info.Id);
  for (const unsafe of [{ Memory: 0 }, { NetworkMode: "host" }, { ReadonlyRootfs: false }, { PidsLimit: -1 },
    { CapAdd: ["SYS_ADMIN"] }, { Binds: ["/:/host"] }, { SecurityOpt: [] }]) {
    assert.throws(() => verifyContainer(JSON.stringify([{ ...info, HostConfig: { ...info.HostConfig, ...unsafe } }]), plan, digest, nonce));
  }
  assert.throws(() => verifyContainer(JSON.stringify([{ ...info, State: { Status: "running" } }]), plan, digest, nonce));
  assert.throws(() => verifyContainer(JSON.stringify([{ ...info, Config: { ...info.Config, Env: [...info.Config.Env, "API_KEY=private"] } }]), plan, digest, nonce));
});

test("self-check has a separate fixed schedule and exact approval without smoke readiness flags", () => {
  const plan = makeSelfCheckPlan(digest);
  assert.throws(() => authorizeIsolation(plan, digest, digest, true), /not authorized/);
  assert.throws(() => validateSelfCheckPlan(makeLabPlan(digest)));
  assert.throws(() => validateLabPlan(plan));
  assert.throws(() => validateSelfCheckPlan({ ...plan, batchCaps: { ...plan.batchCaps, rpcRequests: 3 } }));
  assert.throws(() => validateSelfCheckPlan({ ...plan, schedule: ["runtime", "cancel", "deadline"] }));
  plan.imageId = `sha256:${"b".repeat(64)}`;
  plan.executionAuthorized = true;
  assert.throws(() => authorizeIsolation(plan, digest, "c".repeat(64), true), /not authorized/);
  const grant = authorizeIsolation(plan, digest, digest, true);
  const approved = consumeIsolation(grant);
  const args = containerCreateArgs(approved.plan, approved.digest, "00000000-0000-0000-0000-000000000001");
  assert.deepEqual(args.slice(-4), workerArgs(digest, digest, true));
});

test("the development comparison fixes six slots, rejects altered plans and requires exact approval", () => {
  const plan = makeComparePlan(digest);
  assert.deepEqual(plan.schedule.map(item => item.unitId), [
    "healthy-b0", "healthy-b2", "stdout-noise-b2", "stdout-noise-b0", "stderr-log-b0", "stderr-log-b2",
  ]);
  assert.deepEqual(plan.resources, LAB_RESOURCES);
  assert.deepEqual(plan.unitLimits, DISCOVERY_LIMITS);
  assert.equal(plan.batchCaps.processStarts, 6);
  assert.equal(plan.batchCaps.rpcRequests, 12);
  assert.equal(plan.batchCaps.toolCalls, 0);
  assert.equal(plan.batchCaps.unitTimeMs, 39000);
  assert.throws(() => validateLabPlan(plan));
  assert.throws(() => validateComparePlan(makeLabPlan(digest)));
  assert.throws(() => validateComparePlan({ ...plan, schedule: [...plan.schedule].reverse() }));
  assert.throws(() => validateComparePlan({ ...plan, batchCaps: { ...plan.batchCaps, toolCalls: 1 } }));
  assert.throws(() => authorizeIsolation(plan, digest, digest, true), /not authorized/);
  plan.executionAuthorized = true;
  plan.imageId = `sha256:${"b".repeat(64)}`;
  plan.readiness = { environmentReviewed: true, fixtureLabelsReviewed: true, runtimeArtifactsFrozen: true, resourceEnforcementReviewed: true };
  assert.throws(() => authorizeIsolation(plan, digest, "c".repeat(64), true), /not authorized/);
  const approved = consumeIsolation(authorizeIsolation(plan, digest, digest, true));
  const args = containerCreateArgs(approved.plan, approved.digest, "00000000-0000-0000-0000-000000000001");
  assert.deepEqual(args.slice(-4), [...workerArgs(digest, digest), "compare"]);
});

test("comparison accepts a bounded B0 log prefix and rejects mixed or attributed records", () => {
  const sessionId = randomUUID();
  const event: EvidenceEvent = { id: "E0001", sessionId, atMs: 0, type: "authorized", stage: "policy", redaction: "metadata_only", data: {} };
  const budget = new UnitBudget(DISCOVERY_LIMITS, () => 0);
  budget.recordEvent();
  budget.completeExecution();
  const artifactBytes = Buffer.byteLength(renderSdkLog([event]));
  budget.recordArtifacts(artifactBytes);
  const run = { schemaVersion: "1", toolVersion: VERSION, protocolVersion: PROTOCOL_VERSION, scope: "harness_execution",
    configurationFidelity: "explicit_target_only", sessionId, isolation: "container_candidate", events: [event], budget: budget.snapshot(),
    runtime: { platform: "linux", architecture: "x64", nodeMajor: 22 },
    limits: { maxWallTimeMs: 5000, maxOutputBytes: 1048576, maxLineBytes: 262144, maxEvents: 2048 } };
  const record = { type: "unit", ...compareSchedule()[0]!, run, artifactBytes };
  const raw = JSON.stringify(record) + "\n";
  const prefix = parseLabOutput(raw, digest, digest, "compare");
  assert.equal(prefix.invalid, false);
  assert.equal(prefix.units.length, 1);
  assert.equal(prefix.completed, false);
  assert.equal(parseLabOutput(raw, digest, digest).invalid, true);
  for (const invalid of [
    { ...record, baselineId: "B2" },
    { ...record, run: { ...run, outcome: "healthy", findings: [] } },
    { ...record, artifactBytes: artifactBytes + 1 },
  ]) assert.equal(parseLabOutput(JSON.stringify(invalid), digest, digest, "compare").invalid, true);
});

test("the Inspector plan rotates nine fixed slots and binds its prepared dependency lock", () => {
  const plan = makeInspectorComparePlan(digest);
  assert.deepEqual(plan.schedule.map(item => item.unitId), [
    "healthy-b0", "healthy-b1", "healthy-b2", "stdout-noise-b1", "stdout-noise-b2", "stdout-noise-b0",
    "stderr-log-b2", "stderr-log-b0", "stderr-log-b1",
  ]);
  assert.deepEqual(plan.resources, LAB_RESOURCES);
  assert.deepEqual(plan.unitLimits, DISCOVERY_LIMITS);
  assert.deepEqual([plan.batchCaps.processStarts, plan.batchCaps.rpcRequests, plan.batchCaps.toolCalls, plan.batchCaps.unitTimeMs], [9, 18, 0, 58500]);
  assert.throws(() => validateComparePlan(plan));
  assert.throws(() => validateInspectorComparePlan({ ...plan, schedule: [...plan.schedule].reverse() }));
  assert.throws(() => validateInspectorComparePlan({ ...plan, inspector: { ...plan.inspector, version: "latest" } }));
  assert.throws(() => authorizeIsolation(plan, digest, digest, true), /not authorized/);
  plan.imageId = `sha256:${"b".repeat(64)}`;
  const Config = { Labels: { "org.agentrepro.source-sha256": digest }, Env: ["PATH=/usr/bin"], Volumes: null };
  const image = { Id: plan.imageId, Os: "linux", Architecture: "amd64", Config };
  assert.throws(() => verifyImage(JSON.stringify([image]), plan));
  verifyImage(JSON.stringify([{ ...image, Config: { ...Config, Labels: { ...Config.Labels,
    "org.agentrepro.inspector-version": plan.inspector.version,
    "org.agentrepro.inspector-lock-sha256": plan.inspector.dependencyLockSha256,
  } } }]), plan);
  const args = containerCreateArgs(plan, digest, "00000000-0000-0000-0000-000000000001");
  assert.deepEqual(args.slice(-4), [...workerArgs(digest, digest), "compare-inspector"]);
});

test("a portable case binds all three arms to image inputs and fresh digest approval", () => {
  const input = { schemaVersion: CASE_COMPARE_SCHEMA, caseId: "startup-exit", sourceDigest: digest,
    imageId: `sha256:${"b".repeat(64)}`, target: { entrypoint: "package/index.js", sha256: "c".repeat(64),
      cwd: "inputs", args: ["available", "unavailable"] },
    expected: { kind: "nonzero-exit-before-handshake", exitCode: 1 } };
  const plan = makeCaseComparePlan(input);
  assert.deepEqual(plan.schedule.map(slot => slot.unitId), ["startup-exit-b0", "startup-exit-b1", "startup-exit-b2"]);
  assert.deepEqual([plan.batchCaps.processStarts, plan.batchCaps.rpcRequests, plan.batchCaps.toolCalls], [3, 6, 0]);
  assert.throws(() => makeCaseComparePlan({ ...input, target: { ...input.target, entrypoint: "../index.js" } }));
  assert.throws(() => makeCaseComparePlan({ ...input, executionAuthorized: true }));
  assert.throws(() => authorizeIsolation(plan, digest, "e".repeat(64), true), /not authorized/);
  assert.throws(() => authorizeIsolation(plan, digest, digest, false), /not authorized/);
  assert.throws(() => authorizeIsolation({ ...plan, batchCaps: { ...plan.batchCaps, toolCalls: 1 } }, digest, digest, true), /fixed/);
  const grant = authorizeIsolation(plan, digest, digest, true);
  assert.deepEqual(consumeIsolation(grant).plan, plan);
  assert.throws(() => consumeIsolation(grant));
  const args = containerCreateArgs(plan, digest, "00000000-0000-0000-0000-000000000001");
  assert(args.includes("--network=none"));
  assert(!args.includes("--mount"));
  assert.equal(args.at(-2), "compare-case");
  assert.deepEqual(decodeCaseComparison(args.at(-1)!), { caseId: input.caseId, repetitions: 1, sourceDigest: digest,
    target: { ...input.target, runtime: "node" } });
  const repeated = makeCaseComparePlan({ ...input, repetitions: 3 });
  assert.equal(repeated.schedule.length, 9);
  assert.deepEqual(repeated.schedule.slice(0, 3).map(slot => slot.unitId),
    ["startup-exit-r1-b0", "startup-exit-r1-b1", "startup-exit-r1-b2"]);
  assert.deepEqual(repeated.schedule.map(slot => "baselineId" in slot ? slot.baselineId : undefined),
    ["B0", "B1", "B2", "B1", "B2", "B0", "B2", "B0", "B1"]);
  assert.equal(repeated.batchCaps.runUnits, 9);
  assert.equal(repeated.batchCaps.toolCalls, 0);
  assert.throws(() => makeCaseComparePlan({ ...input, target: { ...input.target, runtime: "python", entrypoint: "target/main.py" } }));
});

test("the Inspector relay policy permits one legacy discovery and rejects probes, paging and calls", () => {
  const budget = new UnitBudget(DISCOVERY_LIMITS, () => 0);
  const policy = new InspectorDiscoveryPolicy(budget);
  const events = new EvidenceStore(DISCOVERY_LIMITS.maxEvents, budget);
  const transport = { stage: "protocol" as Stage };
  const initialize = { jsonrpc: "2.0" as const, id: 0, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION } };
  const list = { jsonrpc: "2.0" as const, id: 1, method: "tools/list" };
  assert.throws(() => policy.allow({ ...initialize, method: "server/discover" }, transport));
  assert.throws(() => policy.allow({ ...initialize, params: { protocolVersion: "2026-07-28" } }, transport));
  assert.throws(() => policy.allow(list, transport));
  policy.allow(initialize, transport);
  policy.observe({ jsonrpc: "2.0", id: 0, result: { protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } } }, events);
  policy.allow({ jsonrpc: "2.0", method: "notifications/initialized" }, transport);
  assert.throws(() => policy.allow({ ...list, params: { cursor: "next" } }, transport));
  policy.allow(list, transport);
  assert.equal(transport.stage, "discovery");
  policy.observe({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "synthetic", inputSchema: { type: "object" } }] } }, events);
  assert.deepEqual(events.events.map(event => event.type), ["protocol_established", "discovery_succeeded"]);
  assert.throws(() => policy.allow({ ...list, id: 2 }, transport));
  assert.throws(() => policy.allow({ ...list, id: 2, method: "tools/call" }, transport));
  assert.deepEqual(budget.snapshot().denied, ["toolCalls"]);
  assert.equal(budget.snapshot().used.toolCalls, 0);
});

test("the explicit logging profile reserves only each arm's authorized RPCs under the shared ceiling", () => {
  const caseId = "dev-inspector-logging";
  const input = { schemaVersion: CASE_COMPARE_SCHEMA, caseId, sourceDigest: digest,
    imageId: `sha256:${"b".repeat(64)}`, target: { runtime: "node", entrypoint: "target/server.mjs", sha256: "c".repeat(64), cwd: "target", args: [] },
    expected: { kind: "healthy-tools", toolCount: 1 } };
  assert.equal(makeCaseComparePlan(input).batchCaps.rpcRequests, 6);
  const plan = makeCaseComparePlan({ ...input, profileId: INSPECTOR_LOGGING_PROFILE });
  assert.equal(plan.unitLimits.maxRpcRequests, 3);
  assert.equal(plan.batchCaps.rpcRequests, 7);
  assert.equal(plan.batchCaps.toolCalls, 0);
  assert.equal(makeCaseComparePlan({ ...input, profileId: INSPECTOR_LOGGING_PROFILE, repetitions: 3 }).batchCaps.rpcRequests * 5, 105);
  assert.throws(() => makeCaseComparePlan({ ...input, profileId: "unrecognized" }));
  assert.throws(() => authorizeIsolation(plan, digest, undefined, true), /not authorized/);
  assert.throws(() => authorizeIsolation({ ...plan, batchCaps: { ...plan.batchCaps, rpcRequests: 9 } }, digest, digest, true), /fixed/);
  const approved = consumeIsolation(authorizeIsolation(plan, digest, digest, true));
  const args = containerCreateArgs(approved.plan, digest, "00000000-0000-0000-0000-000000000001");
  assert.equal(decodeCaseComparison(args.at(-1)!).profileId, INSPECTOR_LOGGING_PROFILE);
  assert.throws(() => fixtureBatch("compare-inspector", undefined, 1, INSPECTOR_LOGGING_PROFILE));

  const batch = new BudgetLedger("batch", plan.batchCaps, plan.maxBatchWallTimeMs, () => 0);
  const casePool = new BudgetLedger(caseId, plan.batchCaps, plan.maxBatchWallTimeMs, () => 0);
  for (const baselineId of ["B0", "B1", "B2"] as const) {
    const allowance = discoveryRpcAllowance(baselineId, INSPECTOR_LOGGING_PROFILE);
    const unit = batch.openUnit(plan.unitLimits, casePool, allowance);
    assert.equal(unit.limits.maxRpcRequests, 3);
    assert.equal(batch.snapshot().reserved.rpcRequests, baselineId === "B1" ? 3 : 2);
    for (let id = 0; id < allowance; id++) {
      unit.beforeRequest(id);
      unit.requestWritten();
      unit.settleRequest(id);
    }
    assert.throws(() => unit.beforeRequest(allowance), /rpcRequests/);
    unit.close();
  }
  assert.equal(batch.snapshot().used.rpcRequests, 7);
  assert.equal(batch.snapshot().reserved.rpcRequests, 0);
  assert.deepEqual(batch.snapshot().used, casePool.snapshot().used);
});

test("Inspector may set debug logging once, after initialization and before discovery in the logging profile", () => {
  const initialize = { jsonrpc: "2.0" as const, id: 0, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION } };
  const initialized = { jsonrpc: "2.0" as const, method: "notifications/initialized" };
  const setLevel = { jsonrpc: "2.0" as const, id: 1, method: "logging/setLevel", params: { level: "debug" } };
  const list = { jsonrpc: "2.0" as const, id: 2, method: "tools/list" };
  const start = (allowLogging: boolean, loggingAdvertised: boolean) => {
    const budget = new UnitBudget(allowLogging ? INSPECTOR_LOGGING_LIMITS : DISCOVERY_LIMITS, () => 0);
    const policy = new InspectorDiscoveryPolicy(budget, allowLogging);
    const evidence = new EvidenceStore(budget.limits.maxEvents, budget);
    const transport = { stage: "protocol" as Stage };
    policy.allow(initialize, transport);
    policy.observe({ jsonrpc: "2.0", id: 0, result: { protocolVersion: PROTOCOL_VERSION,
      capabilities: loggingAdvertised ? { tools: {}, logging: {} } : { tools: {} },
      serverInfo: { name: "synthetic", version: "1" } } }, evidence);
    return { budget, policy, evidence, transport };
  };
  const { budget, policy, evidence, transport } = start(true, true);
  assert.throws(() => policy.allow(setLevel, transport), { rejection: { method: "logging/setLevel", reason: "logging_out_of_order" } });
  policy.allow(initialized, transport);
  assert.throws(() => policy.allow({ ...setLevel, params: { level: "info" } }, transport),
    { rejection: { method: "logging/setLevel", reason: "logging_invalid_request" } });
  policy.allow(setLevel, transport);
  assert.equal(transport.stage, "protocol");
  policy.observe({ jsonrpc: "2.0", id: 1, result: {} }, evidence);
  assert.throws(() => policy.allow({ ...setLevel, id: 3 }, transport),
    { rejection: { method: "logging/setLevel", reason: "logging_duplicate" } });
  policy.allow(list, transport);
  policy.observe({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "example", inputSchema: { type: "object" } }] } }, evidence);
  assert.equal(evidence.events.at(-1)?.data.toolCount, 1);
  assert.throws(() => policy.allow({ ...list, method: "tools/call", params: { name: "private-placeholder" } }, transport), error => {
    assert.ok(error instanceof InspectorRequestRejected);
    assert.deepEqual(error.rejection, { method: "tools/call", reason: "tool_call_not_allowed" });
    return true;
  });
  assert.deepEqual(budget.snapshot().denied, ["toolCalls"]);
  assert.equal(budget.snapshot().used.toolCalls, 0);

  const legacy = start(false, true);
  legacy.policy.allow(initialized, legacy.transport);
  assert.throws(() => legacy.policy.allow(setLevel, legacy.transport), { rejection: { reason: "logging_not_authorized", method: "logging/setLevel" } });
  const unadvertised = start(true, false);
  unadvertised.policy.allow(initialized, unadvertised.transport);
  assert.throws(() => unadvertised.policy.allow(setLevel, unadvertised.transport), { rejection: { reason: "logging_not_advertised", method: "logging/setLevel" } });
  const afterDiscovery = start(true, true);
  afterDiscovery.policy.allow(initialized, afterDiscovery.transport);
  afterDiscovery.policy.allow(list, afterDiscovery.transport);
  assert.throws(() => afterDiscovery.policy.allow(setLevel, afterDiscovery.transport), { rejection: { reason: "logging_out_of_order", method: "logging/setLevel" } });
});

test("worker output accepts a billed B1 logging RPC and enforces the profile on each arm", () => {
  const caseId = "dev-inspector-logging";
  const profile = INSPECTOR_LOGGING_PROFILE;
  const { schedule, unitLimits } = fixtureBatch("compare-case", caseId, 1, profile);
  const inspector: InspectorResult = { schemaVersion: "agentrepro.inspector-output.v1", inspectorVersion: "2.15.0", status: "listed",
    exitCode: 0, toolCount: 1, errorCode: null, stdoutBytes: 1, stderrBytes: 0, clientStarts: 1, relayConnections: 1,
    trafficRejected: false, cleanupCompleted: true };
  const result = (index: 0 | 1, methods: NonNullable<EvidenceEvent["data"]["method"]>[]) => {
    const budget = new UnitBudget(unitLimits, () => 0);
    const evidence = new EvidenceStore(unitLimits.maxEvents, budget);
    for (const [id, method] of methods.entries()) {
      budget.beforeRequest(id);
      budget.requestWritten();
      budget.settleRequest(id);
      evidence.add("message_sent", "protocol", { method, messageKind: "request", requestId: `request-${id + 1}` });
    }
    evidence.add("discovery_succeeded", "discovery", { toolCount: 1 });
    budget.observeOutput(1);
    budget.completeExecution();
    const artifacts = index === 0 ? [renderSdkLog(evidence.events)] : Object.values(inspectorFiles(inspector, evidence.events));
    const artifactBytes = artifacts.reduce((sum, file) => sum + Buffer.byteLength(file), 0);
    budget.recordArtifacts(artifactBytes);
    const slot = schedule[index]!;
    return { type: "unit", ...slot, artifactBytes, ...(index === 1 ? { inspector } : {}), run: {
      schemaVersion: "1", toolVersion: VERSION, protocolVersion: PROTOCOL_VERSION, scope: "harness_execution",
      configurationFidelity: "explicit_target_only", sessionId: evidence.sessionId, isolation: "container_candidate",
      events: evidence.events, budget: budget.snapshot(), runtime: { platform: "linux", architecture: "x64", nodeMajor: 22 },
      limits: { maxWallTimeMs: 5000, maxOutputBytes: 1048576, maxLineBytes: 262144, maxEvents: 2048 },
    } };
  };
  const b0 = result(0, ["initialize", "tools/list"]);
  const b1 = result(1, ["initialize", "logging/setLevel", "tools/list"]);
  const prefix = [b0, b1].map(record => JSON.stringify(record)).join("\n");
  const parsed = parseLabOutput(prefix, digest, digest, "compare-case", caseId, 1, profile);
  assert.equal(parsed.invalid, false);
  assert.equal(parsed.units.length, 2);
  assert.equal(parseLabOutput(prefix, digest, digest, "compare-case", caseId, 1).invalid, true);
  const extraB0 = result(0, ["initialize", "tools/list", "tools/list"]);
  assert.equal(parseLabOutput(JSON.stringify(extraB0), digest, digest, "compare-case", caseId, 1, profile).invalid, true);
  const repeatedLogging = result(1, ["initialize", "logging/setLevel", "logging/setLevel"]);
  assert.equal(parseLabOutput([b0, repeatedLogging].map(record => JSON.stringify(record)).join("\n"), digest, digest,
    "compare-case", caseId, 1, profile).invalid, true);
});

test("the revised formal suite binds all 45 assignments and 105 RPCs and requires its own approval", async () => {
  const cases = (profileId?: typeof INSPECTOR_LOGGING_PROFILE) => Array.from({ length: 5 }, (_, index) => {
    const plan = makeCaseComparePlan({ schemaVersion: CASE_COMPARE_SCHEMA, caseId: `formal-${index}`, sourceDigest: digest,
      imageId: `sha256:${String(index + 1).repeat(64)}`, repetitions: 3, ...(profileId && { profileId }),
      target: { runtime: "node", entrypoint: "target/server.mjs", sha256: digest, cwd: "target", args: [] },
      expected: index === 0 ? { kind: "healthy-tools", toolCount: 1 } : { kind: "spawn-error", reason: "EACCES" } });
    return { input: plan.caseInput, inputSha256: sha256(JSON.stringify(plan.caseInput)), schedule: plan.schedule };
  });
  const common = { mcpProtocolVersion: PROTOCOL_VERSION, nodeVersion: LAB_NODE, sourceDigest: digest,
    reviewSha256: digest, sourcesSha256: digest, protocolSha256: digest, oracleSha256: digest, preparationSha256: digest,
    baselineIds: ["B0", "B1", "B2"], inspector: INSPECTOR_BASELINE, resources: LAB_RESOURCES, controlLimits: CONTROL_LIMITS,
    onIncomplete: "stop_and_keep_remaining_assignments", retries: 0 };
  const legacy = { ...common, schemaVersion: "agentrepro.lab.formal-discovery.v1", protocolRevision: FORMAL_DISCOVERY_REVISION,
    profileId: "P_DISCOVERY", unitLimits: DISCOVERY_LIMITS, limits: FORMAL_DISCOVERY_CAPS, cases: cases() };
  const revised = { ...common, schemaVersion: FORMAL_DISCOVERY_LOGGING_SCHEMA, protocolRevision: FORMAL_DISCOVERY_LOGGING_REVISION,
    profileId: INSPECTOR_LOGGING_PROFILE, unitLimits: INSPECTOR_LOGGING_LIMITS, limits: FORMAL_DISCOVERY_LOGGING_CAPS,
    previousRun: { planSha256: digest, acceptanceSha256: digest, observedCaseId: "formal-0", exportedUnits: 2 },
    developmentAcceptanceSha256: digest, cases: cases(INSPECTOR_LOGGING_PROFILE) };
  assert.equal(validateFormalDiscovery(legacy).limits.rpcRequests, 90);
  const parsed = validateFormalDiscovery(revised);
  assert.deepEqual([parsed.limits.runUnits, parsed.limits.rpcRequests, parsed.limits.toolCalls], [45, 105, 0]);
  assert.equal(parsed.cases.flatMap(item => item.schedule).length, 45);
  assert.throws(() => validateFormalDiscovery({ ...revised, limits: { ...revised.limits, rpcRequests: 135 } }), /resource limits/);
  assert.throws(() => validateFormalDiscovery({ ...legacy, cases: revised.cases }), /resource limits/);
  assert.throws(() => validateFormalDiscovery({ ...revised, cases: legacy.cases }), /resource limits/);
  assert.throws(() => validateFormalDiscovery({ ...revised, previousRun: { ...revised.previousRun, observedCaseId: "formal-1" } }), /healthy case/);
  const [first, ...rest] = revised.cases;
  assert.throws(() => validateFormalDiscovery({ ...revised, cases: [{ ...first!, schedule: [...first!.schedule].reverse() }, ...rest] }), /schedule/);
  await assert.rejects(runFormalDiscovery(parsed, digest, { root: "/", docker: "/unused-docker", socket: "/unused-socket",
    out: "/unused-output", approve: "b".repeat(64), yes: true, signal: new AbortController().signal }), /approve its exact SHA-256/);
});

test("runtime evidence must match effective memory and swap limits for the observed cgroup version", () => {
  const evidence: RuntimeEvidence = {
    kernelReadAttempts: 12, kernelReadLimitHit: false,
    uid: 10001, gid: 10001, capabilitiesDropped: true, noNewPrivileges: true,
    network: "loopback_only", dockerSocketAbsent: true, rootMountReadOnly: true, appWriteOpen: "read_only_error",
    tmpfsBytes: LAB_RESOURCES.tmpfsBytes, sharedMemoryBytes: LAB_RESOURCES.sharedMemoryBytes,
    tmpfsMountRestricted: true, tmpfsWriteAndCleanup: true,
    cgroup: { version: "1", cpuQuotaUs: 100000, cpuPeriodUs: 100000, pidsLimit: 64,
      memoryLimitBytes: LAB_RESOURCES.memoryBytes, memoryAndSwapLimitBytes: LAB_RESOURCES.memoryBytes, swapLimitBytes: null },
  };
  assert(Object.values(runtimeChecks(evidence)).every(Boolean));
  evidence.cgroup.memoryAndSwapLimitBytes = null;
  assert.equal(runtimeChecks(evidence).memoryAndSwap, false);
  evidence.cgroup.version = "2";
  evidence.cgroup.swapLimitBytes = 0;
  assert.equal(runtimeChecks(evidence).memoryAndSwap, true);
  evidence.cgroup.cpuQuotaUs = null;
  assert.equal(runtimeChecks(evidence).cpu, false);
  evidence.appWriteOpen = "other_error";
  assert.equal(runtimeChecks(evidence).readOnlyRoot, false);
});

test("a successful container exit alone cannot pass self-check or fill in missing usage", () => {
  const report = assessSelfCheck(makeSelfCheckPlan(digest), digest, {
    stdout: "", status: "completed", removalAcknowledged: true, removalVerified: true,
    pendingContainerName: null, failureReason: "none", daemonCgroupVersion: "1",
    containerPreflightPassed: true, containerStartAttempts: 1,
    control: { commands: 8, managementMs: 400, attachMs: 4000, cleanupMs: 200, outputBytes: 5000, batchElapsedMs: 4200 },
  }, false).report;
  assert.equal(report.status, "incomplete");
  assert.equal(report.ledger, null);
  assert(report.probes.every(probe => probe.checks === null));
});
