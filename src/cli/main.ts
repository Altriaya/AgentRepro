#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseCase, readCase } from "../config/case.js";
import { codexAssessmentText, codexSnapshotLabel, inspectCodexServer, readCodexSnapshot } from "../config/codex.js";
import { authorizePlan, describePlan, preparePlan, type ExecutionPlan } from "../policy/plan.js";
import { runAuthorized } from "../runner/run.js";
import { exportPublicReport } from "../bundle/export.js";
import { readEvidence } from "../bundle/read.js";
import { readFilesystemRepair } from "../bundle/repair.js";
import { writeBundle } from "../bundle/write.js";
import { InputError, PROTOCOL_VERSION, type ConfigurationObservations } from "../model.js";
import { standaloneBudget } from "../policy/budget.js";
import { labMain } from "../lab/cli.js";
import { describeComparison } from "../reporting/comparison.js";
import { describeFilesystemRepair } from "../reporting/repair.js";
import { describeDiagnosis } from "../reporting/summary.js";
import { helpLanguage, helpOptions, parseCliArgs } from "./args.js";
import { formatCheckPreview } from "./check-preview.js";
import { exampleCommand, mainHelpTopic, missingArguments, printHelp, usageError } from "./help.js";

async function exportMain(args: string[]): Promise<number> {
  const { values, positionals } = parseCliArgs(args, {
    ...helpOptions, public: { type: "boolean" }, out: { type: "string" }, case: { type: "string" },
  }, () => "export");
  const language = helpLanguage(values.lang, "export");
  if (values.help) return printHelp("export", language);
  const directory = positionals[0];
  if (!directory || !values.public || !values.out) {
    const missing: string[] = [];
    if (!directory) missing.push("REPORT_DIRECTORY");
    if (!values.public) missing.push("--public");
    if (!values.out) missing.push("--out NEW_DIRECTORY");
    throw missingArguments("export", language, missing);
  }
  if (positionals.length !== 1) {
    throw usageError("export", language, "Provide exactly one report directory.", "请提供一个报告目录。");
  }
  if (values.case === "") throw missingArguments("export", language, ["--case FILE"]);
  const result = await exportPublicReport(directory, values.out, values.case);
  process.stdout.write("Public " + (result.includesCase ? "fixed-image case bundle" : "evidence report")
    + " written to " + JSON.stringify(result.path) + ".\nTarget starts: 0. Tool calls: 0.\nReview every file before sharing.\n");
  return 0;
}

async function readComparisonReport(path: string, label: string) {
  try { return (await readEvidence(resolve(path))).run; }
  catch (error) {
    if (error instanceof InputError) throw new InputError(label + " · " + error.message);
    throw error;
  }
}

function codexCheckOptions(config: string, server: string): string[] {
  return ["--client", "codex", "--config=" + config, "--server=" + server];
}

