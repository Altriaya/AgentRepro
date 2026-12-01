import type { RunResult } from "../model.js";
import { describeDiagnosis } from "./summary.js";

export function renderReport(run: RunResult): string {
  const has = (type: string): boolean => run.events.some(event => event.type === type);
  const discovery = run.events.find(event => event.type === "discovery_succeeded");
  const lines = [
    "# AgentRepro diagnosis", "",
    ...describeDiagnosis(run).flatMap((line, index) => [index === 0 ? "**" + line + "**" : line, ""]),
    "## Run details", "",
    `- Outcome: **${run.outcome}**`,
    `- Scope: \`${run.scope}\``,
    `- Configuration fidelity: \`${run.configurationFidelity}\``,
    `- Transport / protocol: stdio / ${run.protocolVersion}`,
    `- Isolation: ${run.isolation ?? "not recorded"}`,
    `- Session: ${run.sessionId}`, "",
    "## Observed", "",
    `- Process startup: ${has("process_started") ? "PASS" : "not established"}`,
    `- Protocol establishment: ${has("protocol_established") ? "PASS" : "not established"}`,
    `- Tool discovery: ${discovery ? `PASS (${discovery.data.toolCount} tools on the first page)` : "not completed or not advertised"}`,
    "- Tool calls: 0 (startup and discovery authorization only)",
    `- Process group cleanup: ${has("cleanup_completed") ? "verified" : "not verified"}`,
    `- Execution deadline: ${run.limits.maxWallTimeMs} ms (cleanup has a separate bounded allowance)`, "",
    "## Findings", "",
  ];
  if (run.budget) lines.splice(lines.length - 3, 0,
    `- Budget used: ${run.budget.used.processStarts} target start attempts (${run.budget.processStartsSucceeded} started); ${run.budget.used.rpcRequests} RPC attempts (${run.budget.rpcRequestsWritten} written); ${run.budget.used.toolCalls} tool-call attempts.`,
    `- Resource accounting: ${run.budget.observedOutputBytes} observed output bytes; ${run.budget.used.events} events; ${run.budget.totalMs} ms execution + cleanup total.`,
    `- Budget stop reasons: ${run.budget.denied.length ? run.budget.denied.join(", ") : "none recorded"}.`);
  if (!run.findings.length) lines.push(run.outcome === "healthy"
    ? "No fault was observed during the checks performed. This does not establish tool execution or business success."
    : "No root cause was established. Inspect the stop or cancellation events.", "");
  for (const finding of run.findings) {
    lines.push(`### ${finding.id}: ${finding.summary}`, "",
      `- Evidence level: **${finding.verdict.toUpperCase()}**`,
      `- Rule: ${finding.ruleId}@${finding.ruleVersion}`,
      `- Evidence: ${finding.evidenceIds.join(", ")}`, "",
      ...finding.limitations.map(value => `- Limitation: ${value}`),
      ...finding.suggestedExperiments.map(value => `- Next experiment: ${value}`), "");
  }
  lines.push("## Not established", "",
    "- Behavior of a real Codex or Claude Code host session.",
    "- Tool execution, business assertions, concurrency, or upstream behavior.",
    "- Protocol versions other than 2025-11-25 or transports other than local stdio.", "",
    "## Data and reuse", "",
    "Only whitelisted metadata is saved. Arguments, local paths, environment values, server text, tool names, schemas, and message bodies are not included.", "",
    "Review every file before sharing. Checksums detect changes; they do not authenticate this report. This initial slice does not yet implement live or offline replay.", "");
  return lines.join("\n");
}
