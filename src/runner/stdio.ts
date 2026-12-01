import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { LaunchSpec } from "../policy/plan.js";
import type { EvidenceStore } from "../evidence/store.js";
import { PROTOCOL_VERSION, RunStopped, type EventData, type Stage } from "../model.js";
import { BudgetExceeded, INSPECTOR_LOGGING_LIMITS, type UnitBudget } from "../policy/budget.js";
import { stopProcessGroup } from "./process-group.js";

const knownMethods = new Set(["initialize", "notifications/initialized", "logging/setLevel", "tools/list", "ping"]);
const allowedRequests = new Set(["initialize", "notifications/initialized", "tools/list", "notifications/cancelled"]);

export class TargetSpawnFailed extends RunStopped {}

/** SDK-compatible transport with bounded observation and POSIX process group cleanup.
 * The SDK owns message validation and lifecycle; this class owns bytes and processes.
 */
export class ObservedStdioTransport implements Transport {
  onmessage: Transport["onmessage"];
  onerror: Transport["onerror"];
  onclose: Transport["onclose"];
  stage: Stage = "launch";
  private child: ChildProcessWithoutNullStreams | undefined;
  private started = false;
  private closing = false;
  private notifiedClosed = false;
  private stopped = false;
  private closingPromise: Promise<void> | undefined;
  private pending = Buffer.alloc(0);
  private aliases = new Map<string | number, string>();
  private initializeId: string | number | undefined;
  private requestCounts = new Map<string, number>();

  constructor(private spec: LaunchSpec, private evidence: EvidenceStore, private onfatal: () => void, private budget: UnitBudget,
    private relayOutput?: (stream: "stdout" | "stderr", bytes: Buffer) => void) {}

  async start(): Promise<void> {
    if (this.started || this.closing) throw new RunStopped();
    this.started = true;
    try { this.budget.beforeProcessStart(); } catch (error) { this.budgetStop(error); throw new RunStopped(); }
    await new Promise<void>((resolve, reject) => {
      // The only target process-start site; Docker management has its own bounded runner.
      const child = spawn(this.spec.executable, this.spec.args, {
        cwd: this.spec.cwd, env: this.spec.env, shell: false,
        detached: true, stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      child.once("spawn", () => {
        this.budget.processStarted();
        this.evidence.add("process_started", "launch", { processStarts: 1, toolCalls: 0 });
        this.stage = "protocol";
        resolve();
      });
      child.once("error", error => {
        const code = (error as NodeJS.ErrnoException).code;
        this.evidence.add("process_spawn_failed", "launch", {
          reason: code === "ENOENT" || code === "EACCES" || code === "ENOTDIR" ? code : "other",
        });
        if (this.relayOutput) this.notifyClosed();
        else this.fail();
        reject(new TargetSpawnFailed());
      });
      child.once("exit", code => this.evidence.add("process_exited", this.closing ? "cleanup" : this.stage,
        code === null ? {} : { exitCode: code }));
      child.once("close", () => {
        this.recordIncomplete();
        this.notifyClosed();
      });
      child.stdout.on("data", (chunk: Buffer) => this.observe("stdout", chunk));
      child.stderr.on("data", (chunk: Buffer) => this.observe("stderr", chunk));
      child.stdout.once("end", () => this.recordIncomplete());
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        stream.on("error", () => {
          if (!this.closing && !this.stopped) {
            this.evidence.add("operation_failed", this.stage, { reason: "stream_io" });
            this.fail();
          }
        });
      }
    });
  }

  private fail(): void {
    if (this.stopped || this.closing) return;
    this.stopped = true;
    this.pending = Buffer.alloc(0);
    this.onfatal();
  }

  private limit(reason: "output_bytes" | "line_bytes" | "event_count"): void {
    this.budget.recordLimit(reason === "output_bytes" ? "outputBytes" : reason === "line_bytes" ? "lineBytes" : "events");
    this.evidence.add("collection_limit", this.stage, { reason });
    this.fail();
  }

  private budgetStop(error: unknown): void {
    if (error instanceof BudgetExceeded) {
      const reason = error.reason === "outputBytes" ? "output_bytes" : error.reason === "lineBytes" ? "line_bytes" : undefined;
      this.evidence.add(error.reason === "wallTime" ? "deadline_exceeded" : "collection_limit", this.stage, { budgetReason: error.reason, reason });
      this.fail();
    }
  }

  private observe(stream: "stdout" | "stderr", chunk: Buffer): void {
    if (this.closing || this.stopped) return;
    try { this.budget.observeOutput(chunk.length); } catch (error) { this.budgetStop(error); return; }
    if (this.evidence.full) { this.limit("event_count"); return; }
    this.evidence.add("stream_bytes", this.stage, { stream, bytes: chunk.length, direction: "server_to_client" });
    this.relayOutput?.(stream, chunk);
    if (stream === "stderr") return;

    this.pending = Buffer.concat([this.pending, chunk]);
    while (!this.stopped) {
      const newline = this.pending.indexOf(10);
      if (newline < 0) {
        try { this.budget.checkLine(this.pending.length); } catch (error) { this.budgetStop(error); }
        return;
      }
      try { this.budget.checkLine(newline); } catch (error) { this.budgetStop(error); return; }
      if (this.evidence.full) { this.limit("event_count"); return; }
      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      let decoded: string;
      try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(line); }
      catch {
        this.evidence.add("stdout_invalid", this.stage, { reason: "invalid_utf8", bytes: newline + 1 });
        if (this.relayOutput) continue;
        this.fail(); return;
      }
      let message: JSONRPCMessage;
      try { message = deserializeMessage(decoded.replace(/\r$/, "")); }
      catch (error) {
        this.evidence.add("stdout_invalid", this.stage, {
          reason: error instanceof SyntaxError ? "invalid_json" : "invalid_message", bytes: newline + 1,
        });
        if (this.relayOutput) continue;
        this.fail(); return;
      }
      try {
        if ("method" in message && "id" in message) this.budget.beforeServerRequest();
        else if (!("method" in message) && "id" in message && (typeof message.id === "string" || typeof message.id === "number")) this.budget.settleRequest(message.id);
      } catch (error) { this.budgetStop(error); return; }
      this.evidence.add("message_received", this.stage, this.metadata(message, "server_to_client", newline + 1));
      if ("id" in message && message.id === this.initializeId && "result" in message) {
        const version = message.result.protocolVersion;
        if (typeof version === "string" && version !== PROTOCOL_VERSION) {
          this.evidence.add("unsupported_protocol", "protocol");
          this.fail(); return;
        }
      }
      // No raw message is retained by the recorder. The SDK processes it in memory.
      try { this.onmessage?.(message); }
      catch {
        this.evidence.add("operation_failed", this.stage, { reason: "sdk_rejected" });
        this.fail(); return;
      }
    }
  }

