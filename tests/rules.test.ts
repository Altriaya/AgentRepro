import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnose, ruleCatalog } from "../src/diagnosis/rules.js";
import { EvidenceStore } from "../src/evidence/store.js";
import { PROTOCOL_VERSION, VERSION, type Outcome, type RunResult } from "../src/model.js";
import { describeComparison } from "../src/reporting/comparison.js";
import { describeDiagnosis } from "../src/reporting/summary.js";

function savedRun(evidence: EvidenceStore, outcome: Outcome): RunResult {
  return {
    schemaVersion: "1", toolVersion: VERSION, sessionId: evidence.sessionId, scope: "harness_execution",
    configurationFidelity: "explicit_target_only", protocolVersion: PROTOCOL_VERSION, outcome,
    events: evidence.events, findings: diagnose(evidence.events),
    limits: { maxWallTimeMs: 5000, maxOutputBytes: 1048576, maxLineBytes: 262144, maxEvents: 2048 },
  };
}

test("stderr is a counterexample to stdout pollution, not proof of a protocol fault", () => {
  const evidence = new EvidenceStore();
  evidence.add("stream_bytes", "protocol", { stream: "stderr", bytes: 512 });
  assert.deepEqual(diagnose(evidence.events), []);
});

test("timeouts, incomplete lines and unknown failures never become confirmed root causes", () => {
  const evidence = new EvidenceStore();
  evidence.add("stdout_incomplete", "protocol", { bytes: 128, reason: "missing_newline" });
  evidence.add("deadline_exceeded", "protocol");
  evidence.add("operation_failed", "protocol", { reason: "sdk_rejected" });
  const findings = diagnose(evidence.events);
  assert(findings.length > 0);
  assert(!findings.some(finding => finding.verdict === "confirmed"));
  assert(!findings.some(finding => finding.ruleId === "stdio.invalid-output"));
  const summary = describeDiagnosis(savedRun(evidence, "inconclusive"), "zh-CN").join("\n");
  assert.match(summary, /^MCP 握手阶段超时/);
  assert.match(summary, /等待的具体原因待查/);
});

test("every rule documents evidence, a counterexample and a next experiment", () => {
  for (const rule of Object.values(ruleCatalog)) {
    assert(rule.appliesWhen.length > 0);
    assert(rule.necessaryEvidence.length > 0);
    assert(rule.counterexamples.length > 0);
    assert(rule.nextExperiment.length > 0);
  }
});

test("a discovery error needs the alias of the advertised tools/list request", () => {
  const evidence = new EvidenceStore();
  evidence.add("protocol_established", "protocol", { protocolVersion: "2025-11-25" });
  evidence.add("message_sent", "discovery", { direction: "client_to_server", method: "tools/list", messageKind: "request", requestId: "request-1" });
  evidence.add("message_received", "discovery", { direction: "server_to_client", messageKind: "error", requestId: "request-2", errorCode: -32603 });
  assert.deepEqual(diagnose(evidence.events), []);
  evidence.add("message_received", "discovery", { direction: "server_to_client", messageKind: "error", requestId: "request-1", errorCode: -32603 });
  assert.deepEqual(diagnose(evidence.events).map(finding => [finding.ruleId, finding.evidenceIds]), [
    ["discovery.request-error", ["E0004"]],
  ]);
  evidence.add("operation_failed", "discovery", { reason: "sdk_rejected" });
  const summary = describeDiagnosis(savedRun(evidence, "failed"), "zh-CN").join("\n");
  assert.match(summary, /^MCP 工具发现失败/);
  assert.match(summary, /-32603（服务内部错误）/);
  assert.match(summary, /先看服务端处理 tools\/list 时的日志和异常栈/);
  assert.match(summary, /依据 E0002, E0004/);
  assert.doesNotMatch(summary, /E0003|E0005/);
});

test("diagnosis describes a successful empty tool list without suggesting a repair", () => {
  const evidence = new EvidenceStore();
  evidence.add("protocol_established", "protocol", { protocolVersion: PROTOCOL_VERSION });
  evidence.add("discovery_succeeded", "discovery", { toolCount: 0, toolCalls: 0 });
  const summary = describeDiagnosis(savedRun(evidence, "healthy"), "zh-CN").join("\n");
  assert.match(summary, /^MCP 已执行的检查通过/);
  assert.match(summary, /返回 0 个工具/);
  assert.doesNotMatch(summary, /先查|失败/);
});

