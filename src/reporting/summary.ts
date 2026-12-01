import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { filesystemDirectoryText } from "../config/filesystem.js";
import { nodeEntrypointText } from "../config/node-entrypoint.js";
import { toolListRequest, toolListSuccess } from "../evidence/store.js";
import type { Finding, RunResult, Stage } from "../model.js";

export type SummaryLanguage = "en" | "zh-CN";
type Translate = (english: string, chinese: string) => string;

interface DiagnosisSummary {
  title: string;
  observation: string;
  nextStep?: string;
  evidenceIds?: readonly string[];
}

export const stageNames: Record<Stage, [string, string]> = {
  policy: ["authorization", "执行授权"],
  launch: ["server startup", "服务启动"],
  protocol: ["the MCP handshake", "MCP 握手"],
  discovery: ["tool discovery", "工具发现"],
  cleanup: ["process cleanup", "进程回收"],
};

function summarizeFinding(run: RunResult, finding: Finding, t: Translate): DiagnosisSummary {
  const event = run.events.find(value => value.id === finding.evidenceIds[0]);
  const stage = event ? t(...stageNames[event.stage]) : t("the current check", "当前检查");
  const evidenceIds = finding.evidenceIds.slice(0, 3);
  switch (finding.ruleId) {
    case "launch.os-error": {
      const code = event?.data.reason;
      if (code === "EACCES") return {
        title: t("MCP server startup was denied", "MCP 服务启动被系统拒绝"),
        observation: t("The operating system returned EACCES when AgentRepro tried to start the server.", "系统在启动服务时返回 EACCES。"),
        nextStep: t("First check that your current user can execute target.command and, for a script, its interpreter.",
          "先确认当前用户可以执行配置中的 target.command。若入口是脚本，也检查解释器是否可执行。"),
        evidenceIds,
      };
      return {
        title: t("MCP server could not start", "MCP 服务无法启动"),
        observation: code === "ENOENT"
          ? t("The operating system could not find a path required for launch (ENOENT).", "系统找不到启动所需的路径（ENOENT）。")
          : code === "ENOTDIR"
            ? t("A component of the launch path was expected to be a directory (ENOTDIR).", "启动路径中有一段本应指向目录（ENOTDIR）。")
            : t("The operating system rejected the attempt to create the server process.", "系统在创建服务进程时拒绝了本次启动。"),
        nextStep: t("First verify target.command and target.cwd. For a script, also verify the interpreter path.",
          "先核对 target.command 和 target.cwd 指向的路径。若入口是脚本，再核对首行声明的解释器路径。"),
        evidenceIds,
      };
    }
    case "launch.exit-before-handshake": {
      const code = event?.data.exitCode;
      const exit = code === undefined ? t(".", "。") : t(" with code " + code + ".", "，退出码 " + code + "。");
      return {
        title: t("The MCP server exited during startup", "MCP 服务在握手完成前退出"),
        observation: t("The process started and exited before completing the MCP handshake", "进程已经启动，在握手完成前退出") + exit,
        nextStep: t("First check the server's local stderr for this startup. It can identify the missing input or failing dependency.",
          "先看服务端这次启动的本地 stderr，查找缺少的启动参数或报错的依赖。"),
        evidenceIds,
      };
    }
    case "stdio.invalid-output": {
      const reason = event?.data.reason;
      return {
        title: t("The server sent invalid MCP output on stdout", "服务端 stdout 出现无效的 MCP 输出"),
        observation: reason === "invalid_json"
          ? t("A full line on stdout could not be parsed as JSON.", "stdout 上的一整行内容无法解析为 JSON。")
          : reason === "invalid_utf8"
            ? t("A full line on stdout could not be decoded as UTF-8.", "stdout 上的一整行内容无法按 UTF-8 解码。")
            : t("A full line on stdout failed the JSON-RPC message checks.", "stdout 上的一整行内容未通过 JSON-RPC 消息校验。"),
        nextStep: reason === "invalid_utf8"
          ? t("First check the encoding used by the server or its wrapper. Write MCP messages as UTF-8.", "先检查服务或启动脚本的输出编码，使用 UTF-8 写出 MCP 消息。")
          : t("First check what writes to stdout. Send ordinary logs to stderr and write one JSON-RPC message per line to stdout.",
            "先检查服务和启动脚本里写 stdout 的位置。把普通日志写到 stderr，在 stdout 上每行写一条 JSON-RPC 消息。"),
        evidenceIds,
      };
    }
    case "discovery.request-error": {
      const code = event?.data.errorCode;
      const error = code === undefined ? "" : " " + code;
      const meaning = code === ErrorCode.MethodNotFound ? t(" (method unavailable)", "（方法不可用）")
        : code === ErrorCode.InvalidParams ? t(" (parameters rejected)", "（参数被拒绝）")
        : code === ErrorCode.InternalError ? t(" (server internal error)", "（服务内部错误）") : "";
      const request = toolListRequest(run.events);
      return {
        title: t("MCP tool discovery failed", "MCP 工具发现失败"),
        observation: t(`The handshake succeeded. The server returned a matching JSON-RPC error${error}${meaning} to tools/list.`,
          `服务已经完成握手。读取工具列表时，tools/list 收到了请求 ID 匹配的 JSON-RPC 错误${error}${meaning}。`),
        nextStep: code === ErrorCode.MethodNotFound
          ? t("First check that the target server version enables the tools/list handler when it advertises tools.",
            "先核对这个服务版本是否在声明工具能力的同时启用了 tools/list 处理函数。")
          : code === ErrorCode.InvalidParams
            ? t("First check whether this server accepts the initial tools/list request without a cursor.",
              "先核对这个服务是否接受不带游标的首个 tools/list 请求。")
            : t("The internal cause is still open. First check the server's tools/list handler in the local logs.",
              "服务内部原因待查。先看服务端处理 tools/list 时的日志和异常栈。"),
        evidenceIds: request ? [request.id, ...evidenceIds] : evidenceIds,
      };
    }
    case "protocol.unsupported-version":
      return {
        title: t("The server selected a different MCP protocol version", "服务端选择了不同的 MCP 协议版本"),
        observation: t(`This checker covers stdio protocol ${run.protocolVersion}. The handshake selected another version.`,
          `当前检查器覆盖 stdio 协议 ${run.protocolVersion}。握手响应选择了其他版本。`),
        nextStep: t("First check the versions the server supports and choose a compatible configuration.", "先核对服务支持的协议版本，确认能否使用与当前检查器兼容的配置。"),
        evidenceIds,
      };
    case "timing.deadline":
      return {
        title: t(`The MCP check timed out during ${stage}`, `${stage}阶段超时`),
        observation: t("The total check deadline expired at this stage. The cause of the wait is still open.", "本次检查的总时限在这个阶段用完，等待的具体原因待查。"),
        nextStep: event?.stage === "discovery"
          ? t("First check whether the server received tools/list and sent a reply before the deadline.",
            "先查服务端是否收到 tools/list，以及是否在截止时间前发出了响应。")
          : t("First check the local startup logs and whether the server sent an initialize response.", "先查本地启动日志，确认服务是否启动完成并发出了 initialize 响应。"),
        evidenceIds,
      };
    case "stdio.incomplete-output":
      return {
        title: t("The MCP check ended with an incomplete stdout line", "MCP 检查结束时还有一行 stdout 未写完"),
        observation: t("The captured fragment had no terminating newline. The complete message is unavailable.", "采集到的片段还没有换行，现有记录只有部分消息。"),
        nextStep: t("First check for an early exit, a missing newline or output that was never flushed.", "先检查服务是否提前退出，以及写出消息后有没有换行并刷新输出。"),
        evidenceIds,
      };
    case "collection.budget":
      return {
        title: t("The MCP check reached its evidence limit", "MCP 检查达到证据采集上限"),
        observation: t(`Collection stopped during ${stage}. The available evidence is incomplete.`, `采集在${stage}阶段停止，现有证据不完整。`),
        nextStep: t("First look for unusually large messages or repeated output and reduce that output before checking again.",
          "先检查是否有特别大的消息或反复输出的调试日志，减少这部分输出后再检查。"),
        evidenceIds,
      };
    case "cleanup.unverified":
      return {
        title: t("MCP process cleanup needs checking", "需要核对 MCP 服务进程是否已回收"),
        observation: t("AgentRepro could not confirm that the process group had exited.", "AgentRepro 未能确认这次启动的进程组已退出。"),
        nextStep: t("First check locally for processes left by this run before checking again.", "再次检查之前，先在本地确认这次运行是否留下服务进程。"),
        evidenceIds,
      };
    default:
      return {
        title: t(`The MCP check stopped during ${stage}`, `${stage}阶段的检查中止`),
        observation: t("The available events identify where the check stopped. The underlying cause is still open.", "现有事件能指出停止的环节，具体原因待查。"),
        nextStep: t("First check the server's local logs for this stage.", `先查服务端本地日志中与${stage}对应的报错。`),
        evidenceIds,
      };
  }
}

