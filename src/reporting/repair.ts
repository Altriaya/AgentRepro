import type { readFilesystemRepair } from "../bundle/repair.js";
import { exitBeforeHandshake, toolListRequest, toolListSuccess } from "../evidence/store.js";
import { same } from "../lab/plan.js";
import { describeDiagnosis, type SummaryLanguage } from "./summary.js";

type RepairEvidence = NonNullable<Awaited<ReturnType<typeof readFilesystemRepair>>>;

export function describeFilesystemRepair(evidence: RepairEvidence, language: SummaryLanguage): string[] {
  const t = (english: string, chinese: string): string => language === "zh-CN" ? chinese : english;
  const uncertain = t("Repair verification is inconclusive", "证据不足，暂无法确认修复");
  if (!evidence.complete) {
    return [uncertain, t("The archive is missing one or both trial records.", "归档缺少完整的修复前后记录。")];
  }

  const { before, after, changed, sameConfiguration, matchedConditions, budgetAndCleanup, expectedExitCode, minTools } = evidence;
  const earlyExit = exitBeforeHandshake(before.run.events);
  const handshake = after.run.events.find(event => event.type === "protocol_established" && event.stage === "protocol");
  const list = toolListSuccess(after.run.events);
  const beforePassed = before.run.outcome === "failed" && earlyExit?.data.exitCode === expectedExitCode
    && same(before.rpcMethods, ["initialize"]);
  const afterPassed = after.run.outcome === "healthy" && handshake !== undefined
    && list !== undefined && list.toolCount >= minTools && same(after.rpcMethods, ["initialize", "tools/list"]);

  if (sameConfiguration && matchedConditions && budgetAndCleanup && beforePassed && afterPassed) {
    const starts = before.used.processStarts + after.used.processStarts;
    const rpc = before.used.rpcRequests + after.used.rpcRequests;
    const { toolCount } = list;
    const ids = [handshake.id, list.request.id, list.reply.id, list.completed.id].join(", ");
    return [
      t("Filesystem MCP repair verified", "Filesystem MCP 修复验证通过"),
      t(`The change was to add the missing ${changed} directory. Both trials used the same image and launch configuration.`,
        `本次改动是补齐配置引用的 ${changed} 目录。两次使用相同的镜像和启动配置。`),
      t(`Before the change, the server exited with code ${expectedExitCode} before the handshake (evidence ${earlyExit.id}).`,
        `修复前，服务在握手完成前退出，退出码 ${expectedExitCode}（依据 ${earlyExit.id}）。`),
      t(`After the change, the handshake passed and the first page listed ${toolCount} ${toolCount === 1 ? "tool" : "tools"} (evidence ${ids}).`,
        `修复后，握手通过，工具列表第一页返回 ${toolCount} 个工具（依据 ${ids}）。`),
      t(`Checked startup, handshake, and discovery with ${starts} starts, ${rpc} RPC requests, and zero tool calls.`,
        `验证覆盖启动、握手和工具发现，共 ${starts} 次启动、${rpc} 个 RPC 请求、0 次工具调用。`),
    ];
  }

  const lines = [uncertain];
  if (!sameConfiguration || !matchedConditions) {
    lines.push(t("The saved trials do not establish that only the directory condition changed.",
      "保存的试次未能确认只有目录条件发生变化。"));
  }
  if (!budgetAndCleanup) {
    lines.push(t("The saved budget or cleanup records did not meet the plan.",
      "实际预算或回收记录未满足计划。"));
  }
  if (!beforePassed) {
    lines.push(t(`The before report needs a pre-handshake exit with code ${expectedExitCode}.`,
      `修复前的判据是握手前以退出码 ${expectedExitCode} 退出。`), ...describeDiagnosis(before.run, language));
  }
  if (!afterPassed) {
    const request = toolListRequest(after.run.events);
    if (after.run.outcome !== "healthy") {
      lines.push("", t("After the change", "修复后"), ...describeDiagnosis(after.run, language));
    } else if (request && !list) {
      lines.push(t(`Tool discovery after the change has insufficient response evidence for request ${request.id}.`,
        `修复后，工具列表请求 ${request.id} 缺少可核对的成功响应。`));
    } else {
      lines.push(t("The after report has insufficient handshake or discovery evidence for the planned checks.",
        "修复后的握手或工具发现证据未达到计划判据。"));
    }
  }
  return lines;
}
