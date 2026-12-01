# AgentRepro

**把 MCP 故障变成可复现的问题报告。**

[English](README.md) · **简体中文**

AgentRepro 是一个本地 CLI。它帮你定位 stdio MCP 的启动、握手和工具发现故障，并给出排查建议与可分享的证据报告。

## 快速开始

使用 macOS 或 Linux、Node.js 22.x（至少 22.20.0）和 npm。下载 `agentrepro-0.1.0-dev.0.tgz` 到一个空目录，然后在该目录运行以下命令。安装包自带运行依赖。[GitHub Release](https://github.com/Altriaya/AgentRepro/releases/tag/v0.1.0-dev.0)

```sh
npm install --offline --ignore-scripts --no-audit --no-fund \
  --prefix "$PWD/.agentrepro" --cache "$PWD/.agentrepro/npm-cache" \
  "$PWD/agentrepro-0.1.0-dev.0.tgz"
agentrepro_cli="$PWD/.agentrepro/node_modules/.bin/arpro"
arpro() { "$agentrepro_cli" "$@"; }
arpro --help --lang zh-CN
```

`arpro` 函数在当前终端会话生效。各条命令都可以用 `--help` 查看参数和示例。

### 试一次免凭据 Demo

先预览，再按提示确认是否启动。示例会把普通日志写到 stdout，AgentRepro 会提示把日志移到 stderr。

```sh
arpro demo --case stdout-noise --out demo-report --lang zh-CN --plan
arpro demo --case stdout-noise --out demo-report --lang zh-CN
```

退出码 `1` 表示 Demo 检出了预期故障。查看 `demo-report/report.md`，或运行 `arpro explain demo-report --lang zh-CN` 读出诊断。

## 排查自己的 MCP 服务

```sh
arpro scan --client codex --lang zh-CN
arpro check --help --lang zh-CN
```

在 `scan` 输出中选择服务，复制对应的预览命令。核对启动计划后，去掉 `--plan` 并按提示授权。改动配置后，可按报告提示复查。显式配置入口见 [案例示例](examples/healthy.case.json)。

收到或要分享报告时，使用检查输出中的 `Report` 路径。下面以 `demo-report` 为例。

```sh
arpro explain demo-report --lang zh-CN
arpro export demo-report --public --out public-report
```

分享前审阅导出的文件。当前检查覆盖本地 stdio 服务启动、MCP `2025-11-25` 握手和工具发现，工具调用预算为 0。

## 从源码构建

```sh
npm ci --ignore-scripts
npm run build
./arpro --help --lang zh-CN
```

项目使用 [MIT 许可证](LICENSE)。随 CLI 分发的依赖见 [第三方声明](THIRD_PARTY_NOTICES.md)。
