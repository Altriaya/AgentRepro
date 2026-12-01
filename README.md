# AgentRepro

**Turn MCP failures into reproducible bug reports.**

**English** · [简体中文](README.zh-CN.md)

AgentRepro is a local CLI for diagnosing startup, handshake, and tool discovery failures in stdio MCP servers. It shows where the check failed, suggests a next step, and saves an evidence report you can share.

## Quick start

Use macOS or Linux with Node.js 22.x (22.20.0 or later) and npm. Download `agentrepro-0.1.0-dev.0.tgz` into an empty directory and run the commands below from there. The archive includes its runtime dependencies. [GitHub Release](https://github.com/Altriaya/AgentRepro/releases/tag/v0.1.0-dev.0)

```sh
npm install --offline --ignore-scripts --no-audit --no-fund \
  --prefix "$PWD/.agentrepro" --cache "$PWD/.agentrepro/npm-cache" \
  "$PWD/agentrepro-0.1.0-dev.0.tgz"
agentrepro_cli="$PWD/.agentrepro/node_modules/.bin/arpro"
arpro() { "$agentrepro_cli" "$@"; }
arpro --help
```

The `arpro` function is available in the current shell session. Add `--help` to any command to see its options and examples.

### Try the demo without credentials

Preview the plan first, then approve the demo at the prompt. The demo server writes a regular log line to stdout. AgentRepro detects the protocol error and suggests moving the log to stderr.

```sh
arpro demo --case stdout-noise --out demo-report --plan
arpro demo --case stdout-noise --out demo-report
```

Exit code `1` means the demo detected the expected failure. Open `demo-report/report.md` or run `arpro explain demo-report` to see the diagnosis.

## Diagnose your MCP server

```sh
arpro scan --client codex
arpro check --help
```

Choose a server in the `scan` output and copy its preview command. Review the startup plan, then remove `--plan` and approve the check at the prompt. After changing the configuration, follow the report's instructions to check again. To specify a server directly, see the [example case](examples/healthy.case.json).

Use the path labeled `Report` in the check output to review or export a report. The commands below use `demo-report` as an example.

```sh
arpro explain demo-report
arpro export demo-report --public --out public-report
```

Review the exported files before sharing them. This preview checks local stdio startup, the MCP `2025-11-25` handshake, and tool discovery. Each check makes zero tool calls.

## Build from source

```sh
npm ci --ignore-scripts
npm run build
./arpro --help
```

AgentRepro is licensed under [MIT](LICENSE). Dependencies distributed with the CLI are listed in the [third-party notices](THIRD_PARTY_NOTICES.md).
