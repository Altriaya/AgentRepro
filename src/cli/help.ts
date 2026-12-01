import { basename, dirname } from "node:path";
import { InputError, VERSION } from "../model.js";
import type { SummaryLanguage } from "../reporting/summary.js";

const commands = ["demo", "scan", "check", "explain", "export"] as const;
const labCommands = ["lab plan", "lab self-check", "lab run", "lab compare"] as const;
export type HelpTopic = "root" | "lab" | typeof commands[number] | typeof labCommands[number];

type Translation = readonly [english: string, chinese: string];
type Option = readonly [label: string, english: string, chinese: string];
interface HelpPage {
  summary: Translation;
  usage: readonly string[];
  options?: readonly Option[];
  commands?: readonly HelpTopic[];
  examples?: readonly string[];
}

const client: Option = ["--client codex", "Read a Codex MCP configuration snapshot.", "读取一份 Codex MCP 配置快照。"];
const config: Option = ["--config FILE", "Select a config.toml file. Defaults to the user configuration.", "选用指定的 config.toml，省略时使用用户级配置。"];
const before: Option = ["--before REPORT_DIRECTORY", "Select the saved report from before a change.", "指定改动前保存的报告目录。"];
const plan: Option = ["--plan", "Preview the startup plan with zero target starts.", "仅预览启动计划，目标启动次数为 0。"];
const yes: Option = ["--yes", "Authorize startup and discovery in non-interactive use.", "在非交互场景中授权启动与工具发现。"];
const out: Option = ["--out NEW_DIRECTORY", "Write the report to a new directory under an existing parent.", "将报告写入新目录，其父目录须已存在。"];
const labApproval: Option[] = [
  ["--approve-plan SHA256", "Approve the exact SHA-256 of the selected file.", "授权所选文件的精确 SHA-256 摘要。"],
  ["--yes", "Authorize running the reviewed plan or case.", "授权执行已审阅的计划或案例。"],
  ["--docker PATH", "Use the specified absolute path to Docker.", "指定 Docker 可执行文件的绝对路径。"],
  ["--socket PATH", "Connect to the specified Docker socket by absolute path.", "指定 Docker socket 的绝对路径。"],
  out,
];
const labRunFlags = "--approve-plan SHA256 --yes --docker PATH --socket PATH --out NEW_DIRECTORY";

const pages: Record<HelpTopic, HelpPage> = {
  root: {
    summary: ["Turn MCP failures into reproducible bug reports.", "将本地 MCP 故障整理成可复现的问题报告。"],
    usage: ["COMMAND [OPTIONS]"], commands,
    examples: ["demo --case stdout-noise --plan", "check --help"],
  },
  demo: {
    summary: ["Try an included stdio server. The demo requires no API key.", "体验内置 stdio 服务，无需 API Key。"],
    usage: ["--case NAME [OPTIONS]"],
    options: [["--case NAME", "Choose healthy, stdout-noise, or stderr-log.", "选择 healthy、stdout-noise 或 stderr-log。"], plan, yes, out],
    examples: ["demo --case stdout-noise --plan", "demo --case stdout-noise"],
  },
  scan: {
    summary: ["List Codex MCP services and check their configuration with zero target starts.", "只读列出 Codex MCP 服务与静态检查结果，目标启动次数为 0。"],
    usage: ["--client codex [--config FILE] [--server NAME]"],
    options: [client, config, ["--server NAME", "Show only this configured service.", "只查看配置中的这个服务。"]],
    examples: ["scan --client codex", "scan --client codex --config ./config.toml"],
  },
  check: {
    summary: ["Check local stdio startup, handshake, and tool discovery. Use scan to find the service name.", "检查本地 stdio 的启动、握手与工具发现。可先用 scan 查看实际服务名。"],
    usage: ["--client codex --server NAME [OPTIONS]", "--case FILE [OPTIONS]"],
    options: [client, ["--server NAME", "Select a service name from scan.", "填写 scan 输出中的服务名。"], config,
      ["--case FILE", "Read a case JSON that describes the local stdio target.", "从案例 JSON 读取本地 stdio 目标。"], before, plan, yes, out],
    examples: ["scan --client codex", "check --client codex --server my-server --plan", "check --case ./case.json --plan"],
  },
  explain: {
    summary: ["Read or compare saved reports offline. Use the path printed on the Report line.", "离线解读或对照已有报告。目录路径来自检查输出里的 Report 一行。"],
    usage: ["REPORT_DIRECTORY [--before REPORT_DIRECTORY]"], options: [before],
    examples: ["explain ./stdout-noise-report", "explain ./after-report --before ./before-report"],
  },
  export: {
    summary: ["Generate a shareable, redacted package offline from saved evidence.", "从已有证据离线生成可分享的脱敏报告包。"],
    usage: ["REPORT_DIRECTORY --public --out NEW_DIRECTORY [--case FILE]"],
    options: [["--public", "Create a public export for review before sharing.", "生成公开导出包，供分享前审阅。"], out,
      ["--case FILE", "Attach a reviewed case that matches the B2 report and its batch.json.", "附加与 B2 报告及其 batch.json 匹配的已审阅案例。"]],
    examples: ["export ./stdout-noise-report --public --out ./public-report"],
  },
  lab: {
    summary: ["Prepare or execute an isolated research plan.", "准备或执行隔离研究计划。"],
    usage: ["COMMAND [OPTIONS]"], commands: labCommands,
    examples: ["lab plan --help", "lab compare --help"],
  },
  "lab plan": {
    summary: ["Draft a plan offline from a source checkout. Without --out, print it to stdout.", "在源码目录离线生成计划草案。省略 --out 时输出到终端。"],
    usage: ["[--self-check | --compare [--inspector]] [--out NEW_FILE]"],
    options: [["--self-check", "Draft an isolation self-check plan.", "生成隔离自检计划。"],
      ["--compare", "Draft a development comparison plan.", "生成开发对照计划。"],
      ["--inspector", "Include the Inspector baseline in a comparison.", "在对照计划中加入 Inspector 基线。"],
      ["--out NEW_FILE", "Save the plan to a new file.", "把计划保存到新文件。"]],
    examples: ["lab plan --self-check --out ./self-check.json", "lab plan --compare --inspector"],
  },
  "lab self-check": {
    summary: ["Verify the isolation settings of the prepared Docker environment.", "验证已准备的 Docker 环境的隔离设置。"],
    usage: [`--plan FILE ${labRunFlags}`], options: labApproval,
  },
  "lab run": {
    summary: ["Run the approved development fixture plan in the prepared Docker environment.", "在已准备的 Docker 环境执行已授权的开发样例计划。"],
    usage: [`--plan FILE ${labRunFlags}`], options: labApproval,
  },
  "lab compare": {
    summary: ["Run an approved comparison plan, fixed-image case, or research suite.", "执行已授权的对照计划、固定镜像案例或研究批次。"],
    usage: [`(--plan FILE | --case FILE | --suite FILE) ${labRunFlags}`], options: labApproval,
  },
};

