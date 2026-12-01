import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { exportPublicReport } from "../src/bundle/export.js";
import { readEvidence } from "../src/bundle/read.js";
import { writeBundle } from "../src/bundle/write.js";
import { formatCheckPreview } from "../src/cli/check-preview.js";
import { inspectCodexServer } from "../src/config/codex.js";
import { diagnose } from "../src/diagnosis/rules.js";
import { EvidenceStore } from "../src/evidence/store.js";
import { PROTOCOL_VERSION, VERSION, type RunResult } from "../src/model.js";
import { PublicEventSchema } from "../src/bundle/public.js";
import { describeDiagnosis } from "../src/reporting/summary.js";
import { cli, execFileAsync, execute, exists, publicFixture, secret, workspace } from "./helpers.js";

// A synthetic unit-test record, not a claim that a real server was executed.
function sampleRun(): RunResult {
  const store = new EvidenceStore();
  store.add("stdout_invalid", "protocol", { reason: "invalid_json", bytes: 42 });
  store.add("cleanup_completed", "cleanup");
  return {
    schemaVersion: "1", toolVersion: VERSION, sessionId: store.sessionId,
    scope: "harness_execution", configurationFidelity: "explicit_target_only", protocolVersion: PROTOCOL_VERSION,
    outcome: "failed", events: store.events, findings: diagnose(store.events),
    limits: { maxWallTimeMs: 5000, maxOutputBytes: 1048576, maxLineBytes: 262144, maxEvents: 2048 },
  };
}

test("public files use an exact whitelist, valid event contracts and change-detection hashes", async t => {
  const dir = await workspace(t);
  const output = await writeBundle(join(dir, "report"), sampleRun());
  assert.deepEqual((await readdir(output)).sort(), ["README.md", "checksums.json", "environment.redacted.json", "events.redacted.jsonl", "findings.json", "manifest.json", "redaction-summary.json", "report.md"].sort());
  const checksums = JSON.parse(await readFile(join(output, "checksums.json"), "utf8")) as Record<string, string>;
  assert.equal(Object.keys(checksums).length, 7);
  for (const [name, hash] of Object.entries(checksums)) assert.equal(createHash("sha256").update(await readFile(join(output, name))).digest("hex"), hash);
  const events = (await readFile(join(output, "events.redacted.jsonl"), "utf8")).trim().split("\n").map(line => PublicEventSchema.parse(JSON.parse(line)));
  const ids = new Set(events.map(event => event.id));
  const findings = JSON.parse(await readFile(join(output, "findings.json"), "utf8")) as RunResult["findings"];
  assert(findings.every(finding => finding.evidenceIds.every(id => ids.has(id))));
  assert.match(await readFile(join(output, "report.md"), "utf8"), /^# AgentRepro diagnosis\n\n\*\*The server sent invalid MCP output on stdout\*\*/);
  assert.equal((await lstat(output)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(output, "report.md"))).mode & 0o777, 0o600);
});

test("secrets from stdout, stderr, server metadata, tool metadata and arguments never enter public reports", async t => {
  const dir = await workspace(t);
  for (const mode of ["stdout-noise", "stderr-log", "healthy"]) {
    const run = await execute(mode, { public: true, env: { AGENTREPRO_TEST_SECRET: { fromEnv: "SOURCE_SECRET" } } }, { SOURCE_SECRET: secret });
    const output = await writeBundle(join(dir, mode), run);
    for (const name of await readdir(output)) {
      const body = await readFile(join(output, name), "utf8");
      assert(!body.includes(secret), `Secret leaked in ${name}`);
      assert(!body.includes(dir), `Local path leaked in ${name}`);
      assert(!body.includes("fixture startup log"));
      assert(!body.includes("fixture diagnostic log"));
    }
  }
});

test("export regenerates finding prose and refuses unknown raw evidence fields", async t => {
  const dir = await workspace(t);
  const run = sampleRun();
  run.findings[0]!.summary = secret;
  const output = await writeBundle(join(dir, "sanitized-prose"), run);
  assert(!(await readFile(join(output, "findings.json"), "utf8")).includes(secret));

  const invalid = sampleRun();
  Object.assign(invalid.events[0]!.data, { rawBody: secret });
  await assert.rejects(writeBundle(join(dir, "rejected"), invalid), /Public evidence validation/);
  assert(!await exists(join(dir, "rejected")));
});

