import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { EventData, EventType, EvidenceEvent, Stage } from "../model.js";
import type { UnitBudget } from "../policy/budget.js";
import { PROTOCOL_VERSION } from "../model.js";

const terminal = new Set<EventType>(["collection_limit", "deadline_exceeded", "cancelled", "operation_failed",
  "process_spawn_failed", "stdout_invalid", "stdout_incomplete", "unsupported_protocol",
  "process_exited", "cleanup_completed", "cleanup_failed"]);

/** Finds the observed nonzero target exit during protocol startup, before harness cleanup. */
export function exitBeforeHandshake(events: readonly EvidenceEvent[]): EvidenceEvent | undefined {
  if (events.some(event => event.type === "protocol_established")) return undefined;
  return events.find(event => event.type === "process_exited" && event.stage === "protocol" && (event.data.exitCode ?? 0) > 0);
}

export function toolListRequest(events: readonly EvidenceEvent[]): EvidenceEvent | undefined {
  const handshakeIndex = events.findIndex(event => event.type === "protocol_established"
    && event.data.protocolVersion === PROTOCOL_VERSION);
  if (handshakeIndex < 0) return undefined;
  return events.slice(handshakeIndex + 1).find(event => event.type === "message_sent" && event.stage === "discovery"
    && event.data.method === "tools/list" && event.data.messageKind === "request" && event.data.requestId !== undefined);
}

export function toolListReplies(events: readonly EvidenceEvent[], kind: "response" | "error"): EvidenceEvent[] {
  const request = toolListRequest(events);
  if (!request) return [];
  return events.slice(events.indexOf(request) + 1).filter(event => event.type === "message_received" && event.stage === "discovery"
    && event.data.direction === "server_to_client" && event.data.messageKind === kind && event.data.requestId === request.data.requestId);
}

export function toolListSuccess(events: readonly EvidenceEvent[]) {
  const request = toolListRequest(events);
  const replies = toolListReplies(events, "response");
  const [reply] = replies;
  if (!request || !reply || replies.length !== 1 || toolListReplies(events, "error").length > 0) return undefined;
  const completed = events.slice(events.indexOf(reply) + 1).find(event => event.type === "discovery_succeeded"
    && event.stage === "discovery");
  if (completed?.data.toolCount === undefined) return undefined;
  return { request, reply, completed, toolCount: completed.data.toolCount };
}

export class EvidenceStore {
  readonly sessionId = randomUUID();
  readonly events: EvidenceEvent[] = [];
  private readonly started = performance.now();
  private sealed = false;
  constructor(readonly maxEvents = 2048, private readonly budget?: UnitBudget,
    private readonly onEvent?: (event: Readonly<EvidenceEvent>) => void) {}

  get full(): boolean { return this.budget?.eventsFull ?? this.events.length >= this.maxEvents - 16; }

  add(type: EventType, stage: Stage, data: EventData = {}): void {
    // Reserve space for the stop reason, process exit, and cleanup evidence.
    if (this.sealed || this.events.length >= this.maxEvents) return;
    if (this.budget && !this.budget.recordEvent(terminal.has(type))) return;
    const event: EvidenceEvent = {
      id: `E${String(this.events.length + 1).padStart(4, "0")}`,
      sessionId: this.sessionId, atMs: Math.round((performance.now() - this.started) * 1000) / 1000,
      type, stage, redaction: "metadata_only", data: { ...data },
    };
    this.events.push(event);
    // Internal probe callbacks see a copy of the recorded metadata only.
    this.onEvent?.({ ...event, data: { ...event.data } });
  }
  seal(): void { this.sealed = true; }
}
