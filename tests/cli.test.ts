import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { assertPidGone, cliProcess, execFileAsync, exists, root, testCase, waitForFile, workspace } from "./helpers.js";

test("arpro exposes the CLI and shows its own command in help and errors", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const entry = join(root, "arpro");
  const local = await execFileAsync("./arpro", ["scan", "--help", "--lang", "zh-CN"], { cwd: root });
  assert.equal(local.stderr, "");
  assert.match(local.stdout, /用法\n  \.\/arpro scan --client codex/);
  await assert.rejects(execFileAsync(entry, ["check", "--client", "codex", "--lang", "zh-CN"], { cwd: dir }), {
    code: 64,
    stderr: /缺少 --server NAME。先运行 arpro scan --client codex --lang zh-CN[\s\S]*运行 arpro check --help --lang zh-CN/,
  });
  assert(!await exists(join(dir, "runs")));
});

test("CLI help lists commands and shows command-specific options without starting targets", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const marker = join(dir, "must-not-start.pid");
  const caseFile = join(dir, "case.json");
  await writeFile(caseFile, JSON.stringify(testCase("hang", { env: { AGENTREPRO_PID_FILE: { fromEnv: "PID_FILE" } } })));

  const examples: [string[], RegExp][] = [
    [[], /^AgentRepro .+\n[\s\S]*\nCommands\n/],
    [["--help", "--lang", "zh-CN"], /\n命令\n[\s\S]*agentrepro check --help/],
    [["demo", "-h"], /agentrepro demo --case stdout-noise --plan/],
    [["scan", "--help", "--lang", "zh-CN", "--config", "./absent.toml"], /用法\n  agentrepro scan --client codex/],
    [["check", "--case", caseFile, "--before", "./absent-report", "--yes", "--help"], /agentrepro check --client codex --server my-server --plan/],
    [["explain", "--help"], /agentrepro explain REPORT_DIRECTORY/],
    [["export", "--help", "--lang", "zh-CN"], /从已有证据离线生成可分享的脱敏报告包/],
    [["lab", "compare", "-h", "--lang", "zh-CN", "--yes"], /用法\n  agentrepro lab compare \(--plan FILE \| --case FILE \| --suite FILE\)/],
  ];
  for (const [args, expected] of examples) {
    const result = await cliProcess(args, dir, { PID_FILE: marker }).done;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, expected);
    if (args[0] === "scan") assert.doesNotMatch(result.stdout, /agentrepro demo |Codex 配置快照 "/);
  }
  assert(!await exists(marker));
  assert(!await exists(join(dir, "runs")));
});

test("CLI input errors name missing arguments and give the corresponding help command", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const examples: [string[], RegExp, RegExp][] = [
    [["demo", "--lang", "zh-CN"], /缺少 --case NAME/, /agentrepro demo --help --lang zh-CN/],
    [["demo", "--case", "--plan"], /Provide a value for --case/, /agentrepro demo --help/],
    [["scan"], /Missing --client codex/, /agentrepro scan --help/],
    [["check", "--client", "codex", "--lang", "zh-CN", "--yes", "--config", "./absent.toml"],
      /缺少 --server NAME。先运行 agentrepro scan --client codex/, /agentrepro check --help --lang zh-CN/],
    [["check"], /Select a target with --case FILE or --client codex --server NAME/, /agentrepro check --help/],
    [["explain", "--lang", "zh-CN"], /缺少报告目录/, /agentrepro explain --help --lang zh-CN/],
    [["export", "./absent-report"], /Missing --public, --out NEW_DIRECTORY/, /agentrepro export --help/],
    [["lab", "run", "--plan", "./absent-plan"], /Missing --approve-plan SHA256, --yes, --docker PATH, --socket PATH, --out NEW_DIRECTORY/,
      /agentrepro lab run --help/],
    [["scan", "--unknown-secret-canary=private-value-canary"], /Unrecognized command-line option/, /agentrepro scan --help/],
  ];
  for (const [args, expected, hint] of examples) {
    const result = await cliProcess(args, dir).done;
    assert.equal(result.code, 64, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
    assert.match(result.stderr, hint);
    assert.doesNotMatch(result.stderr, /-canary/);
  }
  assert(!await exists(join(dir, "runs")));
});