  private metadata(message: JSONRPCMessage, direction: "client_to_server" | "server_to_client", bytes: number): EventData {
    const data: EventData = { direction, bytes };
    if ("id" in message && (typeof message.id === "string" || typeof message.id === "number")) {
      const id = message.id;
      if (!this.aliases.has(id)) this.aliases.set(id, `request-${this.aliases.size + 1}`);
      data.requestId = this.aliases.get(id)!;
    }
    if ("method" in message) {
      data.method = knownMethods.has(message.method) ? message.method as EventData["method"] & string : "other";
      data.messageKind = "id" in message ? "request" : "notification";
    } else {
      data.messageKind = "error" in message ? "error" : "response";
      if ("error" in message && Number.isSafeInteger(message.error.code)
        && message.error.code >= -2147483648 && message.error.code <= 2147483647) data.errorCode = message.error.code;
    }
    return data;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    return this.writeMessage(message, serializeMessage(message));
  }

  async forwardLine(line: Buffer, authorize: (message: JSONRPCMessage) => void): Promise<void> {
    if (line.length === 0 || line.indexOf(10) !== line.length - 1) throw new RunStopped();
    const message = deserializeMessage(new TextDecoder("utf-8", { fatal: true }).decode(line));
    authorize(message);
    return this.writeMessage(message, line, true);
  }

  private async writeMessage(message: JSONRPCMessage, serialized: string | Buffer, forwarded = false): Promise<void> {
    if (this.closing || this.stopped || !this.child?.stdin.writable) throw new RunStopped();
    if ("method" in message) {
      const inspectorLogging = forwarded && this.relayOutput && message.method === "logging/setLevel"
        && this.spec.plan.budget.maxRpcRequests === INSPECTOR_LOGGING_LIMITS.maxRpcRequests;
      if (!allowedRequests.has(message.method) && !inspectorLogging) throw new RunStopped();
      const count = (this.requestCounts.get(message.method) ?? 0) + 1;
      this.requestCounts.set(message.method, count);
      if (count > 1 && message.method !== "notifications/cancelled") throw new RunStopped();
      if (message.method === "initialize" && "id" in message) this.initializeId = message.id;
    }
    if (this.evidence.full) { this.limit("event_count"); throw new RunStopped(); }
    const request = "method" in message && "id" in message;
    try {
      if (request) this.budget.beforeRequest(message.id);
      else this.budget.beforeControlMessage();
    } catch (error) { this.budgetStop(error); throw new RunStopped(); }
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin.write(serialized, error => error ? reject(new RunStopped()) : resolve());
    });
    if (request) this.budget.requestWritten();
    this.evidence.add("message_sent", this.stage, this.metadata(message, "client_to_server", Buffer.byteLength(serialized)));
  }

  private recordIncomplete(): void {
    if (this.pending.length && !this.stopped) {
      this.evidence.add("stdout_incomplete", this.stage, { bytes: this.pending.length, reason: "missing_newline" });
    }
    this.pending = Buffer.alloc(0);
  }

  private notifyClosed(): void {
    if (this.notifiedClosed) return;
    this.notifiedClosed = true;
    this.onclose?.();
  }

  close(): Promise<void> {
    this.closingPromise ??= this.cleanup();
    return this.closingPromise;
  }

  private async cleanup(): Promise<void> {
    this.budget.beginCleanup();
    this.recordIncomplete();
    this.closing = true;
    const cleaned = await stopProcessGroup(this.child, this.budget);
    this.notifyClosed();
    this.evidence.add(cleaned ? "cleanup_completed" : "cleanup_failed", "cleanup");
    // Drop arguments and environment values after the process has been reaped.
    this.spec.env = {};
    this.spec.args = [];
    this.aliases.clear();
  }
}
