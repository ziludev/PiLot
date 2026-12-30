<p align="center">
  <img alt="PiLot — Durable Personal Coding Agent for macOS & Multi-Channel" src="assets/readme/hero-banner.jpg" width="100%">
</p>

<p align="center"><a href="README.md">English</a> · <strong>中文</strong></p>

<p align="center"><em>PiLot: one Pi, a lot of possibilities.</em></p>

<p align="center">
  <img alt="Node 22.6+" src="https://img.shields.io/badge/node-%E2%89%A522.6-informational">
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-lightgrey">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="Durable execution" src="https://img.shields.io/badge/every%20turn-a%20durable%20task-blueviolet">
</p>

基于 [Pi Durable](https://earendil.com/posts/pi-durable/) 构建的 **macOS + 多渠道** 个人自托管 Coding Agent，支持飞书、Telegram、Slack、Discord、钉钉、企业微信与通用 Webhook。你可以在常用聊天工具里随时发任务、在原生 macOS 客户端里看实时步骤和代码改动、或在终端里直接交互——每一轮对话都以持久化任务落盘 SQLite，进程崩溃或重启也不会丢状态。

> **定位说明：** PiLot 面向单人自托管场景（macOS + 飞书及可选的 6 个聊天渠道适配器，提示词与部分文案为中文），不是开箱即用的多租户 SaaS 产品。

<table>
  <tr>
    <td width="62%" align="center">
      <img src="assets/readme/client.png" alt="Go + mygo/ui 编写的原生 macOS 桌面客户端" /><br/>
      <sub><strong>原生 macOS 客户端</strong>（Go + <code>mygo/ui</code> Metal 渲染，无 WebView）</sub>
    </td>
    <td width="38%" align="center">
      <img src="assets/readme/card.gif" alt="飞书 Card 2.0 流式状态卡片演示" /><br/>
      <sub><strong>飞书 Card 2.0</strong>（流式进度、高危审批、交互澄清卡）</sub>
    </td>
  </tr>
</table>

```bash
git clone https://github.com/ziludev/PiLot.git && cd PiLot && ./bin/durable setup
```

---

## 架构总览

**多渠道入口、隔离 Sidecar 进程、一份 SQLite 单写者存储。**

![多渠道入口、隔离 Sidecar 进程、一份 SQLite 单写者存储](assets/readme/architecture.png)

- **Bridge（`src/`，Node + TypeScript）：** 负责 Pi Durable 调度、SQLite 单写者存储（带 PID 锁）、消息队列、审批、记忆、子 Agent 与本地 HTTP/WS 接口（`127.0.0.1:8787`）。
- **多渠道适配器（`src/channels/`，Node + TypeScript）：** 按需启用的 6 个新渠道——**Telegram**（长轮询）、**Slack**（Socket Mode）、**Discord**（Gateway v10）、**钉钉**（Stream Mode）、**企业微信**（AES-256-CBC 加密回调）与 **通用 Webhook**（HMAC-SHA256 + 异步/同步回复）。零新增 npm 依赖，单渠道启动故障隔离，实时状态见 `GET /api/channels`。
- **飞书网关（`feishu-gw/`，Go）：** 独立 `launchd` 进程承接飞书长连接（`127.0.0.1:8788`）。消息事件立即 ack 后异步投递，卡片按钮回调保持同步响应，重连和死 Token 自愈与主进程彻底解耦。
- **工具箱（`toolbox-go/`，Go）：** 通过 Unix Socket 独立执行 `bash`、`read`、`write`、`edit`，避免耗时或失控命令拖垮桥接层事件循环。
- **桌面客户端（`client-go/`，Go）：** 基于 `mygo/ui` 的原生 macOS **Architectural Cockpit** 工作台，通过 WebSocket 实时同步对话帧，内置会话视图、Mission Control（Live Task Flow 矢量流程图）、Session Inspector（改动 Diff/全文与记忆）、Memory & Ops 工作区与 ⌘K 命令面板。

### 模块分层与架构护栏

![严格单向分层 DAG：零循环依赖、零跨层倒挂](assets/readme/layers.png)

`src/` 强制保持严格单向分层 DAG（`feishu/`、`channels/` 与 `server/` → `extensions/` → `runtime/` → `core/`），且 `feishu/` 与 `channels/` 彼此解耦。`bash scripts/check.sh` 统一锁死：**0 运行时循环依赖**、**0 跨层反向依赖**、TS/Go 双端 **800 行单文件上限**、`NON_CLIENT_ROUTES` 路由白名单，以及 **`quietCatchFallback = 0`**。

---

## 一轮对话如何执行

每次模型请求、工具调用和上下文压缩都在执行前先写检查点。即使中途 `kill -9`，重启后也会自动接管未完成的任务、重试被中断的调用，并在不重复发送答案的前提下收尾飞书卡片。

![持久化回合生命周期：每步执行前先写检查点](assets/readme/turn.png)

- **结构化进度与结论：** 工具步骤在桌面端和飞书卡片里折叠展示；模型可通过 `report_done({ met, why })` 声明目标是否达成，或通过 `ask_clarify` 发出带按钮和输入框的澄清卡。
- **长任务连续性：** 支持有序任务台账（`plan` / `tick`）、翻页交接笔记（`handoff`），以及每个会话独立的 Git Worktree（`.worktrees/conv-<id>`）。
- **高可用兜底：** Outbox 失败重试队列、`feishu-gw` 死 Token 自愈、QuickJS Worker 线程沙箱（`codemode`），以及 `launchd` 心跳看门狗（`agentctl watchdog`）。

---

## 权限边界与高危审批

权限控制全部写在代码层（`beforeTool` 钩子与存储隔离策略），不依赖提示词口头约束。

![代码级三档权限与默认拒绝私聊审批路径](assets/readme/access.png)

- **三档会话权限（`closed` / `owner` / `group`）：** 统一覆盖飞书与全部 6 个新渠道（支持线程/话题继承父群权限）。未授权会话静默不回复并通知主人；已开通的共享群对同事仅开放只读能力（含只读 `bash` 与日志/库查询）和独立群记忆，禁止写文件与读取私密记忆。
- **默认拒绝的私聊审批：** 删除、强推、越界写入等高危调用会暂停并推送审批请求到主人私聊（飞书、Telegram、Slack、Discord 支持交互按钮，全渠道支持文本审批指令）、桌面端与 CLI；仅配置的主人 ID 可批准，10 分钟无人处理自动按**拒绝**结算。

---

## 核心能力速览

| 模块 | 能力 |
|---|---|
| **飞书桥接** | 话题群自动跟帖、Card 2.0 流式刷新、`ask_clarify` 澄清卡、图片与本地 Whisper 语音识别，支持 `/steer`、`/stop`、`/model`、`/memo`、`/ketchup`、`/digest` |
| **多渠道适配** | `src/channels/` 内置 **Telegram**、**Slack**、**Discord**、**钉钉**、**企业微信**、**通用 Webhook** 可选适配器，支持交互审批按钮/文本回退、图片与语音、线程、长文本分片 |
| **桌面客户端** | 原生 Go 工作台（`client-go/`），会话视图与 Mission Control（Live Task Flow 矢量图）、Session Inspector（改动 Diff/全文与记忆）、Memory & Ops 工作区、⌘K 命令面板、Markdown/HTML 导出 |
| **三层记忆** | `global` / `chat` / `work` 分层记忆，支持墓碑防复活、双字相似度去重、来源标注与审阅式夜间整理 |
| **定时与自动化** | 持久化提醒 `remind`、周期例行任务 `routine`、`POST /api/hook/<name>` Webhook 触发、每日过夜早报 |
| **子 Agent 与扩展** | `delegate` / `delegate_parallel` / `build_feature`（带独立 Reviewer 读 Diff）、常驻命名 Agent（`spawn_agent`）、Skills、MCP 与 `lark-cli` 飞书原生工具 |

---

## 快速开始

**前置环境：** macOS、Node `>= 22.6`、Go 工具链、`git`；可选 `ffmpeg` + `whisper`（语音转写）、`lark-cli`（飞书日程/任务/文档）。

### 1. 安装与初始化

```bash
git clone https://github.com/ziludev/PiLot.git && cd PiLot
./bin/durable setup
```

`setup` 会引导完成依赖安装、模型与飞书凭据配置、飞书后台权限/事件回检，并安装 `launchd` 守护服务。飞书开放平台后台逐项配置见 [docs/feishu-setup.zh-CN.md](docs/feishu-setup.zh-CN.md)。

### 2. 最小必填 `.env`

完整配置项和默认值见 [`.env.example`](.env.example)，启动飞书桥接最少需要：

| 配置项 | 说明 |
|---|---|
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | 飞书自建应用凭据 |
| `FEISHU_ALLOWED_SENDER_IDS` | 主人 `open_id`（必填，决定谁是主人及谁能点审批） |
| `FEISHU_GW_URL`, `FEISHU_GW_TOKEN` | 本地 `feishu-gw` 地址与共享鉴权 Token |
| `AGENT_PROVIDER`, `AGENT_MODEL` | 默认模型提供商与模型 ID |

**启用其他渠道（可选）：** Telegram、Slack、Discord、钉钉、企业微信与通用 Webhook 均按需启用，未配置凭据时自动保持关闭；仅企业微信与通用 Webhook 需要公网可达回调地址。配置清单见 [docs/channels-setup.md](docs/channels-setup.md) 与 [`.env.example`](.env.example)。

### 3. 启动桌面客户端（可选）

```bash
cd client-go
go run .                         # 直接连接本地 bridge 启动窗口
go tool mygo build -skip-dmg     # 打包 build/darwin-arm64/PiLot.app
```

---

## 常用命令

```bash
# CLI（可选软链：ln -sf "$PWD/bin/durable" ~/.local/bin/durable）
durable doctor              # 检查本地运行环境、数据库锁与飞书后台配置
durable chat                # 终端多轮对话（与飞书、桌面端共用同一份 SQLite）
durable ask "…"             # 单轮流式提问
durable approvals           # 查看待审批列表（支持命令行直接 approve / deny）

# 运维控制（Go 编写，位于 agentctl/）
./scripts/agentctl status           # 查看 bridge、feishu-gw、watchdog 与心跳状态
./scripts/agentctl logs [n]         # 查看最近日志
./scripts/agentctl restart-later    # 等当前回合结束后平滑重启
./scripts/agentctl backup           # SQLite 热备份

# 测试与契约校验
bash scripts/check.sh       # 全量门禁：tsc + npm test + 3 个 Go 模块 + contract eval
npm test                    # 单元测试、协议契约与架构分层测试
npm run eval                # 审批守卫与配置/文档契约评测
```

---

## 延伸文档

| 文档 | 内容 |
|---|---|
| [docs/feishu-setup.zh-CN.md](docs/feishu-setup.zh-CN.md) | 飞书开发者后台完整配置清单（[English](docs/feishu-setup.md)） |
| [docs/channels-setup.md](docs/channels-setup.md) | Telegram、Slack、Discord、钉钉、企业微信与通用 Webhook 渠道配置清单 |
| [docs/multi-channel-design.md](docs/multi-channel-design.md) | 多渠道适配器架构、surfaceId 命名空间与安全模型设计 |
| [docs/feishu-go-gateway.md](docs/feishu-go-gateway.md) | 飞书 Go 网关架构设计与接口契约 |
| [docs/toolbox.md](docs/toolbox.md) | Go 工具箱独立进程设计与一致性校验 |
| [docs/worker-isolation.md](docs/worker-isolation.md) | 单写者不变式、心跳看门狗与 QuickJS Worker 隔离 |
| [docs/operations.md](docs/operations.md) | `launchd` 守护、写锁、备份、日志轮转与排障手册 |
| [docs/loop-ledger.md](docs/loop-ledger.md) | 会话有序任务台账（`plan` / `tick`）设计 |
| [docs/wire-contract-guard.md](docs/wire-contract-guard.md) | TS ↔ Go 跨语言协议契约守卫 |
| [docs/thread-stream-ledger.md](docs/thread-stream-ledger.md) | 跨端 `pi.live` 流式投影与事件序列 Golden 契约 |
| [docs/magpie-routing.md](docs/magpie-routing.md) | 辅助模型回退与 Magpie 路由组说明 |
| [docs/harness-usage.md](docs/harness-usage.md) | Pi Durable 能力取舍清单 |
| [DESIGN.md](DESIGN.md) | 桌面端与飞书 Card 2.0 统一设计系统（Architectural Cockpit） |
| [client-go/README.md](client-go/README.md) | 桌面客户端界面、快捷键与构建说明 |
| [evals/README.md](evals/README.md) | 离线守卫与契约评测说明 |

## License

MIT. See [LICENSE](LICENSE).