function translated(language: SummaryLanguage, english: string, chinese: string): string {
  return language === "zh-CN" ? chinese : english;
}

export function labHelpTopic(command: string | undefined): HelpTopic {
  return labCommands.find(topic => topic === `lab ${command}`) ?? "lab";
}

export function mainHelpTopic(positionals: readonly string[]): HelpTopic {
  if (positionals[0] === "lab") return labHelpTopic(positionals[1]);
  return commands.find(command => command === positionals[0]) ?? "root";
}

function commandName(): string {
  const launched = process.argv[1];
  if (!launched || basename(launched) !== "arpro") return "agentrepro";
  return dirname(launched) === process.cwd() ? "./arpro" : "arpro";
}

export function exampleCommand(args: string, language: SummaryLanguage): string {
  const localeOption = language === "zh-CN" ? " --lang zh-CN" : "";
  return `${commandName()} ${args}${localeOption}`;
}

export function printHelp(topic: HelpTopic, language: SummaryLanguage): number {
  const page = pages[topic];
  const title = topic === "root" ? `AgentRepro ${VERSION}` : `AgentRepro ${topic}`;
  const invocation = topic === "root" ? commandName() : `${commandName()} ${topic}`;
  const lines = [title, translated(language, ...page.summary), "", translated(language, "Usage", "用法"),
    ...page.usage.map(usage => `  ${invocation} ${usage}`)];
  if (page.commands) {
    lines.push("", translated(language, "Commands", "命令"), ...page.commands.map(command =>
      `  ${command.padEnd(15)} ${translated(language, ...pages[command].summary)}`));
  }
  const options: Option[] = [...(page.options ?? []),
    ["--lang en|zh-CN", "Select English (default) or Simplified Chinese.", "选择英文（默认）或简体中文。"],
    ["-h, --help", "Show help for this command.", "查看当前命令的帮助。"]];
  lines.push("", translated(language, "Options", "选项"), ...options.map(([flag, en, zh]) =>
    `  ${flag.padEnd(28)} ${translated(language, en, zh)}`));
  if (page.examples) {
    lines.push("", translated(language, "Examples", "示例"), ...page.examples.map(example => `  ${exampleCommand(example, language)}`));
  }
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

export function usageError(topic: HelpTopic, language: SummaryLanguage, english: string, chinese: string): InputError {
  const help = exampleCommand(topic === "root" ? "--help" : `${topic} --help`, language);
  return new InputError(translated(language, english, chinese) + "\n"
    + translated(language, `Run ${help} for examples and options.`, `运行 ${help} 查看示例和选项。`));
}

export function missingArguments(topic: HelpTopic, language: SummaryLanguage, missing: readonly string[]): InputError {
  return usageError(topic, language, `Missing ${missing.join(", ")}.`, `缺少 ${missing.join("、")}。`);
}
