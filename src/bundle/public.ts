import { z } from "zod/v4";
import { FILESYSTEM_DIRECTORY_REASONS, InputError, MAX_TARGET_ARGUMENTS, PROTOCOL_VERSION, VERSION, type RunResult } from "../model.js";
import { COUNTERS } from "../policy/budget.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const eventDataSchema = z.strictObject({
  direction: z.enum(["client_to_server", "server_to_client", "none"]).optional(),
  stream: z.enum(["stdout", "stderr"]).optional(), bytes: count.optional(),
  method: z.enum(["initialize", "notifications/initialized", "logging/setLevel", "tools/list", "ping", "other"]).optional(),
  requestId: z.string().regex(/^request-[1-9][0-9]{0,5}$/).optional(),
  messageKind: z.enum(["request", "notification", "response", "error"]).optional(),
  errorCode: z.number().int().min(-2147483648).max(2147483647).optional(),
  reason: z.enum(["invalid_json", "invalid_message", "invalid_utf8", "missing_newline", "output_bytes", "line_bytes", "event_count", "sdk_rejected", "stream_io", "ENOENT", "EACCES", "ENOTDIR", "other"]).optional(),
  exitCode: z.number().int().min(0).max(2147483647).optional(),
  protocolVersion: z.literal(PROTOCOL_VERSION).optional(),
  toolCount: count.optional(), processStarts: z.literal(1).optional(), toolCalls: z.literal(0).optional(),
  budgetReason: z.enum([...COUNTERS, "concurrency", "lineBytes", "wallTime", "phase"]).optional(),
});

export const CountsSchema = z.strictObject(Object.fromEntries(COUNTERS.map(key => [key, count])) as Record<typeof COUNTERS[number], typeof count>);
export const BudgetSnapshotSchema = z.strictObject({
  schemaVersion: z.literal("agentrepro.budget.v1"), phase: z.enum(["execution", "cleanup", "complete", "closed"]),
  limits: z.strictObject({
    maxProcessStarts: count, maxToolCalls: count, maxRpcRequests: count, maxControlMessages: count,
    maxServerRequests: count, maxConcurrency: count, maxOutputBytes: count, maxLineBytes: count,
    maxEvents: count, maxArtifactsBytes: count, maxWallTimeMs: count, cleanupAllowanceMs: count,
  }), used: CountsSchema,
  processStartsSucceeded: count, rpcRequestsWritten: count, toolCallsWritten: count,
  peakConcurrency: count, observedOutputBytes: count, executionMs: count, cleanupMs: count, totalMs: count,
  denied: z.array(z.enum([...COUNTERS, "concurrency", "lineBytes", "wallTime", "phase"])).max(14),
});

export const PublicEventSchema = z.strictObject({
  id: z.string().regex(/^E[0-9]{4}$/), sessionId: z.uuid(), atMs: z.number().nonnegative().finite(),
  type: z.enum(["authorized", "process_started", "process_spawn_failed", "stream_bytes", "message_sent", "message_received", "stdout_invalid", "stdout_incomplete", "unsupported_protocol", "protocol_established", "discovery_succeeded", "operation_failed", "deadline_exceeded", "cancelled", "collection_limit", "process_exited", "cleanup_completed", "cleanup_failed"]),
  stage: z.enum(["policy", "launch", "protocol", "discovery", "cleanup"]),
  redaction: z.literal("metadata_only"), data: eventDataSchema,
});

const filesystemDirectoryCheckSchema = z.strictObject({
  total: z.number().int().min(1).max(MAX_TARGET_ARGUMENTS),
  issues: z.array(z.strictObject({
    index: z.number().int().min(0).max(MAX_TARGET_ARGUMENTS - 1),
    reason: z.enum(FILESYSTEM_DIRECTORY_REASONS),
  })).max(MAX_TARGET_ARGUMENTS),
}).refine(check => check.issues.length <= check.total
  && new Set(check.issues.map(issue => issue.index)).size === check.issues.length, "Inconsistent Filesystem directory check");

export const PublicRunSchema = z.strictObject({
  schemaVersion: z.literal("1"), toolVersion: z.literal(VERSION), sessionId: z.uuid(),
  scope: z.literal("harness_execution"), configurationFidelity: z.literal("explicit_target_only"),
  protocolVersion: z.literal(PROTOCOL_VERSION), outcome: z.enum(["healthy", "failed", "inconclusive", "cancelled"]),
  events: z.array(PublicEventSchema).max(2048),
  findings: z.array(z.strictObject({
    id: z.string().regex(/^F[1-9][0-9]*$/), ruleId: z.string().max(100), ruleVersion: z.literal("1"),
    category: z.enum(["launch", "protocol", "discovery", "timing", "collection", "cleanup"]),
    verdict: z.enum(["confirmed", "supported", "inconclusive"]), summary: z.string().max(1000),
    evidenceIds: z.array(z.string().regex(/^E[0-9]{4}$/)).max(2048),
    limitations: z.array(z.string().max(1000)).max(10), suggestedExperiments: z.array(z.string().max(1000)).max(10),
  })).max(20),
  limits: z.strictObject({ maxWallTimeMs: count, maxOutputBytes: count, maxLineBytes: count, maxEvents: count }),
  missingNodeEntrypointIndex: z.number().int().min(0).max(1).optional(),
  filesystemDirectories: filesystemDirectoryCheckSchema.optional(),
  budget: BudgetSnapshotSchema.optional(), isolation: z.enum(["none", "container_candidate"]).optional(),
  runtime: z.strictObject({ platform: z.enum(["darwin", "linux", "other"]), architecture: z.enum(["arm64", "x64", "other"]), nodeMajor: count }).optional(),
});

export function validatePublicRun(run: RunResult): RunResult { return PublicRunSchema.parse(run); }

export function checkEvidenceReferences(run: RunResult): void {
  const knownIds = new Set(run.events.map(event => event.id));
  if (knownIds.size !== run.events.length || run.events.some(event => event.sessionId !== run.sessionId)
    || run.findings.some(finding => finding.evidenceIds.some(id => !knownIds.has(id)))) {
    throw new InputError("Evidence references are inconsistent.");
  }
}
