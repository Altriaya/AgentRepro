import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { PROTOCOL_VERSION, VERSION } from "../model.js";
import type { EvidenceStore } from "../evidence/store.js";
import type { ObservedStdioTransport } from "../runner/stdio.js";

/** Deliberately supports exactly one legacy version. No discovery subprocesses. */
export class LegacyProtocolAdapter {
  private client = new Client({ name: "agentrepro", version: VERSION }, { capabilities: {} });

  async inspect(transport: ObservedStdioTransport, evidence: EvidenceStore, timeout: number, onError: () => void): Promise<void> {
    // SDK error messages can contain server text and are never logged.
    this.client.onerror = onError;
    await this.client.connect(transport, { timeout });
    evidence.add("protocol_established", "protocol", { protocolVersion: PROTOCOL_VERSION });
    if (this.client.getServerCapabilities()?.tools) {
      transport.stage = "discovery";
      // One page only. No schema compilation, implicit refresh, or tools/call.
      const result = await this.client.request({ method: "tools/list" }, ListToolsResultSchema, { timeout });
      evidence.add("discovery_succeeded", "discovery", { toolCount: result.tools.length, toolCalls: 0 });
    }
  }
}
