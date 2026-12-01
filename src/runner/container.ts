import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { InputError } from "../model.js";
import { sourceDigest } from "../lab/plan.js";
import { SELF_CHECK_SCHEMA, SELF_CHECK_WORKER_OUTPUT_BYTES } from "../lab/self-check-plan.js";
import { consumeIsolation, containerCreateArgs, inspectedObject, ownsContainer, verifyContainer, verifyDaemon, verifyImage, type IsolationGrant } from "../policy/isolation.js";

interface CommandResult { code: number | null; stdout: string; stopped: "none" | "deadline" | "output" | "cancelled" | "spawn" }
export interface ContainerExecution {
  stdout: string; status: "completed" | "incomplete"; removalAcknowledged: boolean;
  removalVerified: boolean; daemonCgroupVersion: "1" | "2" | null;
  containerPreflightPassed: boolean; containerStartAttempts: number; pendingContainerName: string | null;
  failureReason: "none" | "daemon_preflight" | "image_preflight" | "container_prepare" | "container_preflight" | "worker_execution" | "worker_exit" | "cleanup" | "control_budget";
  control: { commands: number; managementMs: number; attachMs: number; cleanupMs: number; outputBytes: number; batchElapsedMs: number };
}

/** All management spawns use the explicit local socket and an empty temporary
 * client config. No shell, host credentials, Docker contexts, pull/build or retry.
 */
