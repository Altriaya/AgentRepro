import { realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { FilesystemDirectoryCheck, FilesystemDirectoryReason } from "../model.js";
import type { ExecutionPlan } from "../policy/plan.js";
import type { SummaryLanguage } from "../reporting/summary.js";

const packageEntry = "/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js";
const packageSpec = /^@modelcontextprotocol\/server-filesystem(?:@(?:latest|[0-9]+\.[0-9]+\.[0-9]+))?$/;

async function firstDirectoryArgument(plan: ExecutionPlan): Promise<number | undefined> {
  const command = basename(plan.executable);
  if (command === "npx") {
    const index = plan.args[0] === "-y" || plan.args[0] === "--yes" ? 1 : 0;
    return packageSpec.test(plan.args[index] ?? "") ? index + 1 : undefined;
  }
  if (command === "node" || command === "nodejs") {
    const [entry] = plan.args;
    return entry && !entry.startsWith("-") && resolve(plan.cwd, entry).endsWith(packageEntry) ? 1 : undefined;
  }
  if (command === "mcp-server-filesystem") {
    const entry = await realpath(plan.executable).catch(() => undefined);
    if (entry?.endsWith(packageEntry)) return 0;
  }
  return undefined;
}

type DirectoryIssue = FilesystemDirectoryCheck["issues"][number];

async function inspectDirectory(arg: string, cwd: string, index: number): Promise<DirectoryIssue | undefined> {
  // Paths requiring host-specific expansion or normalization are outside this local check.
  if (arg === "--" || arg.startsWith("~") || arg.startsWith("$") || arg.includes("${")
    || arg.trim() !== arg || /["']$/.test(arg)) return { index, reason: "unresolved" };
  try {
    const info = await stat(resolve(cwd, arg));
    if (!info.isDirectory()) return { index, reason: "not-directory" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "ENOENT" ? "missing" : code === "ENOTDIR" ? "not-directory"
      : code === "EACCES" || code === "EPERM" ? "permission" : "unverified";
    return { index, reason };
  }
  return undefined;
}

export async function inspectFilesystemDirectories(plan: ExecutionPlan): Promise<FilesystemDirectoryCheck | undefined> {
  const start = await firstDirectoryArgument(plan);
  if (start === undefined || start >= plan.args.length) return undefined;
  const args = plan.args.slice(start);
  const observations = await Promise.all(args.map((arg, i) => inspectDirectory(arg, plan.cwd, start + i)));
  return { total: args.length, issues: observations.filter(issue => issue !== undefined) };
}

export function filesystemDirectoryText(check: FilesystemDirectoryCheck, language: SummaryLanguage,
  options: { beforeStartup?: boolean; includeAdvice?: boolean } = {}): string[] {
  const t = (english: string, chinese: string): string => language === "zh-CN" ? chinese : english;
  if (!check.issues.length) {
    return [options.beforeStartup
      ? t(`Before startup, all ${check.total} Filesystem arguments checked resolved to local directories.`,
        `启动前检查显示，Filesystem 的 ${check.total} 项允许目录参数均解析为本机目录。`)
      : t(`All ${check.total} Filesystem directory arguments resolve to local directories.`,
      `Filesystem 的 ${check.total} 项允许目录参数在本机解析后均为目录。`)];
  }
  const details: Record<FilesystemDirectoryReason, [string, string]> = {
    missing: [t("resolved to a missing path.", "在本机解析后的路径不存在。"),
      t("Check that this argument in the config points to the directory you intend to allow.", "先核对配置中的这一项是否指向你希望授权的目录。")],
    "not-directory": [t("resolved to a file or a path with a non-directory component.", "解析到的路径含有非目录项。"),
      t("Check this argument and its parent path.", "先核对这一项及其父路径。")],
    permission: [t("could not be inspected with the available permissions.", "受当前访问权限限制，无法核对。"),
      t("Check access to the directory and its parents.", "检查这一项及其父目录的访问权限。")],
    unresolved: [t("needs review in the target environment.", "需要在服务环境中核对解析结果。"),
      t("Use an explicit path for local checking.", "使用明确的目录路径可在本机检查。")],
    unverified: [t("could not be inspected locally.", "在本机无法核对。"),
      t("Check the directory's availability.", "检查这一项指向的目录是否可用。")],
  };
  return [
    options.beforeStartup
      ? t("Before startup, Filesystem directories were checked relative to the planned working directory.",
        "启动前的配置检查按服务工作目录核对了 Filesystem 允许目录。")
      : t("Filesystem directory arguments are checked locally relative to the service working directory.",
        "Filesystem 允许目录按本机启动计划核对，相对路径以服务工作目录为基准。"),
    ...check.issues.map(({ index, reason }) => {
      const [observation, advice] = details[reason];
      const prefix = t(`args[${index}] (argument ${index + 1}) `, `args[${index}]（第 ${index + 1} 项）`);
      return options.includeAdvice === false ? prefix + observation : prefix + observation + t(" ", "") + advice;
    }),
  ];
}
