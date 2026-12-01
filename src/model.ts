import type { BudgetReason, BudgetSnapshot } from "./policy/budget.js";
export const VERSION = "0.1.0-dev.0";
export const PROTOCOL_VERSION = "2025-11-25";
export const MAX_TARGET_ARGUMENTS = 128;
export const FILESYSTEM_DIRECTORY_REASONS = ["missing", "not-directory", "permission", "unresolved", "unverified"] as const;

export type FilesystemDirectoryReason = typeof FILESYSTEM_DIRECTORY_REASONS[number];
export interface FilesystemDirectoryCheck {
  total: number;
  issues: { index: number; reason: FilesystemDirectoryReason }[];
}

export interface ConfigurationObservations {
  missingNodeEntrypointIndex?: number | undefined;
  filesystemDirectories?: FilesystemDirectoryCheck | undefined;
}

export type Stage = "policy" | "launch" | "protocol" | "discovery" | "cleanup";
export type Verdict = "confirmed" | "supported" | "inconclusive";
export type Outcome = "healthy" | "failed" | "inconclusive" | "cancelled";
export type EventType =
  | "authorized" | "process_started" | "process_spawn_failed"
  | "stream_bytes" | "message_sent" | "message_received"
  | "stdout_invalid" | "stdout_incomplete" | "unsupported_protocol"
  | "protocol_established" | "discovery_succeeded" | "operation_failed"
  | "deadline_exceeded" | "cancelled" | "collection_limit"
  | "process_exited" | "cleanup_completed" | "cleanup_failed";

// Only program-owned enums, counts, and aliases belong here. Never raw server text.
export interface EventData {
  direction?: "client_to_server" | "server_to_client" | "none" | undefined;
  stream?: "stdout" | "stderr" | undefined;
  bytes?: number | undefined;
  method?: "initialize" | "notifications/initialized" | "logging/setLevel" | "tools/list" | "ping" | "other" | undefined;
  requestId?: string | undefined;
  messageKind?: "request" | "notification" | "response" | "error" | undefined;
  errorCode?: number | undefined;
  reason?: "invalid_json" | "invalid_message" | "invalid_utf8" | "missing_newline"
    | "output_bytes" | "line_bytes" | "event_count" | "sdk_rejected"
    | "stream_io" | "ENOENT" | "EACCES" | "ENOTDIR" | "other" | undefined;
  exitCode?: number | undefined;
  protocolVersion?: typeof PROTOCOL_VERSION | undefined;
  toolCount?: number | undefined;
  processStarts?: number | undefined;
  toolCalls?: number | undefined;
  budgetReason?: BudgetReason | undefined;
}

export interface EvidenceEvent {
  id: string;
  sessionId: string;
  atMs: number;
  type: EventType;
  stage: Stage;
  redaction: "metadata_only";
  data: EventData;
}

export interface Finding {
  id: string;
  ruleId: string;
  ruleVersion: string;
  category: "launch" | "protocol" | "discovery" | "timing" | "collection" | "cleanup";
  verdict: Verdict;
  summary: string;
  evidenceIds: string[];
  limitations: string[];
  suggestedExperiments: string[];
}

export interface RunResult extends ConfigurationObservations {
  schemaVersion: "1";
  toolVersion: typeof VERSION;
  sessionId: string;
  scope: "harness_execution";
  configurationFidelity: "explicit_target_only";
  protocolVersion: typeof PROTOCOL_VERSION;
  outcome: Outcome;
  events: EvidenceEvent[];
  findings: Finding[];
  limits: { maxWallTimeMs: number; maxOutputBytes: number; maxLineBytes: number; maxEvents: number };
  budget?: BudgetSnapshot | undefined;
  isolation?: "none" | "container_candidate" | undefined;
  runtime?: { platform: "darwin" | "linux" | "other"; architecture: "arm64" | "x64" | "other"; nodeMajor: number } | undefined;
}

export class InputError extends Error {
  constructor(message: string) { super(message); this.name = "InputError"; }
}

export class RunStopped extends Error {
  constructor() { super("Execution stopped; see structured evidence."); }
}
