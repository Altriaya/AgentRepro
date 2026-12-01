import { InitializeResultSchema, ListToolsResultSchema, SetLevelRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { EvidenceStore } from "../evidence/store.js";
import { PROTOCOL_VERSION, RunStopped } from "../model.js";
import type { UnitBudget } from "../policy/budget.js";
import type { ObservedStdioTransport } from "../runner/stdio.js";

export const INSPECTOR_REJECTION_REASONS = ["request_not_allowed", "tool_call_not_allowed", "logging_not_authorized",
  "logging_out_of_order", "logging_not_advertised", "logging_duplicate", "logging_invalid_request",
  "relay_connection_limit", "relay_stream_or_message", "relay_budget"] as const;
export interface InspectorTrafficRejection {
  method: "logging/setLevel" | "tools/call" | "other";
  reason: typeof INSPECTOR_REJECTION_REASONS[number];
}

export class InspectorRequestRejected extends RunStopped {
  constructor(readonly rejection: InspectorTrafficRejection) { super(); }
}

/** Authorization for this single legacy discovery session. Never writes to stdio. */
export class InspectorDiscoveryPolicy {
  private initialize: string | number | undefined;
  private listed: string | number | undefined;
  private established = false;
  private initialized = false;
  private tools = false;
  private logging = false;
  private loggingRequested = false;

  constructor(private budget: UnitBudget, private allowLogging = false) {}

  allow(message: JSONRPCMessage, transport: Pick<ObservedStdioTransport, "stage">): void {
    if (!("method" in message)) throw new InspectorRequestRejected({ method: "other", reason: "request_not_allowed" });
    const { method } = message;
    if (method === "tools/call") {
      this.budget.recordLimit("toolCalls");
      throw new InspectorRequestRejected({ method, reason: "tool_call_not_allowed" });
    }
    if (method === "logging/setLevel") {
      if (!this.allowLogging) throw new InspectorRequestRejected({ method, reason: "logging_not_authorized" });
      if (this.loggingRequested) throw new InspectorRequestRejected({ method, reason: "logging_duplicate" });
      if (!this.initialized || this.listed !== undefined) throw new InspectorRequestRejected({ method, reason: "logging_out_of_order" });
      if (!this.logging) throw new InspectorRequestRejected({ method, reason: "logging_not_advertised" });
      if (!("id" in message) || message.params?.level !== "debug" || !SetLevelRequestSchema.safeParse(message).success) {
        throw new InspectorRequestRejected({ method, reason: "logging_invalid_request" });
      }
      this.loggingRequested = true;
      return;
    }
    if (method === "initialize" && "id" in message && this.initialize === undefined
      && message.params?.protocolVersion === PROTOCOL_VERSION) {
      this.initialize = message.id;
    } else if (method === "notifications/initialized" && !("id" in message) && this.established && !this.initialized) {
      this.initialized = true;
    } else if (method === "tools/list" && "id" in message && this.initialized && this.tools
      && this.listed === undefined && message.params?.cursor === undefined) {
      this.listed = message.id;
      transport.stage = "discovery";
    } else if (method === "notifications/cancelled" && !("id" in message)) {
      // Cancellation is a bounded control message, not another request.
    } else throw new InspectorRequestRejected({ method: "other", reason: "request_not_allowed" });
  }

  observe(message: JSONRPCMessage, evidence: EvidenceStore): void {
    if (!("id" in message) || !("result" in message)) return;
    if (message.id === this.initialize && !this.established) {
      const init = InitializeResultSchema.safeParse(message.result);
      if (init.success && init.data.protocolVersion === PROTOCOL_VERSION) {
        this.established = true;
        this.tools = init.data.capabilities.tools !== undefined;
        this.logging = init.data.capabilities.logging !== undefined;
        evidence.add("protocol_established", "protocol", { protocolVersion: PROTOCOL_VERSION });
      }
    } else if (message.id === this.listed) {
      const list = ListToolsResultSchema.safeParse(message.result);
      if (list.success) evidence.add("discovery_succeeded", "discovery", { toolCount: list.data.tools.length, toolCalls: 0 });
    }
  }
}
