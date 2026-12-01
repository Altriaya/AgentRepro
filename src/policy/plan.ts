import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import type { ReproCase } from "../config/case.js";
import { InputError, PROTOCOL_VERSION } from "../model.js";
import { DISCOVERY_LIMITS, INSPECTOR_LOGGING_LIMITS, INSPECTOR_LOGGING_PROFILE, type UnitLimits } from "./budget.js";

export interface ExecutionPlan {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environmentSources: Readonly<Record<string, string>>;
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly maxProcessStarts: 1;
  readonly maxToolCalls: 0;
  readonly maxConcurrency: 1;
  readonly maxWallTimeMs: number;
  readonly maxOutputBytes: number;
  readonly maxLineBytes: number;
  readonly maxEvents: number;
  readonly budget: Readonly<UnitLimits>;
}

export interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  plan: ExecutionPlan;
}

declare const grantBrand: unique symbol;
export interface ExecutionGrant { readonly [grantBrand]: true }
const prepared = new WeakMap<ExecutionPlan, LaunchSpec>();
const grants = new WeakMap<ExecutionGrant, LaunchSpec>();

export async function preparePlan(input: ReproCase, baseDirectory: string, environment: NodeJS.ProcessEnv = process.env,
  profileId?: typeof INSPECTOR_LOGGING_PROFILE, sourceLabels?: ReadonlyMap<string, string>): Promise<ExecutionPlan> {
  if (process.platform === "win32") throw new InputError("Windows process launching is not supported by this slice.");
  const env: Record<string, string> = {};
  const sources: Record<string, string> = {};
  if (environment.PATH !== undefined) {
    env.PATH = environment.PATH;
    sources.PATH = sourceLabels?.get("PATH") ?? "parent PATH";
  }
  for (const [key, binding] of Object.entries(input.target.env)) {
    const value = environment[binding.fromEnv];
    if (value === undefined) throw new InputError("Required environment variable " + binding.fromEnv + " is missing. Provide it in the current shell before checking again.");
    env[key] = value;
    sources[key] = sourceLabels?.get(binding.fromEnv) ?? `parent environment variable ${binding.fromEnv}`;
  }
  let cwd: string;
  try {
    cwd = await realpath(resolve(baseDirectory, input.target.cwd ?? "."));
    if (!(await stat(cwd)).isDirectory()) throw new Error("Not a directory");
  } catch { throw new InputError("Working directory is unavailable. Check target.cwd and access to its parent directories."); }

  let executable = input.target.command;
  if (isAbsolute(executable) || executable.includes("/")) {
    executable = resolve(cwd, executable);
  } else {
    let found: string | undefined;
    for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const candidate = resolve(cwd, directory, executable);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) { found = candidate; break; }
      } catch { /* Static lookup only: never execute for a version or probe. */ }
    }
    if (!found) throw new InputError("No executable was found for target.command in PATH. Verify the name or supply an absolute executable path.");
    executable = found;
  }
  if (/\.(cmd|bat)$/i.test(executable)) throw new InputError("Shell launcher files are not supported. Supply an executable directly.");

  const unitLimits = profileId === INSPECTOR_LOGGING_PROFILE ? INSPECTOR_LOGGING_LIMITS : DISCOVERY_LIMITS;
  const plan: ExecutionPlan = Object.freeze({
    executable, args: Object.freeze([...input.target.args]), cwd,
    environmentSources: Object.freeze(sources), protocolVersion: PROTOCOL_VERSION,
    maxProcessStarts: 1, maxToolCalls: 0, maxConcurrency: 1,
    maxWallTimeMs: input.limits.maxWallTimeMs,
    maxOutputBytes: input.limits.maxOutputBytes,
    maxLineBytes: Math.min(262144, input.limits.maxOutputBytes), maxEvents: 2048,
    budget: Object.freeze({ ...unitLimits, maxWallTimeMs: input.limits.maxWallTimeMs,
      maxOutputBytes: input.limits.maxOutputBytes, maxLineBytes: Math.min(262144, input.limits.maxOutputBytes) }),
  });
  prepared.set(plan, { executable, args: [...input.target.args], cwd, env, plan });
  return plan;
}

export function authorizePlan(plan: ExecutionPlan, method: "explicit_cli_yes" | "interactive_confirmation"): ExecutionGrant {
  const spec = prepared.get(plan);
  if (!spec || !["explicit_cli_yes", "interactive_confirmation"].includes(method)) {
    throw new InputError("A prepared plan and explicit authorization are required.");
  }
  const grant = Object.freeze({}) as ExecutionGrant;
  grants.set(grant, spec);
  return grant;
}

// The runner consumes a one-use grant. A plain object or an edited plan cannot launch.
export function consumeGrant(grant: ExecutionGrant): LaunchSpec {
  const spec = grants.get(grant);
  if (!spec) throw new InputError("Execution authorization is missing or was already consumed.");
  grants.delete(grant);
  return { ...spec, args: [...spec.args], env: { ...spec.env } };
}

export function describePlan(plan: ExecutionPlan, options: { redactArguments?: boolean } = {}): string {
  return [
    "AgentRepro execution plan",
    "Isolation: none (native process execution). Use lab for the isolated research entry.",
    `Executable: ${JSON.stringify(plan.executable)}`,
    options.redactArguments ? `Arguments: ${plan.args.length} from the selected config file. Review them there before authorizing.`
      : `Arguments: ${JSON.stringify(plan.args)}`,
    `Working directory: ${JSON.stringify(plan.cwd)}`,
    `Environment sources: ${JSON.stringify(plan.environmentSources)}`,
    "All other parent environment variables are excluded. No .env files are read.",
    `Protocol: stdio / ${plan.protocolVersion} (explicit legacy mode; no probe processes)`,
    "Requests: initialize, notifications/initialized, one tools/list if tools are advertised.",
    `Budget: ${plan.maxProcessStarts} process; ${plan.maxToolCalls} tool calls; ${plan.maxWallTimeMs} ms execution + up to 1500 ms cleanup.`,
    "Accounting: start attempts (including failed starts), RPC attempts, control messages, server requests, bytes, events and artifacts.",
    `Collection: ${plan.maxOutputBytes} total output bytes; ${plan.maxLineBytes} bytes per line; ${plan.maxEvents} events.`,
    "Starting this server executes local third-party code. It may access files or the network; external API cost is unknown.",
    "Authorization permits startup and discovery only. Review arguments locally; this plan is not exported.",
  ].join("\n");
}
