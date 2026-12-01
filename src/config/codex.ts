import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse, TomlError } from "smol-toml";
import { z } from "zod/v4";
import { asText, readArtifact } from "../bundle/read.js";
import { InputError, PROTOCOL_VERSION, type ConfigurationObservations } from "../model.js";
import { preparePlan, type ExecutionPlan } from "../policy/plan.js";
import type { SummaryLanguage } from "../reporting/summary.js";
import { envName, parseCase } from "./case.js";
import { filesystemDirectoryText, inspectFilesystemDirectories } from "./filesystem.js";
import { missingNodeEntrypointIndex, nodeEntrypointText } from "./node-entrypoint.js";

const serverSchema = z.object({
  enabled: z.boolean().default(true),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  url: z.string().min(1).optional(),
  environment_id: z.string().default("local"),
  env: z.record(envName, z.string().regex(/^[^\0]*$/)).default({}),
  env_vars: z.array(z.union([envName, z.strictObject({
    name: envName,
    source: z.enum(["local", "remote"]).default("local"),
  })])).max(128).default([]),
});
const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export interface CodexSnapshot {
  path: string;
  servers: ReadonlyMap<string, unknown>;
}

export async function readCodexSnapshot(file?: string): Promise<CodexSnapshot> {
  const path = resolve(file ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"));
  let source: string;
  try {
    source = asText(await readArtifact(await realpath(path), 1024 * 1024));
  } catch {
    throw new InputError("Cannot read " + JSON.stringify(path) + ". Choose a UTF-8 Codex config.toml of at most 1 MiB.");
  }
  try {
    const parsed = parse(source, { unsafeKeyBehaviour: "throw", maxDepth: 64 });
    if (!Object.hasOwn(parsed, "mcp_servers")) return { path, servers: new Map() };
    if (!isTable(parsed.mcp_servers)) throw new InputError("Set mcp_servers to a table of named MCP servers.");
    return { path, servers: new Map(Object.entries(parsed.mcp_servers)) };
  } catch (error) {
    if (error instanceof InputError) throw error;
    const location = error instanceof TomlError && Number.isSafeInteger(error.line) && error.line > 0
      ? " at line " + error.line : "";
    throw new InputError("Invalid Codex TOML" + location + " in " + JSON.stringify(path) + ".");
  }
}

type Transport = "stdio" | "http" | "unknown";
type Assessment =
  | ({ status: "ready"; transport: "stdio"; plan: ExecutionPlan; missingEnv: string[]; configuredEnvCount: number }
      & ConfigurationObservations)
  | { status: "disabled" | "unsupported" | "problem"; transport: Transport; reason: string };

export async function inspectCodexServer(value: unknown, language: SummaryLanguage,
  environment: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<Assessment> {
  const t = (en: string, zh: string): string => language === "zh-CN" ? zh : en;
  const transport = isTable(value) && typeof value.url === "string" ? "http"
    : isTable(value) && typeof value.command === "string" ? "stdio" : "unknown";
  const parsed = serverSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const label = typeof field === "string" && Object.hasOwn(serverSchema.shape, field) ? field : "server table";
    return { status: "problem", transport, reason: t("Check the format of " + label + ".", "检查 " + label + " 的配置格式。") };
  }
  const server = parsed.data;
  if (!server.enabled) return { status: "disabled", transport, reason: t("This entry is disabled in the selected file.", "此服务在选中的配置里已禁用。") };
  if (server.url && server.command) {
    return { status: "problem", transport: "unknown", reason: t("Set either command or url for this server.", "command 和 url 同时存在，请确认要使用哪种传输方式。") };
  }
  if (server.url || server.environment_id !== "local") {
    return { status: "unsupported", transport, reason: t("This checker handles local stdio servers. This entry uses HTTP or a remote executor.", "此条目使用 HTTP 或远程执行环境，当前检查范围是本地 stdio。") };
  }
  if (!server.command) return { status: "problem", transport, reason: t("Set command to the local MCP executable.", "缺少 command，请检查服务的启动命令。") };
  if (server.env_vars.some(value => typeof value !== "string" && value.source === "remote")) {
    return { status: "unsupported", transport, reason: t("This entry refers to environment variables on a remote executor. The check uses the local environment.",
      "此条目引用远程执行器上的环境变量。当前检查使用本地环境。") };
  }

  const forwarded = server.env_vars.map(value => typeof value === "string" ? value : value.name);
  const configured = Object.keys(server.env);
  const resolvedEnvironment: NodeJS.ProcessEnv = {
    PATH: environment.PATH,
    ...Object.fromEntries(forwarded.map(name => [name, Object.hasOwn(environment, name) ? environment[name] : undefined])),
    ...server.env,
  };
  const missingEnv = [...new Set(forwarded)].filter(name => resolvedEnvironment[name] === undefined);
  const names = [...new Set([...forwarded, ...configured])];
  // Keep the case reference-only. Values belong to the local, in-memory launch specification.
  const env = Object.fromEntries(names.filter(name => resolvedEnvironment[name] !== undefined)
    .map(name => [name, { fromEnv: name }]));
  const sourceLabels = new Map(configured.map(name => [name, "selected Codex config.toml"]));
  try {
    const input = parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
      target: { command: server.command, args: server.args, cwd: server.cwd, env } });
    const plan = await preparePlan(input, cwd, resolvedEnvironment, undefined, sourceLabels);
    try {
      if (!(await stat(plan.executable)).isFile()) throw new Error("Executable is not a file");
      await access(plan.executable, constants.X_OK);
    } catch {
      return { status: "problem", transport, reason: t("The program at command is missing or cannot be executed. Check its path and permissions.", "command 指向的程序不存在或不可执行。先核对路径和执行权限。") };
    }
    const [entrypointIndex, filesystemDirectories] = await Promise.all([
      missingNodeEntrypointIndex(plan), inspectFilesystemDirectories(plan),
    ]);
    return { status: "ready", transport: "stdio", plan, missingEnv, configuredEnvCount: configured.length,
      missingNodeEntrypointIndex: entrypointIndex, filesystemDirectories };
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return { status: "problem", transport, reason: error.message };
  }
}