test("spontaneous nonzero exit before handshake is confirmed, while cleanup exits are not startup failures", () => {
  const evidence = new EvidenceStore();
  evidence.add("process_started", "launch", { processStarts: 1 });
  evidence.add("process_exited", "protocol", { exitCode: 1 });
  const findings = diagnose(evidence.events);
  assert.deepEqual(findings.map(finding => [finding.ruleId, finding.verdict, finding.evidenceIds]), [
    ["launch.exit-before-handshake", "confirmed", ["E0002"]],
  ]);
  const cleanup = new EvidenceStore();
  cleanup.add("process_exited", "cleanup", { exitCode: 1 });
  assert.deepEqual(diagnose(cleanup.events), []);
});

function discoveryReport(result: "error" | "empty" | "wrong-id" | "handshake-only"): RunResult {
  const evidence = new EvidenceStore();
  evidence.add("process_started", "launch", { processStarts: 1 });
  evidence.add("protocol_established", "protocol", { protocolVersion: PROTOCOL_VERSION });
  if (result === "handshake-only") return savedRun(evidence, "healthy");
  evidence.add("message_sent", "discovery", {
    direction: "client_to_server", method: "tools/list", messageKind: "request", requestId: "request-2",
  });
  if (result === "error") {
    evidence.add("message_received", "discovery", {
      direction: "server_to_client", messageKind: "error", requestId: "request-2", errorCode: -32603,
    });
    return savedRun(evidence, "failed");
  }
  evidence.add("message_received", "discovery", {
    direction: "server_to_client", messageKind: "response", requestId: result === "wrong-id" ? "request-3" : "request-2",
  });
  evidence.add("discovery_succeeded", "discovery", { toolCount: 0, toolCalls: 0 });
  return savedRun(evidence, "healthy");
}

test("report comparison requires matching discovery evidence and accepts an empty tool list", () => {
  const before = discoveryReport("error");
  const compare = (after: RunResult): string => describeComparison(before, after, "zh-CN").join("\n");

  const empty = compare(discoveryReport("empty"));
  assert.deepEqual(empty.split("\n").slice(0, 2), [
    "报告对照 · 目标和运行条件待核对",
    "基准报告显示检查中止（工具发现）。对照报告显示该阶段通过（依据 E0005）。",
  ]);
  assert.match(empty, /返回 0 个工具/);
  assert.match(empty, /依据 E0002, E0003, E0004, E0005/);
  assert.doesNotMatch(empty, /先看服务端|修复验证通过|改动后已通过/);
  const english = describeComparison(before, discoveryReport("empty"), "en");
  assert.equal(english[0], "Report comparison · Targets and run conditions need confirmation");
  assert.match(english[1]!, /The comparison report records tool discovery passing \(evidence E0005\)/);

  const handshakeOnly = compare(discoveryReport("handshake-only"));
  assert.match(handshakeOnly, /对照报告缺少该阶段通过的证据/);
  assert.match(handshakeOnly, /本次记录覆盖启动和握手/);
  const wrongId = compare(discoveryReport("wrong-id"));
  assert.match(wrongId, /对照报告缺少该阶段通过的证据/);
  assert.match(wrongId, /tools\/list 请求 E0003 匹配的成功记录/);
  assert.doesNotMatch(wrongId, /返回 0 个工具/);
});

test("report comparison reports later stops separately from the phase that passed", () => {
  const evidence = new EvidenceStore();
  evidence.add("process_started", "launch", { processStarts: 1 });
  evidence.add("process_exited", "protocol", { exitCode: 1 });
  const startup = savedRun(evidence, "failed");
  const discovery = discoveryReport("error");
  const progressed = describeComparison(startup, discovery, "zh-CN").join("\n");
  assert.match(progressed, /基准报告显示检查中止（MCP 握手）。对照报告显示该阶段通过（依据 E0002）。该次检查随后停在工具发现阶段/);
  assert.match(progressed, /JSON-RPC 错误 -32603/);
  assert.match(progressed, /先看服务端处理 tools\/list/);

  const earlierStop = describeComparison(discovery, startup, "zh-CN").join("\n");
  assert.match(earlierStop, /基准报告显示检查中止（工具发现）。对照报告在更早阶段中止（MCP 握手）/);
});