test("non-interactive startup without --yes and --plan with --yes never launch the target", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const marker = join(dir, "must-not-start.pid");
  const path = join(dir, "case.json");
  await writeFile(path, JSON.stringify(testCase("hang", { env: { AGENTREPRO_PID_FILE: { fromEnv: "PID_FILE" } } })));
  const unapproved = await cliProcess(["check", "--case", path], dir, { PID_FILE: marker }).done;
  assert.equal(unapproved.code, 3);
  assert.match(unapproved.stdout, /No target was started/);
  assert(!await exists(marker));
  const planOnly = await cliProcess(["check", "--case", path, "--plan", "--yes"], dir, { PID_FILE: marker }).done;
  assert.equal(planOnly.code, 0);
  assert.match(planOnly.stdout, /Plan only/);
  assert(!await exists(marker));
  assert(!await exists(join(dir, "runs")));
});

test("Codex scan and named plan identify configuration problems without launching targets or printing values", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const config = join(dir, "scan's configuration.toml");
  const target = join(dir, "would-start.mjs");
  const marker = join(dir, "target-started");
  await writeFile(target, "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'started');\n");
  const content = [
    "[mcp_servers.local]",
    "command = " + JSON.stringify(process.execPath),
    "args = " + JSON.stringify([target, "argument-canary"]),
    'env_vars = ["AR_SCAN_TOKEN", { name = "AR_ABSENT", source = "local" }]',
    'cwd = "."',
    "[mcp_servers.bad]",
    "command = " + JSON.stringify(join(dir, "missing-executable")),
    "[mcp_servers.disabled]",
    "enabled = false",
    "command = " + JSON.stringify(process.execPath),
    "[mcp_servers.http]",
    'url = "https://example.invalid/mcp?token=url-canary"',
    "[mcp_servers.inline]",
    "command = " + JSON.stringify(process.execPath),
    "args = " + JSON.stringify([target, "inline-argument-canary"]),
    'env = { TOKEN = "inline-canary" }',
    'env_vars = ["TOKEN"]',
    "[mcp_servers.remote-vars]",
    "command = " + JSON.stringify(process.execPath),
    'env_vars = [{ name = "REMOTE_TOKEN", source = "remote" }]',
    "",
  ].join("\n");
  await writeFile(config, content);
  const flags = ["--client", "codex", "--config", basename(config), "--lang", "zh-CN"];
  const environment = { AR_SCAN_TOKEN: "environment-canary" };
  const scan = await cliProcess(["scan", ...flags], dir, environment).done;
  assert.equal(scan.code, 0, scan.stderr);
  assert.match(scan.stdout, /"local" \(stdio\) · 静态检查通过/);
  assert.match(scan.stdout, /缺少这些转发变量：AR_ABSENT/);
  assert.match(scan.stdout, /"bad" \(stdio\) · 需要检查配置/);
  assert.match(scan.stdout, /"disabled" \(stdio\) · 已禁用/);
  assert.match(scan.stdout, /"http" \(http\) · 当前范围未覆盖/);
  assert.match(scan.stdout, /"inline" \(stdio\) · 静态检查通过\n  1 项环境变量来自此配置文件。/);
  assert.match(scan.stdout, /"remote-vars" \(stdio\) · 当前范围未覆盖\n  此条目引用远程执行器上的环境变量/);
  assert.doesNotMatch(scan.stdout + scan.stderr, /-canary/);

  const previews = scan.stdout.split("\n").map(line => line.trim()).filter(line => line.startsWith("(cd "));
  assert.deepEqual(previews.map(command => command.match(/ --server=(\S+) /)?.[1]), ["local", "inline"]);
  assert(previews.every(command => command.endsWith(" --plan)") && !command.includes("--yes")));
  const plan = await cliProcess(["check", ...flags, "--server", "local", "--plan", "--yes"], dir, environment).done;
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /Plan only/);
  assert.match(plan.stdout, /AR_SCAN_TOKEN/);
  assert.doesNotMatch(plan.stdout + plan.stderr, /-canary/);

  const [preview] = previews;
  assert(preview);
  const { stdout: pasted, stderr } = await execFileAsync("/bin/bash", ["-c", preview], {
    cwd: dirname(dir), env: { PATH: process.env.PATH, ...environment, NODE_OPTIONS: "--permission --allow-fs-read=*" },
    timeout: 5000,
  });
  assert.equal(stderr, "");
  assert.equal(pasted, plan.stdout);

  const inlinePlan = await cliProcess(["check", ...flags, "--server", "inline", "--plan", "--yes"], dir, environment).done;
  assert.equal(inlinePlan.code, 0, inlinePlan.stderr);
  assert.match(inlinePlan.stdout, /"TOKEN":"selected Codex config\.toml"/);
  assert.doesNotMatch(inlinePlan.stdout, /缺少这些转发变量|-canary/);

  const refused = await cliProcess(["check", ...flags, "--server", "local"], dir, environment).done;
  assert.equal(refused.code, 3, refused.stderr);
  assert(!await exists(marker));
  assert(!await exists(join(dir, "runs")));
  assert.equal(await readFile(config, "utf8"), content);
});

