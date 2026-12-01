import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { helpLanguage, helpOptions, parseCliArgs } from "../cli/args.js";
import { labHelpTopic, missingArguments, printHelp, usageError } from "../cli/help.js";
import { authorizeIsolation } from "../policy/isolation.js";
import { executeIsolated } from "../runner/container.js";
import { makeLabPlan, readLabPlan, readPlanFile, sha256, sourceDigest } from "./plan.js";
import { COMPARE_PLAN_SCHEMA, INSPECTOR_COMPARE_PLAN_SCHEMA, makeComparePlan, makeInspectorComparePlan, validateComparisonPlan } from "./compare-plan.js";
import { CASE_COMPARE_SCHEMA, makeCaseComparePlan } from "./case-plan.js";
import { validateFormalDiscovery } from "./formal-plan.js";
import { runFormalDiscovery } from "./formal-run.js";
import { checkFreshLabOutput, persistLabResults } from "./results.js";
import { makeSelfCheckPlan, SELF_CHECK_SCHEMA, validateSelfCheckPlan } from "./self-check-plan.js";
import { persistSelfCheck } from "./self-check-results.js";

export async function labMain(args: string[]): Promise<number> {
  const { values, positionals } = parseCliArgs(args, {
    ...helpOptions, out: { type: "string" }, plan: { type: "string" }, case: { type: "string" }, suite: { type: "string" },
    "approve-plan": { type: "string" }, docker: { type: "string" }, socket: { type: "string" }, yes: { type: "boolean" },
    "self-check": { type: "boolean" }, compare: { type: "boolean" }, inspector: { type: "boolean" },
  }, positionals => labHelpTopic(positionals[0]));
  const topic = labHelpTopic(positionals[0]);
  const language = helpLanguage(values.lang, topic);
  if (values.help || !positionals.length) return printHelp(topic, language);
  if (positionals.length !== 1 || topic === "lab") {
    throw usageError(topic, language, "Choose lab plan, lab self-check, lab run, or lab compare.", "请选择 lab plan、lab self-check、lab run 或 lab compare。");
  }
  const parameterError = (en: string, zh: string) => usageError(topic, language, en, zh);
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  if (topic === "lab plan") {
    if (values.plan || values.case !== undefined || values.suite !== undefined || values["approve-plan"] || values.yes || values.docker || values.socket || (values["self-check"] && values.compare)
      || (values.inspector && !values.compare)) {
      throw parameterError("Choose either --self-check or --compare. Use --inspector with --compare.",
        "--self-check 和 --compare 二选一。--inspector 与 --compare 一起使用。");
    }
    if (values.out === "") throw missingArguments(topic, language, ["--out NEW_FILE"]);
    const digest = await sourceDigest(root);
    const plan = values["self-check"] ? makeSelfCheckPlan(digest) : values.inspector ? makeInspectorComparePlan(digest)
      : values.compare ? makeComparePlan(digest) : makeLabPlan(digest);
    const raw = JSON.stringify(plan, null, 2) + "\n";
    if (values.out) {
      await writeFile(resolve(values.out), raw, { flag: "wx", mode: 0o600 });
      process.stdout.write(`Draft plan written. SHA-256: ${sha256(raw)}\nExecution remains unauthorized. No Docker command or target was started.\n`);
    } else process.stdout.write(raw);
    return 0;
  }
  const selfCheck = topic === "lab self-check";
  const comparison = topic === "lab compare";
  const hasCase = values.case !== undefined;
  const hasPlan = values.plan !== undefined;
  const hasSuite = values.suite !== undefined;
  const inputCount = [hasCase, hasPlan, hasSuite].filter(Boolean).length;
  if (values["self-check"] || values.compare || values.inspector) {
    throw parameterError("Use --self-check, --compare, and --inspector with lab plan.", "--self-check、--compare 和 --inspector 用于 lab plan。");
  }
  if (inputCount > 1 || ((hasCase || hasSuite) && !comparison)) {
    throw parameterError("Use one input file. --case and --suite are options for lab compare.", "请选择一个输入文件。--case 和 --suite 用于 lab compare。");
  }
  if (!values.out || !values.docker || !values.socket || !values["approve-plan"] || !values.yes
    || !(values.plan || values.case || values.suite)) {
    const missing: string[] = [];
    if (!(values.plan || values.case || values.suite)) {
      missing.push(comparison ? "--plan FILE | --case FILE | --suite FILE" : "--plan FILE");
    }
    if (!values["approve-plan"]) missing.push("--approve-plan SHA256");
    if (!values.yes) missing.push("--yes");
    if (!values.docker) missing.push("--docker PATH");
    if (!values.socket) missing.push("--socket PATH");
    if (!values.out) missing.push("--out NEW_DIRECTORY");
    throw missingArguments(topic, language, missing);
  }
  if (hasSuite) {
    const { plan, digest } = await readPlanFile(resolve(values.suite!), validateFormalDiscovery);
    const controller = new AbortController();
    const cancel = (): void => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      return await runFormalDiscovery(plan, digest, { root, docker: values.docker, socket: values.socket, out: values.out,
        approve: values["approve-plan"], yes: values.yes === true, signal: controller.signal });
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  }
  const { plan, digest } = hasCase ? await readPlanFile(resolve(values.case!), makeCaseComparePlan)
    : selfCheck ? await readPlanFile(resolve(values.plan!), validateSelfCheckPlan)
    : comparison ? await readPlanFile(resolve(values.plan!), validateComparisonPlan) : await readLabPlan(resolve(values.plan!));
  const grant = authorizeIsolation(plan, digest, values["approve-plan"], values.yes === true);
  await checkFreshLabOutput(resolve(values.out));
  if (plan.schemaVersion === SELF_CHECK_SCHEMA) {
    process.stdout.write(`Approved isolation self-check ${plan.checkId}. SHA-256 ${digest}\nUp to 1 container, 2 target starts, 2 initialize requests, 0 tool calls and ${plan.maxBatchWallTimeMs} ms for the container phase.\n`);
  } else {
    const caps = plan.batchCaps;
    process.stdout.write(`Approved isolated batch: ${plan.batchId}; SHA-256 ${digest}\n${caps.runUnits} serial units; ${caps.processStarts} target starts; ${caps.toolCalls} tool calls; ${caps.rpcRequests} RPC maximum; ${plan.maxBatchWallTimeMs} ms batch deadline.\n`);
  }
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
    const execution = await executeIsolated(grant, { root, docker: values.docker, socket: values.socket, signal: controller.signal });
    if (plan.schemaVersion === SELF_CHECK_SCHEMA) {
      if (execution.pendingContainerName) process.stderr.write(`Container removal could not be verified for ${execution.pendingContainerName}.\n`);
      const result = await persistSelfCheck(resolve(values.out), plan, digest, execution, controller.signal);
      process.stdout.write(`Isolation self-check ${result.status}. Report directory ${JSON.stringify(result.directory)}.\n`);
      return controller.signal.aborted ? 130 : result.status === "passed" ? 0 : 2;
    }
    const mode = plan.schemaVersion === CASE_COMPARE_SCHEMA ? "compare-case"
      : plan.schemaVersion === INSPECTOR_COMPARE_PLAN_SCHEMA ? "compare-inspector" : plan.schemaVersion === COMPARE_PLAN_SCHEMA ? "compare" : "smoke";
    const caseInput = plan.schemaVersion === CASE_COMPARE_SCHEMA ? plan.caseInput : undefined;
    const result = await persistLabResults(resolve(values.out), execution, digest, plan.sourceDigest, mode, caseInput);
    process.stdout.write(`Batch ${result.complete ? "completed" : "incomplete"}; ${result.units}/${plan.schedule.length} unit reports exported to ${JSON.stringify(result.directory)}.\n`);
    if (result.reproductionStatus) process.stdout.write(`Case reproduction ${result.reproductionStatus}.\n`);
    return controller.signal.aborted ? 130 : !result.complete ? 2 : result.reproductionStatus === "not_reproduced" ? 1 : 0;
  } finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