test("offline export rebuilds saved evidence and checks archive integrity", async t => {
  const dir = await workspace(t);
  const report = await writeBundle(join(dir, "saved"), sampleRun());
  const findingsPath = join(report, "findings.json");
  const hashesPath = join(report, "checksums.json");
  const hashes = JSON.parse(await readFile(hashesPath, "utf8")) as Record<string, string>;
  const oldProse = JSON.stringify([{ summary: secret }]);
  await writeFile(findingsPath, oldProse);
  hashes["findings.json"] = createHash("sha256").update(oldProse).digest("hex");
  await writeFile(hashesPath, JSON.stringify(hashes));
  await writeFile(join(report, ".env"), secret);

  const result = await exportPublicReport(report, join(dir, "public"));
  assert.equal(result.includesCase, false);
  assert(!await exists(join(result.path, ".env")));
  assert(!(await readFile(join(result.path, "findings.json"), "utf8")).includes(secret));
  await writeFile(findingsPath, oldProse + "\n");
  await assert.rejects(exportPublicReport(report, join(dir, "invalid")), /checksum mismatch/);
  assert(!await exists(join(dir, "invalid")));
});

test("check --before validates the saved report before startup", async t => {
  const dir = await workspace(t);
  const baseline = await writeBundle(join(dir, "before"), sampleRun());
  const config = join(dir, "case.json");
  await writeFile(config, JSON.stringify({ schemaVersion: "1", transport: "stdio", protocolVersion: PROTOCOL_VERSION,
    target: { command: process.execPath, args: [publicFixture, "healthy"] } }));
  const run = (...flags: string[]) => execFileAsync(process.execPath, [
    "--permission", "--allow-fs-read=*", cli, "check", "--case", config, "--before", baseline, "--lang", "zh-CN", ...flags,
  ], { cwd: dir, timeout: 5000 });

  const { stdout } = await run("--plan", "--yes");
  assert(stdout.includes("改动前报告 " + JSON.stringify(baseline)));
  assert.match(stdout, /Plan only\. No target was started/);
  await assert.rejects(run(), { code: 3, stdout: /Not authorized/ });

  const manifest = join(baseline, "manifest.json");
  await writeFile(manifest, (await readFile(manifest, "utf8")) + "\n");
  await assert.rejects(run("--yes"), { code: 64, stdout: "", stderr: /改动前报告 · Source report checksum mismatch/ });
  assert(!await exists(join(dir, "runs")));
});

test("a pasted recheck preview keeps the selected service and work directory without expanding shell syntax", async t => {
  const dir = await workspace(t);
  const cwd = join(dir, "Codex test's directory");
  await mkdir(cwd);
  const baseline = await writeBundle(join(dir, "before's report"), sampleRun());
  const config = join(cwd, "config $(touch expanded).toml");
  const server = "-local's $(touch expanded)";
  await writeFile(config, [
    "[mcp_servers." + JSON.stringify(server) + "]",
    "command = " + JSON.stringify(process.execPath),
    'cwd = "."',
  ].join("\n"));
  const options = ["--client", "codex", "--config=" + config, "--server=" + server, "--before=" + baseline, "--lang=zh-CN"];
  const preview = formatCheckPreview(cwd, options);
  assert(preview);
  const { stdout } = await execFileAsync("/bin/bash", ["-c", preview], {
    cwd: dir, env: { PATH: process.env.PATH, NODE_OPTIONS: "--permission --allow-fs-read=*" }, timeout: 5000,
  });
  assert(stdout.includes(JSON.stringify(server) + " (stdio) · 静态检查通过"));
  assert(stdout.includes("Working directory: " + JSON.stringify(await realpath(cwd))));
  assert(stdout.includes("改动前报告 " + JSON.stringify(baseline)));
  assert.match(stdout, /Plan only\. No target was started/);
  assert(!await exists(join(dir, "expanded")));
  assert(!await exists(join(cwd, "expanded")));
  assert(!await exists(join(cwd, "runs")));
  assert.equal(formatCheckPreview(cwd, [...options, "--server=extra\nline"]), undefined);
});

