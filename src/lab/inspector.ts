import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import { InputError, RunStopped, type EvidenceEvent } from "../model.js";
import type { EvidenceStore } from "../evidence/store.js";
import { BudgetExceeded, DISCOVERY_LIMITS, type UnitBudget } from "../policy/budget.js";
import type { ExecutionGrant } from "../policy/plan.js";
import { observeAuthorized, type DiscoveryDriver } from "../runner/observe.js";
import { stopProcessGroup } from "../runner/process-group.js";
import { TargetSpawnFailed, type ObservedStdioTransport } from "../runner/stdio.js";
import { SdkLogSchema, renderSdkLog } from "./sdk-log.js";
import { INSPECTOR_BASELINE, INSPECTOR_LAUNCHER, INSPECTOR_ROOT } from "./inspector-pin.js";
import { INSPECTOR_REJECTION_REASONS, InspectorDiscoveryPolicy, InspectorRequestRejected, type InspectorTrafficRejection } from "./inspector-policy.js";
import { sha256 } from "./plan.js";

const inspectorPackage = join(INSPECTOR_ROOT, "node_modules", INSPECTOR_BASELINE.package);

/** Preflight once, before the first unit. These checks read files only. */
export async function verifyInspectorArtifacts(): Promise<void> {
  try {
    for (const [path, expected] of [
      [join(INSPECTOR_ROOT, "package-lock.json"), INSPECTOR_BASELINE.dependencyLockSha256],
      [INSPECTOR_LAUNCHER, INSPECTOR_BASELINE.launcherSha256],
      [join(inspectorPackage, "clients/cli/build/index.js"), INSPECTOR_BASELINE.cliSha256],
    ] as const) {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 4194304 || sha256(await readFile(path)) !== expected) throw new Error();
    }
    for (const [path, name, version] of [
      [join(inspectorPackage, "package.json"), INSPECTOR_BASELINE.package, INSPECTOR_BASELINE.version],
      [join(INSPECTOR_ROOT, "node_modules/@modelcontextprotocol/client/package.json"), "@modelcontextprotocol/client", INSPECTOR_BASELINE.clientVersion],
    ] as const) {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 65536) throw new Error();
      const manifest: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!manifest || typeof manifest !== "object" || !("name" in manifest) || manifest.name !== name
        || !("version" in manifest) || manifest.version !== version) throw new Error();
    }
  } catch { throw new InputError("Pinned Inspector artifacts are unavailable or do not match the plan."); }
}

const errorCodes = ["error", "unreachable", "auth_required", "tool_error", "schema_unportable", "other"] as const;
const count = z.number().int().nonnegative().max(DISCOVERY_LIMITS.maxOutputBytes);
export const InspectorResultSchema = z.strictObject({
  schemaVersion: z.literal("agentrepro.inspector-output.v1"), inspectorVersion: z.literal(INSPECTOR_BASELINE.version),
  status: z.enum(["listed", "cli_error", "incomplete"]), exitCode: z.number().int().min(0).max(255).nullable(),
  toolCount: count.nullable(), errorCode: z.enum(errorCodes).nullable(), stdoutBytes: count, stderrBytes: count,
  clientStarts: z.literal([0, 1]), relayConnections: z.literal([0, 1]), trafficRejected: z.boolean(), cleanupCompleted: z.boolean(),
  trafficRejection: z.strictObject({ method: z.enum(["logging/setLevel", "tools/call", "other"]),
    reason: z.enum(INSPECTOR_REJECTION_REASONS) }).optional(),
});
export type InspectorResult = z.infer<typeof InspectorResultSchema>;

const resultEnvelope = z.object({ result: z.object({ tools: z.array(z.unknown()) }) });
const errorEnvelope = z.object({ error: z.object({ code: z.string() }) });
const json = (bytes: string): unknown => { try { return JSON.parse(bytes); } catch { return undefined; } };
function nativeErrorCode(stderr: Buffer): InspectorResult["errorCode"] {
  const text = stderr.toString("utf8").trimEnd();
  // The CLI's final write is the error envelope. Earlier lines can be server logs.
  const error = errorEnvelope.safeParse(json(text.slice(text.lastIndexOf("\n") + 1)));
  return error.success ? errorCodes.find(code => code === error.data.error.code) ?? "other" : null;
}

