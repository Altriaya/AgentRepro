import { toolListRequest, toolListSuccess } from "../evidence/store.js";
import type { RunResult } from "../model.js";
import { describeDiagnosis, stageNames, type SummaryLanguage } from "./summary.js";

const stageOrder = { launch: 0, protocol: 1, discovery: 2 };
type CheckStage = keyof typeof stageOrder;
type Translate = (english: string, chinese: string) => string;

function observeStages(run: RunResult) {
  const citedStops = new Set(run.findings.flatMap(finding => finding.evidenceIds));
  let stoppedAt: CheckStage | undefined;
  for (const { type, stage, id } of run.events) {
    if (stage === "policy" || stage === "cleanup") continue;
    if (citedStops.has(id) || type === "cancelled") {
      stoppedAt = stage;
      break;
    }
  }
  const launch = run.events.find(event => event.type === "process_started" && event.stage === "launch");
  const protocol = run.events.find(event => event.type === "protocol_established" && event.stage === "protocol"
    && event.data.protocolVersion === run.protocolVersion);
  const discovery = protocol ? toolListSuccess(run.events)?.completed : undefined;
  return { stoppedAt, completed: { launch, protocol, discovery } };
}

type StageObservations = ReturnType<typeof observeStages>;

function compareStages(before: StageObservations, after: StageObservations, t: Translate): string {
  const previous = before.stoppedAt;
  const latest = after.stoppedAt;
  if (previous === undefined) {
    if (latest && before.completed[latest]) {
      const [english, chinese] = stageNames[latest];
      return t(`The baseline report records ${english} passing. The comparison report records a stop at that stage.`,
        `基准报告显示该阶段通过（${chinese}）。对照报告在该阶段中止。`);
    }
    return t("The baseline report lacks a recorded failure stage.", "基准报告缺少可对照的中止阶段。");
  }
  const [english, chinese] = stageNames[previous];
  if (latest === previous) {
    return t(`Both reports record a stop during ${english}.`, `两份报告在同一阶段中止（${chinese}）。`);
  }
  const baseline = t(`The baseline report records a stop during ${english}.`, `基准报告显示检查中止（${chinese}）。`);
  if (latest && stageOrder[latest] < stageOrder[previous]) {
    return baseline + t(` The comparison report records an earlier stop during ${stageNames[latest][0]}.`,
      `对照报告在更早阶段中止（${stageNames[latest][1]}）。`);
  }
  const completed = after.completed[previous];
  if (!completed) {
    return baseline + t(` The comparison report has insufficient evidence that ${english} passed.`,
      "对照报告缺少该阶段通过的证据。");
  }
  const passed = t(` The comparison report records ${english} passing (evidence ${completed.id}).`,
    `对照报告显示该阶段通过（依据 ${completed.id}）。`);
  if (latest) {
    return baseline + passed + t(` That check then stopped during ${stageNames[latest][0]}.`,
      `该次检查随后停在${stageNames[latest][1]}阶段。`);
  }
  return baseline + passed;
}

function describeTrial(run: RunResult, observed: StageObservations, language: SummaryLanguage, t: Translate,
  includeNextStep: boolean): string[] {
  const request = toolListRequest(run.events);
  const reportedDiscovery = run.events.some(event => event.type === "discovery_succeeded");
  if (run.outcome === "healthy" && observed.stoppedAt === undefined && !observed.completed.discovery
    && (request || reportedDiscovery)) {
    const lines = [t("Tool discovery evidence is incomplete", "工具发现证据不足")];
    if (observed.completed.protocol) {
      const id = observed.completed.protocol.id;
      lines.push(t(`The MCP handshake passed (evidence ${id}).`, `MCP 握手已通过（依据 ${id}）。`));
    }
    lines.push(request
      ? t(`Verification needs a successful result matching tools/list request ${request.id}.`,
        `确认工具发现需要与 tools/list 请求 ${request.id} 匹配的成功记录。`)
      : t("Verification needs a recorded tools/list request and its matching successful result.",
        "确认工具发现需要对应的 tools/list 请求和成功响应。"));
    return lines;
  }
  return describeDiagnosis(run, language, { includeNextStep });
}

export function describeComparison(before: RunResult, after: RunResult, language: SummaryLanguage): string[] {
  const t: Translate = (english, chinese) => language === "zh-CN" ? chinese : english;
  const beforeStages = observeStages(before);
  const afterStages = observeStages(after);
  return [
    t("Report comparison · Targets and run conditions need confirmation", "报告对照 · 目标和运行条件待核对"),
    compareStages(beforeStages, afterStages, t),
    "",
    t("Baseline report", "基准报告"),
    ...describeTrial(before, beforeStages, language, t, false),
    "",
    t("Comparison report", "对照报告"),
    ...describeTrial(after, afterStages, language, t, true),
  ];
}