export async function executeIsolated(grant: IsolationGrant, options: { root: string; docker: string; socket: string; signal: AbortSignal }): Promise<ContainerExecution> {
  const { plan, digest } = consumeIsolation(grant); // Must fail before any Docker invocation.
  const { controlLimits, maxBatchWallTimeMs } = plan;
  const selfCheck = plan.schemaVersion === SELF_CHECK_SCHEMA;
  if (process.platform !== "linux" || process.arch !== "x64") throw new InputError("The M1 isolation controller requires a Linux x86_64 cloud host.");
  if (await sourceDigest(options.root) !== plan.sourceDigest) throw new InputError("Source differs from the approved plan. Regenerate and review it before execution.");
  if (!isAbsolute(options.docker) || !isAbsolute(options.socket) || options.docker.includes("\0") || options.socket.includes("\0")) throw new InputError("Provide absolute local Docker executable and socket paths.");
  const docker = await realpath(options.docker);
  if (!(await lstat(docker)).isFile() || !(await lstat(options.socket)).isSocket()) throw new InputError("The explicitly selected local Docker runtime is unavailable.");
  if (options.signal.aborted) throw new InputError("Isolated execution was cancelled before preparation.");
  const config = await mkdtemp(join(tmpdir(), "agentrepro-docker-"));
  const nonce = randomUUID(), name = `agentrepro-${nonce}`;
  let commands = 0, managementMs = 0, attachMs = 0, outputBytes = 0;
  let containerId: string | undefined, createAttempted = false, removalAcknowledged = false;
  let removalVerified = false, containerPreflightPassed = false, containerStartAttempts = 0;
  let daemonCgroupVersion: ContainerExecution["daemonCgroupVersion"] = null;
  let batchStarted: number | undefined, stdout = "", status: ContainerExecution["status"] = "incomplete";
  let cleanupStarted: number | undefined;
  let commandOverran = false;
  let failureReason: ContainerExecution["failureReason"] = "daemon_preflight";

  const command = async (args: string[], maxMs: number, attached = false, cleanup = false): Promise<CommandResult> => {
    if (commands >= controlLimits.maxCommands || (!cleanup && options.signal.aborted)) throw new InputError("Container control budget exhausted or cancelled.");
    const available = controlLimits.maxTotalMs - managementMs;
    if (!attached && available <= 0) throw new InputError("Container management time budget exhausted.");
    const allowanceMs = attached ? maxMs : Math.min(maxMs, available);
    commands++;
    if (attached) containerStartAttempts++;
    const start = performance.now();
    const result = await new Promise<CommandResult>(resolve => {
      let reason: CommandResult["stopped"] = "none", bytes = 0;
      let settled = false;
      let forcedClose: NodeJS.Timeout | undefined;
      const chunks: Buffer[] = [];
      const child = spawn(docker, ["--config", config, "--host", `unix://${options.socket}`, ...args], {
        shell: false, detached: true, cwd: config,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: config }, stdio: ["ignore", "pipe", "pipe"],
      });
      const closeAllowanceMs = 200;
      const kill = (why: CommandResult["stopped"]): void => {
        if (reason !== "none") return;
        reason = why;
        if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* bounded close/error handles it */ }
        forcedClose = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null); }, closeAllowanceMs);
      };
      const timeoutMs = allowanceMs - closeAllowanceMs;
      const timer = setTimeout(() => kill("deadline"), Math.max(1, timeoutMs));
      const cancel = (): void => kill("cancelled");
      if (!cleanup) options.signal.addEventListener("abort", cancel, { once: true });
      const collect = (chunk: Buffer, keep: boolean): void => {
        bytes += chunk.length;
        const cap = controlLimits.maxOutputBytes - (cleanup ? 0 : 1048576);
        if (outputBytes + bytes > cap || (attached && selfCheck && bytes > SELF_CHECK_WORKER_OUTPUT_BYTES)) { kill("output"); return; }
        if (keep && reason === "none") chunks.push(chunk); // stderr is counted and discarded.
      };
      child.stdout.on("data", chunk => collect(chunk as Buffer, true));
      child.stderr.on("data", chunk => collect(chunk as Buffer, false));
      child.once("error", () => { reason = "spawn"; });
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        outputBytes += bytes;
        clearTimeout(timer); clearTimeout(forcedClose); options.signal.removeEventListener("abort", cancel);
        resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), stopped: reason });
      };
      child.once("close", finish);
      if (!cleanup && options.signal.aborted) cancel();
    });
    const duration = performance.now() - start;
    const elapsed = Math.ceil(duration);
    if (duration > allowanceMs) commandOverran = true;
    if (attached) attachMs += elapsed; else managementMs += elapsed;
    return result;
  };
  const required = async (args: string[]): Promise<string> => {
    // Keep time and command capacity reserved for ownership checks and removal.
    if (managementMs + controlLimits.maxCommandMs > controlLimits.maxTotalMs - controlLimits.cleanupMs || commands >= 5) throw new InputError("Insufficient container preparation budget.");
    const result = await command(args, controlLimits.maxCommandMs);
    if (result.code !== 0 || result.stopped !== "none" || commandOverran) throw new InputError("Container preparation failed; no fallback is allowed.");
    return result.stdout;
  };
  const cleanupCommand = async (args: string[], maxMs: number, reserveMs = 0): Promise<CommandResult> => {
    const now = performance.now();
    cleanupStarted ??= now;
    const remaining = Math.min(maxMs, controlLimits.cleanupMs - (now - cleanupStarted) - reserveMs,
      controlLimits.maxTotalMs - managementMs - reserveMs,
      batchStarted === undefined ? Infinity : maxBatchWallTimeMs - (now - batchStarted) - reserveMs);
    if (remaining <= 0) throw new InputError("Container cleanup allowance exhausted.");
    return command(args, remaining, false, true);
  };
  try {
    daemonCgroupVersion = verifyDaemon(await required(["info", "--format", "{{json .}}"]));
    failureReason = "image_preflight";
    verifyImage(await required(["image", "inspect", plan.imageId!] ), plan);
    failureReason = "container_prepare";
    createAttempted = true;
    const created = await required(containerCreateArgs(plan, digest, nonce));
    if (!/^[a-f0-9]{64}\s*$/.test(created)) throw new InputError("Container identity was not established.");
    const inspected = await required(["container", "inspect", name]);
    failureReason = "container_preflight";
    // The worker is still stopped at this point. Settings must pass first.
    containerId = verifyContainer(inspected, plan, digest, nonce);
    if (containerId !== created.trim()) throw new InputError("Container creation and inspection identities differ.");
    containerPreflightPassed = true;
    batchStarted = performance.now();
    failureReason = "worker_execution";
    const run = await command(["container", "start", "--attach", containerId], maxBatchWallTimeMs - controlLimits.cleanupMs, true);
    stdout = run.stdout;
    if (run.code === 0 && run.stopped === "none") {
      failureReason = "worker_exit";
      const state = await cleanupCommand(["container", "inspect", containerId], 1000);
      if (state.code === 0 && state.stopped === "none") {
        const info = inspectedObject(state.stdout);
        const final = info.State as Record<string, unknown>;
        if (ownsContainer(info, nonce) && final.Status === "exited" && final.ExitCode === 0 && final.OOMKilled === false) { status = "completed"; failureReason = "none"; }
      }
    }
  } catch {
    status = "incomplete"; // Still attempt owned-container cleanup; no raw error text.
  } finally {
    try {
      if (createAttempted && !containerId) {
        const result = await cleanupCommand(["container", "inspect", name], 1000);
        if (result.code === 0 && result.stopped === "none") {
          const info = inspectedObject(result.stdout);
          if (ownsContainer(info, nonce) && typeof info.Id === "string" && /^[a-f0-9]{64}$/.test(info.Id)) containerId = info.Id;
        }
      }
      if (containerId) {
        const result = await cleanupCommand(["container", "rm", "--force", "--volumes", containerId], controlLimits.cleanupMs, selfCheck ? 1000 : 0);
        removalAcknowledged = result.code === 0 && result.stopped === "none";
        if (selfCheck && removalAcknowledged) {
          const remaining = await cleanupCommand(["container", "ls", "--all", "--filter", `label=org.agentrepro.run=${nonce}`, "--format", "{{.ID}}"], 1000);
          removalVerified = remaining.code === 0 && remaining.stopped === "none" && remaining.stdout.trim() === "";
        }
      }
    } catch { /* Keep successful removal and its independent listing result separate. */ }
    try { await rm(config, { recursive: true, force: true }); }
    catch {
      status = "incomplete";
      if (failureReason === "none") failureReason = "cleanup";
    }
  }
  const cleanupConfirmed = removalAcknowledged && (!selfCheck || removalVerified);
  if (!cleanupConfirmed) { status = "incomplete"; if (failureReason === "none") failureReason = "cleanup"; }
  const batchElapsedMs = batchStarted === undefined ? 0 : Math.ceil(performance.now() - batchStarted);
  const cleanupMs = cleanupStarted === undefined ? 0 : Math.ceil(performance.now() - cleanupStarted);
  if (commandOverran || managementMs > controlLimits.maxTotalMs || outputBytes > controlLimits.maxOutputBytes
    || batchElapsedMs > maxBatchWallTimeMs || cleanupMs > controlLimits.cleanupMs) {
    status = "incomplete"; if (failureReason === "none") failureReason = "control_budget";
  }
  return { stdout, status, removalAcknowledged, removalVerified, daemonCgroupVersion, containerPreflightPassed, containerStartAttempts,
    pendingContainerName: createAttempted && !cleanupConfirmed ? name : null, failureReason, control: { commands, managementMs, attachMs, cleanupMs, outputBytes,
    batchElapsedMs } };
}