test("Filesystem scan and plan locate directory arguments without printing their values or launching the server", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const cwd = join(dir, "working directory");
  const config = join(dir, "config.toml");
  const marker = join(dir, "target-started");
  const entry = "node_modules/@modelcontextprotocol/server-filesystem/dist/index.js";
  const npx = join(dir, "npx");
  const installed = join(dir, "mcp-server-filesystem");
  await mkdir(dirname(join(cwd, entry)), { recursive: true });
  await mkdir(join(cwd, "present directory"));
  await writeFile(join(cwd, "not-directory-canary"), "regular file");
  await writeFile(join(cwd, "some-other-script.js"), "");
  await writeFile(join(cwd, entry), "#!/usr/bin/env node\nrequire('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'started');\n",
    { mode: 0o700 });
  await symlink(join(cwd, entry), installed);
  await writeFile(npx, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const service = (name: string, command: string, args: string[]): string => [
    `[mcp_servers.${name}]`, `command = ${JSON.stringify(command)}`,
    `cwd = ${JSON.stringify(cwd)}`, `args = ${JSON.stringify(args)}`, "",
  ].join("\n");
  const content = [
    service("via-node", process.execPath, [entry, "present directory", "missing-canary", "not-directory-canary"]),
    service("via-npx", npx, ["-y", "@modelcontextprotocol/server-filesystem@2026.1.14", "missing-canary"]),
    service("via-bin", installed, ["present directory"]),
    service("filesystem", process.execPath, ["some-other-script.js", "missing-canary"]),
  ].join("\n");
  await writeFile(config, content);

  const flags = ["--client", "codex", "--config", config, "--lang", "zh-CN"];
  const scan = await cliProcess(["scan", ...flags], dir).done;
  assert.equal(scan.code, 0, scan.stderr);
  assert.match(scan.stdout, /"via-node" \(stdio\) · 需要核对 Filesystem 允许目录/);
  assert.match(scan.stdout, /args\[2\]（第 3 项）在本机解析后的路径不存在/);
  assert.match(scan.stdout, /args\[3\]（第 4 项）解析到的路径含有非目录项/);
  assert.match(scan.stdout, /"via-npx" \(stdio\) · 需要核对 Filesystem 允许目录/);
  assert.match(scan.stdout, /"via-bin" \(stdio\) · 静态检查通过\n  Filesystem 的 1 项允许目录参数在本机解析后均为目录/);
  assert.match(scan.stdout, /"filesystem" \(stdio\) · 静态检查通过/);
  assert.doesNotMatch(scan.stdout + scan.stderr, /-canary/);

  const plan = await cliProcess(["check", ...flags, "--server", "via-node", "--plan", "--yes"], dir).done;
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /args\[2\]（第 3 项）在本机解析后的路径不存在/);
  assert.match(plan.stdout, /Plan only/);
  assert.doesNotMatch(plan.stdout + plan.stderr, /-canary/);
  assert(!await exists(marker));
  assert(!await exists(join(dir, "runs")));
  assert.equal(await readFile(config, "utf8"), content);
});