export function describeDiagnosis(run: RunResult, language: SummaryLanguage = "en", options: { includeNextStep?: boolean } = {}): string[] {
  const t: Translate = (english, chinese) => language === "zh-CN" ? chinese : english;
  const ordinary = run.findings.filter(finding => finding.ruleId !== "cleanup.unverified");
  const finding = ordinary.find(value => value.verdict === "confirmed")
    ?? ordinary.find(value => value.ruleId !== "execution.incomplete") ?? ordinary[0] ?? run.findings[0];
  const cancelled = run.events.find(event => event.type === "cancelled");
  const discovered = run.events.find(event => event.type === "discovery_succeeded");
  const handshake = run.events.find(event => event.type === "protocol_established");
  const cleanup = run.events.find(event => event.type === "cleanup_failed");

  let summary: DiagnosisSummary;
  if (run.outcome === "cancelled") {
    summary = {
      title: t("The MCP check was cancelled", "MCP 检查已取消"),
      observation: cancelled
        ? t(`The check was cancelled during ${t(...stageNames[cancelled.stage])}.`, `检查在${t(...stageNames[cancelled.stage])}阶段被取消。`)
        : t("The saved result records a cancellation.", "这份报告记录了取消结果。"),
      evidenceIds: cancelled ? [cancelled.id] : [],
    };
  } else if (finding) {
    summary = summarizeFinding(run, finding, t);
  } else if (run.outcome === "healthy" && handshake) {
    const count = discovered?.data.toolCount;
    const list = toolListSuccess(run.events);
    summary = {
      title: t("The MCP checks passed", "MCP 已执行的检查通过"),
      observation: count === undefined
        ? t("The server completed the MCP handshake. The recorded checks cover startup and the handshake.", "服务完成了 MCP 握手。本次记录覆盖启动和握手。")
        : t(`The handshake succeeded and the first page listed ${count} ${count === 1 ? "tool" : "tools"}.`,
          `握手成功，工具列表第一页返回 ${count} 个工具。`),
      evidenceIds: list ? [handshake.id, list.request.id, list.reply.id, list.completed.id]
        : discovered ? [handshake.id, discovered.id] : [handshake.id],
    };
  } else {
    summary = {
      title: t("The evidence is inconclusive", "现有证据不足以定位故障"),
      observation: t("The recorded events did not establish a specific failure.", "现有事件尚未确认具体故障。"),
      nextStep: t("First check the local server logs around the last completed stage.", "先查服务端本地日志，核对最后完成的环节之后发生了什么。"),
    };
  }

  const lines = [summary.title, summary.observation];
  const missingEntry = run.missingNodeEntrypointIndex;
  const directories = run.filesystemDirectories;
  const earlyExit = run.outcome === "failed" && finding?.ruleId === "launch.exit-before-handshake";
  const entrypointClue = earlyExit && missingEntry !== undefined;
  const directoryClue = earlyExit && !entrypointClue
    && (directories?.issues.some(issue => issue.reason === "missing" || issue.reason === "not-directory") ?? false);
  const showNextStep = options.includeNextStep !== false;
  if (summary.nextStep && showNextStep && !entrypointClue && !directoryClue) lines.push(summary.nextStep);
  if (summary.evidenceIds?.length) lines.push(t("Evidence ", "依据 ") + summary.evidenceIds.join(", "));
  if (missingEntry !== undefined) {
    lines.push(...nodeEntrypointText(missingEntry, language, { beforeStartup: true, includeAdvice: showNextStep && entrypointClue }));
  }
  if (directories) {
    lines.push(...filesystemDirectoryText(directories, language, { beforeStartup: true, includeAdvice: showNextStep && directoryClue }));
  }
  if (cleanup && !summary.evidenceIds?.includes(cleanup.id)) {
    lines.push(t(`Also check for leftover server processes (${cleanup.id}).`, `另请在本地核对是否有遗留服务进程（${cleanup.id}）。`));
  }
  return lines;
}
