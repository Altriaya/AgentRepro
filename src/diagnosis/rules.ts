import type { EvidenceEvent, Finding } from "../model.js";
import { exitBeforeHandshake, toolListReplies } from "../evidence/store.js";

// Every rule has explicit evidence requirements, counterexamples, and a next test.
// Rules consume metadata only; they cannot launch processes or perform I/O.
export const ruleCatalog = {
  "stdio.invalid-output": {
    appliesWhen: "A complete stdout line was received.",
    necessaryEvidence: "SDK JSON-RPC validation or fatal UTF-8 decoding rejected that line.",
    counterexamples: ["stderr logs", "a partial line at timeout", "valid protocol error responses"],
    nextExperiment: "Move ordinary logs to stderr, then repeat the same case.",
  },
  "launch.os-error": {
    appliesWhen: "The OS rejected the authorized process start.",
    necessaryEvidence: "A spawn error event, with a whitelisted OS error code when available.",
    counterexamples: ["a server that starts and exits", "a protocol timeout"],
    nextExperiment: "Check the executable path, permissions, and working directory, then repeat the same case.",
  },
  "launch.exit-before-handshake": {
    appliesWhen: "The target process starts, then exits before the protocol handshake.",
    necessaryEvidence: "A nonzero target exit code during protocol startup before harness cleanup.",
    counterexamples: ["process termination during cleanup", "a successful handshake followed by a tool failure"],
    nextExperiment: "Check the startup inputs and review target stderr privately before repeating the case.",
  },
  "discovery.request-error": {
    appliesWhen: "A tools/list response contains a JSON-RPC error after the protocol handshake.",
    necessaryEvidence: "A JSON-RPC error whose request ID matches the tools/list request.",
    counterexamples: ["an error before initialize", "a tool execution error", "an unmatched response"],
    nextExperiment: "Repeat with the same server version and compare the tools/list request and response identifiers.",
  },
  "timing.deadline": {
    appliesWhen: "The harness wall-clock budget expired.",
    necessaryEvidence: "The harness deadline event at an identified stage.",
    counterexamples: ["explicit cancellation", "a tool returning a timeout string"],
    nextExperiment: "Use a deterministic local fixture with the same deadline before testing a different deadline.",
  },
  "stdio.incomplete-output": {
    appliesWhen: "Observation ended with bytes not terminated by a newline.",
    necessaryEvidence: "The recorder observed a nonempty partial stdout line.",
    counterexamples: ["a complete invalid line", "bytes split across chunks but later completed"],
    nextExperiment: "Repeat while checking that each stdout protocol message is newline-terminated and flushed.",
  },
  "protocol.unsupported-version": {
    appliesWhen: "The initialize response offered a different protocol version.",
    necessaryEvidence: "A version field outside this harness's explicit supported version.",
    counterexamples: ["a malformed initialization result", "a valid response in the supported version"],
    nextExperiment: "Use a harness adapter explicitly tested against the server's protocol version.",
  },
  "execution.incomplete": {
    appliesWhen: "SDK processing or a stream operation failed.",
    necessaryEvidence: "An operation failure at a known stage.",
    counterexamples: ["successful discovery", "stderr alone", "a healthy but empty tool list"],
    nextExperiment: "Repeat against a healthy local fixture, then compare the original target at the same stage.",
  },
  "collection.budget": {
    appliesWhen: "An observation limit was reached.",
    necessaryEvidence: "A byte, line, or event limit event.",
    counterexamples: ["a complete invalid line within budget", "normal stderr logging within budget"],
    nextExperiment: "Reduce target output before repeating; do not infer a root cause from truncated evidence.",
  },
  "cleanup.unverified": {
    appliesWhen: "The supported process group could not be confirmed gone.",
    necessaryEvidence: "The runner exhausted its cleanup deadline or could not signal the process group.",
    counterexamples: ["a confirmed terminated group", "an intentionally detached process outside the supported group"],
    nextExperiment: "Inspect remaining processes locally and verify the target does not detach descendants.",
  },
} as const;

export function diagnose(events: readonly EvidenceEvent[]): Finding[] {
  const findings: Finding[] = [];
  const add = (ruleId: keyof typeof ruleCatalog, matching: EvidenceEvent[], category: Finding["category"], verdict: Finding["verdict"], summary: string, limitations: string[]): void => {
    if (!matching.length) return;
    findings.push({
      id: `F${findings.length + 1}`, ruleId, ruleVersion: "1", category, verdict, summary,
      evidenceIds: matching.map(event => event.id), limitations,
      suggestedExperiments: [ruleCatalog[ruleId].nextExperiment],
    });
  };
  const of = (type: EvidenceEvent["type"]): EvidenceEvent[] => events.filter(event => event.type === type);
  add("stdio.invalid-output", of("stdout_invalid"), "protocol", "confirmed",
    "A complete stdout line was not a valid UTF-8 JSON-RPC message.",
    ["This confirms invalid protocol output in this harness run; it does not identify which component wrote it.", "Raw stdout content was not retained."]);
  add("launch.os-error", of("process_spawn_failed"), "launch", "confirmed",
    "The OS rejected the target process start.",
    ["The recorded OS code describes this attempt; the original host environment may differ."]);
  const earlyExit = exitBeforeHandshake(events);
  if (earlyExit) add("launch.exit-before-handshake", [earlyExit], "launch", "confirmed",
    "The target process exited nonzero before completing the MCP handshake.",
    ["This confirms the early exit in this harness. The exit code alone does not establish the reason.", "Raw stderr was not retained."]);
  const discoveryErrors = toolListReplies(events, "error").filter(event => event.data.errorCode !== undefined);
  if (discoveryErrors.length) add("discovery.request-error", discoveryErrors, "discovery", "confirmed",
    "The tools/list request received a JSON-RPC error response.",
    ["This confirms the discovery response in this harness. The error code does not establish the server's internal cause."]);
  add("timing.deadline", of("deadline_exceeded"), "timing", "inconclusive",
    "The harness execution deadline expired before the checks completed.",
    ["A single timeout cannot establish an internal deadlock, upstream failure, or a concurrency issue."]);
  add("stdio.incomplete-output", of("stdout_incomplete"), "protocol", "supported",
    "Observation ended with a partial stdout line lacking a newline.",
    ["The process may have exited, been cancelled, or been stopped by the harness. The partial content is not retained."]);
  add("protocol.unsupported-version", of("unsupported_protocol"), "protocol", "inconclusive",
    "The server offered a protocol version outside this harness's supported version.",
    ["Lack of adapter coverage is not evidence that the server violates MCP."]);
  const operations = of("operation_failed");
  add("execution.incomplete", operations, operations[0]?.stage === "discovery" ? "discovery" : operations[0]?.stage === "launch" ? "launch" : "protocol", "inconclusive",
    "The SDK or a stream operation could not complete the current check.",
    ["Server error text is omitted. Available metadata does not establish an underlying cause."]);
  add("collection.budget", of("collection_limit"), "collection", "inconclusive",
    "Evidence collection stopped at a configured limit.",
    ["Evidence is incomplete; exceeding a collection limit is not by itself a server protocol defect."]);
  add("cleanup.unverified", of("cleanup_failed"), "cleanup", "supported",
    "The runner could not verify that its process group was fully cleaned up.",
    ["Escaped or detached descendants are outside this slice's process-cleanup coverage."]);
  return findings;
}