export function codexSnapshotLabel(snapshot: CodexSnapshot, language: SummaryLanguage): string {
  const path = JSON.stringify(snapshot.path);
  return language === "zh-CN"
    ? "Codex 配置快照 " + path + "\n检查使用此文件。相对工作目录以本次运行的目录为基准。"
    : "Codex configuration snapshot " + path + "\nThis check uses the selected file. Relative work directories are based on the current directory.";
}

export function codexAssessmentText(name: string, assessment: Assessment, language: SummaryLanguage): string {
  const t = (en: string, zh: string): string => language === "zh-CN" ? zh : en;
  const labels = {
    ready: t("static checks passed", "静态检查通过"),
    disabled: t("disabled", "已禁用"),
    unsupported: t("unsupported", "当前范围未覆盖"),
    problem: t("check configuration", "需要检查配置"),
  };
  let status = labels[assessment.status];
  if (assessment.status === "ready") {
    if (assessment.missingNodeEntrypointIndex !== undefined) status = t("check Node.js entry script", "需要核对 Node.js 入口脚本");
    else if (assessment.filesystemDirectories?.issues.length) status = t("check Filesystem directories", "需要核对 Filesystem 允许目录");
  }
  const title = JSON.stringify(name) + " (" + assessment.transport + ") · " + status;
  if (assessment.status !== "ready") return title + "\n  " + assessment.reason;
  const details: string[] = [];
  if (assessment.missingNodeEntrypointIndex !== undefined) {
    details.push(...nodeEntrypointText(assessment.missingNodeEntrypointIndex, language));
  }
  if (assessment.configuredEnvCount) {
    details.push(t(`Environment values from this file: ${assessment.configuredEnvCount}.`,
      `${assessment.configuredEnvCount} 项环境变量来自此配置文件。`));
  }
  if (assessment.missingEnv.length) {
    details.push(t("Forwarded variables absent in this shell: ", "当前 shell 缺少这些转发变量：")
      + assessment.missingEnv.join(", ") + t(". The check will omit them.", "。本次检查会省略这些变量。"));
  }
  if (assessment.filesystemDirectories) details.push(...filesystemDirectoryText(assessment.filesystemDirectories, language));
  return [title, ...details.map(line => "  " + line)].join("\n");
}