test("saved Filesystem directory checks guide early-exit diagnoses without exposing config values", async t => {
  const dir = await workspace(t);
  await mkdir(join(dir, "present"));
  const assessment = await inspectCodexServer({
    command: process.execPath,
    args: ["node_modules/@modelcontextprotocol/server-filesystem/dist/index.js", "present", join(dir, secret)],
  }, "zh-CN", {}, dir);
  assert.equal(assessment.status, "ready");
  const directories = assessment.filesystemDirectories;
  assert.deepEqual(directories, { total: 2, issues: [{ index: 2, reason: "missing" }] });

  const evidence = new EvidenceStore();
  evidence.add("process_started", "launch", { processStarts: 1, toolCalls: 0 });
  evidence.add("process_exited", "protocol", { exitCode: 1 });
  evidence.add("cleanup_completed", "cleanup");
  const run: RunResult = { ...sampleRun(), sessionId: evidence.sessionId, events: evidence.events,
    findings: diagnose(evidence.events), filesystemDirectories: directories };
  const report = await writeBundle(join(dir, "saved"), run);
  const exported = await exportPublicReport(report, join(dir, "public"));
  for (const path of [report, exported.path]) {
    const saved = (await readEvidence(path)).run;
    assert.deepEqual(saved.filesystemDirectories, directories);
    const summary = describeDiagnosis(saved, "zh-CN").join("\n");
    assert.match(summary, /握手完成前退出，退出码 1/);
    assert.match(summary, /依据 E0002\n启动前的配置检查/);
    assert.match(summary, /args\[2\]（第 3 项）在本机解析后的路径不存在。先核对配置中的这一项/);
    assert.doesNotMatch(summary, /stderr/);
    assert.match(await readFile(join(path, "report.md"), "utf8"), /args\[2\].*missing path/);
    for (const file of await readdir(path)) {
      const content = await readFile(join(path, file), "utf8");
      assert(!content.includes(secret) && !content.includes(dir), file);
    }
  }

  const protocolFailure = describeDiagnosis({ ...sampleRun(), filesystemDirectories: directories }, "zh-CN").join("\n");
  assert.match(protocolFailure, /先检查服务和启动脚本里写 stdout 的位置/);
  assert.doesNotMatch(protocolFailure, /先核对配置中的这一项/);

  const invalid: RunResult = { ...run, filesystemDirectories: {
    total: 2, issues: [Object.assign({ index: 2, reason: "missing" as const }, { path: secret })],
  } };
  await assert.rejects(writeBundle(join(dir, "rejected"), invalid), /Public evidence validation/);
  assert(!await exists(join(dir, "rejected")));
});

test("missing Node entrypoint survives offline export as an argument position", async t => {
  const dir = await workspace(t);
  const assessment = await inspectCodexServer({
    command: process.execPath, args: [join(dir, secret + ".mjs")],
  }, "zh-CN", {}, dir);
  assert.equal(assessment.status, "ready");
  assert.equal(assessment.missingNodeEntrypointIndex, 0);
  const evidence = new EvidenceStore();
  evidence.add("process_started", "launch", { processStarts: 1, toolCalls: 0 });
  evidence.add("process_exited", "protocol", { exitCode: 1 });
  evidence.add("cleanup_completed", "cleanup");
  const run: RunResult = { ...sampleRun(), sessionId: evidence.sessionId, events: evidence.events,
    findings: diagnose(evidence.events), missingNodeEntrypointIndex: assessment.missingNodeEntrypointIndex };
  const report = await writeBundle(join(dir, "saved"), run);
  const published = await exportPublicReport(report, join(dir, "public"));
  const saved = (await readEvidence(published.path)).run;
  assert.equal(saved.missingNodeEntrypointIndex, 0);
  const summary = describeDiagnosis(saved, "zh-CN").join("\n");
  assert.match(summary, /依据 E0002\n启动前按服务工作目录解析时，找不到 args\[0\]（第 1 项）指向的 Node\.js 入口脚本/);
  assert.match(summary, /先核对配置中的脚本路径和工作目录/);
  assert.doesNotMatch(summary, /stderr/);
  for (const file of await readdir(published.path)) {
    assert(!(await readFile(join(published.path, file), "utf8")).includes(secret), file);
  }
  const protocolFailure = describeDiagnosis({ ...sampleRun(), missingNodeEntrypointIndex: 0 }, "zh-CN").join("\n");
  assert.match(protocolFailure, /先检查服务和启动脚本里写 stdout 的位置/);
  assert.doesNotMatch(protocolFailure, /先核对配置中的脚本路径/);
});

test("existing output, symlinks, symlink parents and inconsistent event identities are refused", async t => {
  const dir = await workspace(t);
  const existing = join(dir, "existing");
  await mkdir(existing);
  await writeFile(join(existing, "keep.txt"), "original");
  await assert.rejects(writeBundle(existing, sampleRun()), /Cannot write report/);
  assert.equal(await readFile(join(existing, "keep.txt"), "utf8"), "original");
  await symlink(existing, join(dir, "alias"), "dir");
  await assert.rejects(writeBundle(join(dir, "alias"), sampleRun()), /Cannot write report/);
  await assert.rejects(writeBundle(join(dir, "alias", "new-report"), sampleRun()), /Cannot write report/);
  const invalid = sampleRun();
  invalid.events[1]!.id = invalid.events[0]!.id;
  await assert.rejects(writeBundle(join(dir, "duplicate-events"), invalid), /references are inconsistent/);
});
