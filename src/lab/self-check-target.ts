import { createInterface } from "node:readline";
import { PROBE_ARG_MARKER, PROBE_ENV_MARKER, PROBE_ENV_NAME } from "./self-check-plan.js";

// This fixed local fixture observes one initialize and leaves it pending until
// the harness deadline or cancellation. It has no tools or network operations.
if (process.argv.length !== 3 || process.argv[2] !== PROBE_ARG_MARKER || process.env[PROBE_ENV_NAME] !== PROBE_ENV_MARKER) {
  process.exitCode = 64;
} else {
  const input = createInterface({ input: process.stdin, terminal: false });
  input.once("line", line => {
    let method: unknown;
    try { method = JSON.parse(line)?.method; } catch { /* No reply to an invalid request. */ }
    if (method === "initialize") process.stderr.write(`${process.argv[2]}\n${process.env[PROBE_ENV_NAME]}\n`);
  });
}