async function main(): Promise<number> {
  if (process.argv[2] === "lab") return labMain(process.argv.slice(3));
  if (process.argv[2] === "export") return exportMain(process.argv.slice(3));
  const { values, positionals } = parseCliArgs(process.argv.slice(2), {
    ...helpOptions, case: { type: "string" }, out: { type: "string" }, yes: { type: "boolean" }, plan: { type: "boolean" },
    before: { type: "string" }, client: { type: "string" }, config: { type: "string" }, server: { type: "string" },
  }, mainHelpTopic);
  const topic = mainHelpTopic(positionals);
  const language = helpLanguage(values.lang, topic);
  if (values.help || !positionals.length) return printHelp(topic, language);
  const command = positionals[0];
  const parameterError = (en: string, zh: string) => usageError(topic, language, en, zh);
  const codexOptions = values.client !== undefined || values.config !== undefined || values.server !== undefined;
  if (command === "explain") {
    if (!positionals[1]) {
      throw parameterError("Missing REPORT_DIRECTORY. Use the path printed on the Report line.", "缺少报告目录。请填写检查输出中 Report 一行的路径。");
    }
    if (positionals.length !== 2 || values.case !== undefined || values.out !== undefined || values.plan || values.yes || codexOptions) {
      throw parameterError("Provide one report directory and optionally --before REPORT_DIRECTORY.", "请提供一个报告目录，可用 --before REPORT_DIRECTORY 指定改动前的报告。");
    }
    if (values.before === "") throw missingArguments(topic, language, ["--before REPORT_DIRECTORY"]);
    const directory = resolve(positionals[1]);
    if (values.before !== undefined) {
      const [before, after] = await Promise.all([
        readComparisonReport(values.before, language === "zh-CN" ? "改动前报告" : "Before report"),
        readComparisonReport(directory, language === "zh-CN" ? "改动后报告" : "After report"),
      ]);
      if (before.sessionId === after.sessionId) {
        throw new InputError(language === "zh-CN" ? "请选择两次不同运行的报告。" : "Choose reports from two distinct runs.");
      }
      process.stdout.write(describeComparison(before, after, language).join("\n") + "\n");
      return 0;
    }
    const repair = await readFilesystemRepair(directory);
    if (repair) {
      process.stdout.write(describeFilesystemRepair(repair, language).join("\n") + "\n\n"
        + (language === "zh-CN" ? "依据已保存的对照归档。\n" : "Based on the saved comparison archive.\n"));
      return 0;
    }
    const { run } = await readEvidence(directory);
    process.stdout.write(describeDiagnosis(run, language).join("\n") + "\n\n"
      + (language === "zh-CN" ? "依据已保存的 AgentRepro 报告。\n" : "Based on the saved AgentRepro report.\n"));
    return 0;
  }
  if (command !== "demo" && command !== "check" && command !== "scan") throw parameterError("Unknown command.", "无法识别该命令。");
  if (positionals.length !== 1) throw parameterError("Use named options for this command.", "此命令使用带选项名的参数。");
  if (values.before !== undefined && command !== "check") throw parameterError("Use --before with check or explain.", "--before 用于 check 或 explain。");
  if (values.before === "") throw missingArguments(topic, language, ["--before REPORT_DIRECTORY"]);
  if (values.out === "") throw missingArguments(topic, language, ["--out NEW_DIRECTORY"]);

  let plan: ExecutionPlan;
  let recheckTarget: { cwd: string; argv: string[] } | undefined;
  let configurationObservations: ConfigurationObservations = {};
  if (command === "scan" || (command === "check" && codexOptions)) {
    if (!values.client) throw missingArguments(topic, language, ["--client codex"]);
    if (values.client !== "codex") throw parameterError("--client expects codex.", "--client 当前接受 codex。");
    if (values.case !== undefined) throw parameterError("Use --case FILE with an explicit check target. Use --client codex for a configured service.",
      "显式指定检查目标时用 --case FILE。检查已配置服务时用 --client codex。");
    if (command === "check" && !values.server) {
      const scan = exampleCommand("scan --client codex", language);
      throw parameterError(`Missing --server NAME. Run ${scan} to find the service name.`,
        `缺少 --server NAME。先运行 ${scan} 查看服务名。`);
    }
    if (values.server === "") throw missingArguments(topic, language, ["--server NAME"]);
    if (values.config === "") throw missingArguments(topic, language, ["--config FILE"]);
    if (command === "scan" && (values.out !== undefined || values.plan || values.yes)) {
      throw parameterError("Use --plan, --out, and --yes with check or demo.", "--plan、--out 和 --yes 用于 check 或 demo。");
    }
    const snapshot = await readCodexSnapshot(values.config);
    const cwd = process.cwd();
    process.stdout.write(codexSnapshotLabel(snapshot, language) + "\n");
    const selected = values.server;
    if (selected !== undefined && !snapshot.servers.has(selected)) {
      throw new InputError(language === "zh-CN"
        ? "此配置文件里没有服务 " + JSON.stringify(selected) + "。用同一配置文件运行 scan 查看服务名。"
        : "Server " + JSON.stringify(selected) + " was not found in this file. Scan the same file to list names.");
    }
    if (command === "scan") {
      const previewLabel = language === "zh-CN" ? "复制下方命令预览启动检查（bash / zsh）。"
        : "Paste the command below to preview the startup check (bash / zsh).";
      if (!snapshot.servers.size) process.stdout.write(language === "zh-CN" ? "此文件未配置 MCP 服务。\n" : "This file has no configured MCP servers.\n");
      for (const [name, config] of snapshot.servers) {
        if (selected !== undefined && name !== selected) continue;
        const assessment = await inspectCodexServer(config, language);
        process.stdout.write(codexAssessmentText(name, assessment, language) + "\n");
        if (assessment.status !== "ready" || !name) continue;
        const preview = formatCheckPreview(cwd, [...codexCheckOptions(snapshot.path, name), "--lang=" + language]);
        if (preview !== undefined) process.stdout.write("  " + previewLabel + "\n  " + preview + "\n");
      }
      return 0;
    }
    const assessment = await inspectCodexServer(snapshot.servers.get(selected!), language);
    process.stdout.write(codexAssessmentText(selected!, assessment, language) + "\n\n");
    if (assessment.status !== "ready") return 64;
    plan = assessment.plan;
    recheckTarget = { cwd, argv: codexCheckOptions(snapshot.path, selected!) };
    configurationObservations = {
      missingNodeEntrypointIndex: assessment.missingNodeEntrypointIndex,
      filesystemDirectories: assessment.filesystemDirectories,
    };
  } else if (command === "demo") {
    if (!values.case) throw missingArguments(topic, language, ["--case NAME"]);
    if (codexOptions) throw parameterError("Pick an included fixture with --case NAME.", "用 --case NAME 选择内置示例。");
    if (!["healthy", "stdout-noise", "stderr-log"].includes(values.case)) {
      throw parameterError("Choose healthy, stdout-noise, or stderr-log for --case.", "--case 可选 healthy、stdout-noise 或 stderr-log。");
    }
    const fixture = fileURLToPath(new URL("../../../fixtures/mcp-server.mjs", import.meta.url));
    const input = parseCase({ schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
      target: { command: process.execPath, args: [fixture, values.case] } });
    plan = await preparePlan(input, dirname(fixture));
  } else {
    if (!values.case) throw parameterError("Select a target with --case FILE or --client codex --server NAME.",
      "请选择检查目标。可用 --case FILE，或同时填写 --client codex 和 --server NAME。");
    const path = resolve(values.case);
    plan = await preparePlan(await readCase(path), dirname(path));
    recheckTarget = { cwd: process.cwd(), argv: ["--case=" + path] };
  }
  const beforeLabel = language === "zh-CN" ? "改动前报告" : "Before report";
  const beforeDirectory = values.before === undefined ? undefined : resolve(values.before);
  const before = beforeDirectory === undefined ? undefined : await readComparisonReport(beforeDirectory, beforeLabel);
  if (beforeDirectory !== undefined) process.stdout.write(beforeLabel + " " + JSON.stringify(beforeDirectory) + "\n");
  process.stdout.write(describePlan(plan, { redactArguments: codexOptions }) + "\n\n");
  if (values.plan) { process.stdout.write("Plan only. No target was started.\n"); return 0; }

  let approved = values.yes === true;
  if (!approved && process.stdin.isTTY && process.stdout.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { approved = /^(y|yes)$/i.test((await prompt.question("Authorize this startup and discovery plan? [y/N] ")).trim()); }
    finally { prompt.close(); }
  }
  if (!approved) { process.stdout.write("Not authorized. No target was started. Use --yes only after reviewing this plan.\n"); return 3; }

  const controller = new AbortController();
  let signalExitCode = 130;
  const interrupt = (): void => { signalExitCode = 130; controller.abort(); };
  const terminate = (): void => { signalExitCode = 143; controller.abort(); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const budget = standaloneBudget(plan.budget);
  try {
    const grant = authorizePlan(plan, values.yes ? "explicit_cli_yes" : "interactive_confirmation");
    const run = { ...await runAuthorized(grant, { signal: controller.signal, budget }), ...configurationObservations };
    if (before === undefined) process.stdout.write(describeDiagnosis(run, language).join("\n") + "\n\n");
    let destination: string;
    if (typeof values.out === "string") destination = resolve(values.out);
    else {
      const parent = resolve("runs");
      try { await mkdir(parent, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new InputError("Cannot create the reports directory."); }
      destination = resolve(parent, `run-${randomUUID()}`);
    }
    const bundle = await writeBundle(destination, run, budget);
    if (before !== undefined) process.stdout.write(describeComparison(before, run, language).join("\n") + "\n\n");
    process.stdout.write(`Outcome: ${run.outcome}\nScope: ${run.scope}\n`);
    process.stdout.write(`Report: ${JSON.stringify(bundle)}\nReview every report file before sharing.\n`);
    if (run.outcome === "failed" && recheckTarget) {
      const preview = formatCheckPreview(recheckTarget.cwd, [
        ...recheckTarget.argv, "--before=" + bundle, "--lang=" + language,
      ]);
      if (preview !== undefined) {
        const hint = language === "zh-CN"
          ? "修正后可复制下面的命令预览复查（bash / zsh）。实际复查时去掉 --plan，并按提示授权。"
          : "After making a change, paste this command to preview a recheck (bash / zsh). Remove --plan and authorize to run it.";
        process.stdout.write("\n" + hint + "\n" + preview + "\n");
      }
    }
    return run.outcome === "cancelled" ? signalExitCode : run.outcome === "healthy" ? 0 : run.outcome === "failed" ? 1 : 2;
  } finally {
    budget.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
  }
}

try { process.exitCode = await main(); }
catch (error) {
  // Never print arbitrary errors: SDK, filesystem, or input errors may contain secrets.
  process.stderr.write(error instanceof InputError ? `AgentRepro: ${error.message}\n` : "AgentRepro: operation failed; raw error details were omitted.\n");
  process.exitCode = 64;
}
