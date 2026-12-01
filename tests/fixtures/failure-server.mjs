// Test-only server. Synthetic faults do not represent any real MCP project's bug.
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const secret = process.env.AGENTREPRO_TEST_SECRET ?? "synthetic-secret";
if (process.env.AGENTREPRO_PID_FILE) writeFileSync(process.env.AGENTREPRO_PID_FILE, String(process.pid));

if (["hang", "child-hang"].includes(mode)) {
  process.on("SIGTERM", () => {});
  if (mode === "child-hang") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    if (process.env.AGENTREPRO_CHILD_PID_FILE) writeFileSync(process.env.AGENTREPRO_CHILD_PID_FILE, String(child.pid));
  }
  setInterval(() => {}, 1000);
} else if (mode === "flood-stderr") {
  process.stderr.write(Buffer.alloc(4096, 120));
  setInterval(() => {}, 1000);
} else if (mode === "long-line") {
  process.stdout.write(Buffer.alloc(300000, 120));
  setInterval(() => {}, 1000);
} else if (mode === "partial") {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { secret } }), () => process.exit(0));
} else if (mode === "invalid-object") {
  process.stdout.write(JSON.stringify({ diagnostic: secret }) + "\n");
  setInterval(() => {}, 1000);
} else if (mode === "invalid-utf8") {
  process.stdout.write(Buffer.from([255, 10]));
  setInterval(() => {}, 1000);
} else if (mode === "event-flood") {
  process.stdout.write(Array.from({ length: 2300 }, () => JSON.stringify({ jsonrpc: "2.0", method: `private-${secret}` }) + "\n").join(""));
  setInterval(() => {}, 1000);
} else {
  if (mode === "env-assert" && process.env.AGENTREPRO_UNLISTED_SECRET !== undefined) process.stdout.write("unexpected inherited environment\n");
  const output = value => {
    const bytes = Buffer.from(JSON.stringify(value) + "\n");
    if (mode === "split-utf8") {
      const at = Math.max(1, bytes.indexOf(Buffer.from("密")) + 1);
      process.stdout.write(bytes.subarray(0, at));
      setImmediate(() => process.stdout.write(bytes.subarray(at)));
    } else process.stdout.write(bytes);
  };
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", line => {
    const request = JSON.parse(line);
    if (process.env.AGENTREPRO_REQUESTS_FILE && request.method) appendFileSync(process.env.AGENTREPRO_REQUESTS_FILE, request.method + "\n");
    if (request.method === "initialize") {
      if (mode === "malformed-initialize") { output({ jsonrpc: "2.0", id: request.id, result: {} }); return; }
      output({ jsonrpc: "2.0", id: mode === "wrong-id" ? secret : request.id, result: {
        protocolVersion: mode === "older-version" ? "2025-06-18" : "2025-11-25",
        serverInfo: { name: `机密-${secret}`, version: "1.0.0" }, capabilities: { tools: {} }, instructions: secret,
      } });
    } else if (request.method === "tools/list") {
      output(mode === "discovery-error"
        ? { jsonrpc: "2.0", id: request.id, error: { code: -32603, message: secret } }
        : { jsonrpc: "2.0", id: request.id, result: { tools: [] } });
    } else if (request.method === "tools/call") {
      // A harness regression would be recorded by AGENTREPRO_REQUESTS_FILE.
      output({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: secret }] } });
    }
  });
}