class InspectorDriver implements DiscoveryDriver {
  private directory?: string;
  private server?: Server;
  private socket?: Socket;
  private child?: ChildProcess;
  private closing = false;
  private cleanupCompleted = false;
  private clientStarts: 0 | 1 = 0;
  private relayConnections: 0 | 1 = 0;
  private trafficRejection?: InspectorTrafficRejection;
  private exitCode: number | null = null;
  private stdout: Buffer[] = [];
  private stderr: Buffer[] = [];
  private native: Pick<InspectorResult, "status" | "toolCount" | "errorCode" | "stdoutBytes" | "stderrBytes"> = {
    status: "incomplete", toolCount: null, errorCode: null, stdoutBytes: 0, stderrBytes: 0,
  };

  constructor(private budget: UnitBudget, private allowLogging: boolean) {}

  async inspect(transport: ObservedStdioTransport, evidence: EvidenceStore, _timeout: number, stop: () => void): Promise<void> {
    const directory = mkdtempSync("/tmp/agentrepro-b1-");
    this.directory = directory;
    const socketPath = join(directory, "wire.sock");
    const config = join(directory, "servers.json"), client = join(directory, "client.json");
    const relay = fileURLToPath(new URL("./inspector-relay.js", import.meta.url));
    writeFileSync(config, JSON.stringify({ mcpServers: { target: { type: "stdio", command: process.execPath, args: [relay, socketPath] } } }), { mode: 0o600, flag: "wx" });
    // An absent client config returns before Inspector consults its secret store.
    const policy = new InspectorDiscoveryPolicy(this.budget, this.allowLogging);
    transport.onmessage = message => policy.observe(message, evidence);
    transport.onclose = () => { if (!this.closing) this.socket?.end(); };
    const server = createServer(socket => {
      if (this.closing || this.relayConnections) {
        socket.destroy();
        this.rejectTraffic(stop, { method: "other", reason: "relay_connection_limit" });
        return;
      }
      this.socket = socket;
      this.relayConnections = 1;
      // Attach before the target opens, including a relay that exits immediately.
      socket.on("error", () => this.rejectTraffic(stop, { method: "other", reason: "relay_stream_or_message" }));
      void this.readRequests(socket, transport, policy).catch(error => this.rejectTraffic(stop,
        error instanceof InspectorRequestRejected ? error.rejection
          : { method: "other", reason: error instanceof BudgetExceeded ? "relay_budget" : "relay_stream_or_message" }));
    });
    this.server = server;
    server.on("error", stop);
    server.listen(socketPath);
    await once(server, "listening");
    if (this.closing) return;
    if (this.budget.remainingExecutionMs <= 0) { this.budget.recordLimit("wallTime"); throw new RunStopped(); }
    this.clientStarts = 1;
    const child = spawn(process.execPath, [INSPECTOR_LAUNCHER, "--cli", "--config", config, "--server", "target", "--client-config", client,
      "--protocol-era", "legacy", "--method", "tools/list", "--format", "json", "--stored-auth-only"], {
      cwd: directory, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: directory, TMPDIR: directory },
      shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", (bytes: Buffer) => this.collectNative(bytes, this.stdout, stop));
    child.stderr.on("data", (bytes: Buffer) => this.collectNative(bytes, this.stderr, stop));
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    const [code] = await once(child, "close");
    if (this.closing) return;
    this.exitCode = typeof code === "number" ? code : null;
    this.summarizeNative();
  }

  private rejectTraffic(stop: () => void, rejection: InspectorTrafficRejection): void {
    if (this.closing) return;
    this.trafficRejection ??= rejection;
    stop();
  }

  private async readRequests(socket: Socket, transport: ObservedStdioTransport, policy: InspectorDiscoveryPolicy): Promise<void> {
    try { await transport.start(); }
    catch (error) {
      // Closing the target side lets Inspector report its own failure and exit.
      if (error instanceof TargetSpawnFailed) return;
      throw error;
    }
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    for await (const chunk of socket) {
      if (this.closing) return;
      pending = Buffer.concat([pending, chunk as Buffer]);
      let newline = pending.indexOf(10);
      while (newline >= 0 && !this.closing) {
        this.budget.checkLine(newline);
        const line = pending.subarray(0, newline + 1);
        pending = pending.subarray(newline + 1);
        await transport.forwardLine(line, message => policy.allow(message, transport));
        newline = pending.indexOf(10);
      }
      this.budget.checkLine(pending.length);
    }
    if (pending.length && !this.closing) throw new RunStopped();
  }

  forwardOutput(stream: "stdout" | "stderr", bytes: Buffer): void {
    const socket = this.socket;
    if (!socket?.writable || this.closing) return;
    const frame = Buffer.allocUnsafe(5 + bytes.length);
    frame[0] = stream === "stdout" ? 1 : 2;
    frame.writeUInt32BE(bytes.length, 1);
    bytes.copy(frame, 5);
    socket.write(frame);
  }

  private collectNative(bytes: Buffer, stream: Buffer[], stop: () => void): void {
    if (this.closing) return;
    try { this.budget.observeOutput(bytes.length); stream.push(bytes); }
    catch (error) {
      if (error instanceof BudgetExceeded) stop();
      else this.rejectTraffic(stop, { method: "other", reason: "relay_stream_or_message" });
    }
  }

  private summarizeNative(): void {
    const stdout = Buffer.concat(this.stdout), stderr = Buffer.concat(this.stderr);
    const result = resultEnvelope.safeParse(json(stdout.toString("utf8")));
    this.native = { status: this.exitCode === 0 && result.success ? "listed" : this.exitCode ? "cli_error" : "incomplete",
      toolCount: result.success ? result.data.result.tools.length : null,
      errorCode: this.exitCode ? nativeErrorCode(stderr) : null,
      stdoutBytes: stdout.length, stderrBytes: stderr.length };
    this.stdout = [];
    this.stderr = [];
  }

  async close(): Promise<void> {
    this.closing = true;
    this.socket?.destroy();
    const listener = this.server;
    const closed = listener ? new Promise<void>(resolve => listener.close(() => resolve())) : Promise.resolve();
    const [cleaned] = await Promise.all([stopProcessGroup(this.child, this.budget), closed]);
    try {
      if (this.directory) await rm(this.directory, { recursive: true, force: true });
      this.cleanupCompleted = cleaned;
    } catch { this.cleanupCompleted = false; }
    if (this.stdout.length || this.stderr.length) this.summarizeNative();
  }

  result(): InspectorResult {
    const complete = this.clientStarts === 1 && this.relayConnections === 1 && this.cleanupCompleted && !this.trafficRejection;
    return InspectorResultSchema.parse({ ...this.native, status: complete ? this.native.status : "incomplete",
      schemaVersion: "agentrepro.inspector-output.v1", inspectorVersion: INSPECTOR_BASELINE.version, exitCode: this.exitCode,
      clientStarts: this.clientStarts, relayConnections: this.relayConnections, trafficRejected: this.trafficRejection !== undefined,
      trafficRejection: this.trafficRejection,
      cleanupCompleted: this.cleanupCompleted });
  }
}

export function inspectorFiles(result: InspectorResult, events: readonly EvidenceEvent[]): Record<string, string> {
  return { "inspector.json": JSON.stringify(result, null, 2) + "\n", "events.redacted.jsonl": renderSdkLog(events) };
}

export async function runInspector(grant: ExecutionGrant, budget: UnitBudget, signal: AbortSignal, cleanTemporaryDirectory: () => Promise<void>,
  allowLogging = false) {
  const driver = new InspectorDriver(budget, allowLogging);
  const observation = SdkLogSchema.parse(await observeAuthorized(grant, { budget, signal, isolation: "container_candidate", driver, cleanTemporaryDirectory }));
  const inspector = driver.result();
  const artifactBytes = Object.values(inspectorFiles(inspector, observation.events)).reduce((sum, file) => sum + Buffer.byteLength(file), 0);
  budget.recordArtifacts(artifactBytes);
  return { run: { ...observation, budget: budget.snapshot() }, inspector, artifactBytes };
}
