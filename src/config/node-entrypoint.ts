import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, resolve } from "node:path";
import type { ExecutionPlan } from "../policy/plan.js";
import type { SummaryLanguage } from "../reporting/summary.js";

const resolveScript = createRequire(import.meta.url).resolve;

export async function missingNodeEntrypointIndex(plan: ExecutionPlan): Promise<number | undefined> {
  const command = basename(plan.executable);
  if ((command !== "node" && command !== "nodejs") || Object.hasOwn(plan.environmentSources, "NODE_OPTIONS")) return undefined;
  const index = plan.args[0] === "--" ? 1 : 0;
  const script = plan.args[index];
  if (!script || (index === 0 && script.startsWith("-")) || !/\.(?:js|cjs|mjs)$/.test(script)) return undefined;

  const entry = resolve(plan.cwd, script);
  try {
    await stat(entry);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
  }
  // Node's default entry point resolution can also find a file by appending an extension.
  try {
    resolveScript(entry);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND" ? index : undefined;
  }
}

export function nodeEntrypointText(index: number, language: SummaryLanguage,
  options: { beforeStartup?: boolean; includeAdvice?: boolean } = {}): string[] {
  const t = (english: string, chinese: string): string => language === "zh-CN" ? chinese : english;
  const field = t(`args[${index}] (argument ${index + 1})`, `args[${index}]（第 ${index + 1} 项）`);
  const observation = options.beforeStartup
    ? t(`Before startup, ${field} did not resolve to a Node.js entry script from the service working directory.`,
      `启动前按服务工作目录解析时，找不到 ${field}指向的 Node.js 入口脚本。`)
    : t(`${field} does not resolve to a Node.js entry script from the service working directory.`,
      `${field}指向的 Node.js 入口脚本未找到。相对路径以服务工作目录为基准。`);
  const advice = t("First check this script path and cwd in the selected config. If it points to a build output, confirm that the build produced the file.",
    "先核对配置中的脚本路径和工作目录。如果指向构建产物，确认构建已生成该文件。");
  return options.includeAdvice === false ? [observation] : [observation, advice];
}
