import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import { parseCase } from "../src/config/case.js";
import { authorizePlan, preparePlan } from "../src/policy/plan.js";
import { runAuthorized } from "../src/runner/run.js";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const publicFixture = join(root, "fixtures/mcp-server.mjs");
export const failureFixture = join(root, "tests/fixtures/failure-server.mjs");
export const cli = join(root, "dist/src/cli/main.js");
export const secret = "sk-proj-AGENTREPRO_PRIVATE_SENTINEL_85FA071C";
export const execFileAsync = promisify(execFile);

export async function workspace(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "agentrepro-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function testCase(mode: string, options: { public?: boolean; env?: Record<string, { fromEnv: string }>; timeout?: number; maxOutputBytes?: number } = {}) {
  return parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: "2025-11-25",
    target: { command: process.execPath, args: [options.public ? publicFixture : failureFixture, mode, secret], env: options.env ?? {} },
    limits: { maxWallTimeMs: options.timeout ?? 5000, maxOutputBytes: options.maxOutputBytes ?? 1048576 },
  });
}

export async function execute(mode: string, options: Parameters<typeof testCase>[1] = {}, environment: NodeJS.ProcessEnv = {}) {
  const plan = await preparePlan(testCase(mode, options), root, { PATH: process.env.PATH, ...environment });
  return runAuthorized(authorizePlan(plan, "explicit_cli_yes"));
}

export async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

export async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!await exists(path)) {
    if (Date.now() > deadline) throw new Error("Fixture did not create its test marker.");
    await delay(20);
  }
}

export async function assertPidGone(path: string): Promise<void> {
  const pid = Number(await readFile(path, "utf8"));
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
  // Failing tests should not leave their own fixture processes behind.
  try { process.kill(pid, "SIGKILL"); } catch { /* Process may have just exited. */ }
  throw new Error("Fixture process remained after cleanup.");
}

export function cliProcess(args: string[], cwd: string, environment: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env: { PATH: process.env.PATH, ...environment }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}