test("Node entrypoint scan uses the service cwd and preserves valid fallback and option forms", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const cwd = join(dir, "service working directory");
  const config = join(dir, "config.toml");
  await mkdir(cwd);
  await writeFile(join(cwd, "present.mjs"), "throw new Error('fixture must remain idle');\n");
  await writeFile(join(cwd, "fallback.js.js"), "throw new Error('fixture must remain idle');\n");
  const entries: [string, string[]][] = [
    ["missing", ["missing script-canary.mjs"]],
    ["separator", ["--", join(cwd, "missing-absolute-canary.cjs")]],
    ["present", ["present.mjs"]],
    ["fallback", ["fallback.js"]],
    ["eval", ["-e", "literal-code-canary.js"]],
  ];
  const content = entries.map(([name, args]) => [
    `[mcp_servers.${name}]`, `command = ${JSON.stringify(process.execPath)}`,
    `cwd = ${JSON.stringify(cwd)}`, `args = ${JSON.stringify(args)}`, "",
  ].join("\n")).join("\n");
  await writeFile(config, content);

  const flags = ["--client", "codex", "--config", config, "--lang", "zh-CN"];
  const scan = await cliProcess(["scan", ...flags], dir).done;
  assert.equal(scan.code, 0, scan.stderr);
  assert.match(scan.stdout, /"missing" \(stdio\) · 需要核对 Node\.js 入口脚本\n  args\[0\]（第 1 项）/);
  assert.match(scan.stdout, /"separator" \(stdio\) · 需要核对 Node\.js 入口脚本\n  args\[1\]（第 2 项）/);
  assert.match(scan.stdout, /"present" \(stdio\) · 静态检查通过/);
  assert.match(scan.stdout, /"fallback" \(stdio\) · 静态检查通过/);
  assert.match(scan.stdout, /"eval" \(stdio\) · 静态检查通过/);
  assert.doesNotMatch(scan.stdout + scan.stderr, /-canary/);

  const plan = await cliProcess(["check", ...flags, "--server", "missing", "--plan", "--yes"], dir).done;
  assert.equal(plan.code, 0, plan.stderr);
  assert.match(plan.stdout, /args\[0\]（第 1 项）指向的 Node\.js 入口脚本未找到/);
  assert.match(plan.stdout, /Plan only\. No target was started/);
  assert.doesNotMatch(plan.stdout + plan.stderr, /-canary/);
  assert.equal(await readFile(config, "utf8"), content);
  assert(!await exists(join(dir, "runs")));
});

test("authorized demos write reports with documented success and fault exit codes", { timeout: 15000 }, async t => {
  const dir = await workspace(t);
  for (const [mode, code, outcome] of [["healthy", 0, "healthy"], ["stderr-log", 0, "healthy"], ["stdout-noise", 1, "failed"]] as const) {
    const output = join(dir, mode);
    const result = await cliProcess(["demo", "--case", mode, "--yes", "--out", output], dir).done;
    assert.equal(result.code, code, result.stderr);
    const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
    assert.equal(manifest.outcome, outcome);
    assert.equal(manifest.scope, "harness_execution");
    assert.equal(manifest.completeRecipe, false);
  }
});

test("SIGINT produces a cancelled report and cleans the authorized process", { timeout: 10000 }, async t => {
  const dir = await workspace(t);
  const marker = join(dir, "interrupt.pid");
  const path = join(dir, "case.json");
  await writeFile(path, JSON.stringify(testCase("hang", { env: { AGENTREPRO_PID_FILE: { fromEnv: "PID_FILE" } } })));
  const output = join(dir, "cancelled-report");
  const processRun = cliProcess(["check", "--case", path, "--yes", "--out", output], dir, { PID_FILE: marker });
  try { await waitForFile(marker); } finally { processRun.child.kill("SIGINT"); }
  const result = await processRun.done;
  assert.equal(result.code, 130);
  const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
  assert.equal(manifest.outcome, "cancelled");
  await assertPidGone(marker);
});
