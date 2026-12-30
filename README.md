<p align="center">
  <img alt="PiLot — Durable Personal Coding Agent for macOS & Multi-Channel" src="assets/readme/hero-banner.jpg" width="100%">
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">中文</a></p>

<p align="center"><em>PiLot: one Pi, a lot of possibilities.</em></p>

<p align="center">
  <img alt="Node 22.6+" src="https://img.shields.io/badge/node-%E2%89%A522.6-informational">
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-lightgrey">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="Durable execution" src="https://img.shields.io/badge/every%20turn-a%20durable%20task-blueviolet">
</p>

A self-hosted personal coding assistant built on [Pi Durable](https://earendil.com/posts/pi-durable/) for **macOS & Multi-Channel** (Feishu, Telegram, Slack, Discord, DingTalk, WeCom, and Generic Webhook). Talk to it from your favorite chat app, inspect and steer it in a native macOS app, or drive it from the terminal — every turn is checkpointed to SQLite, so a crash or restart never loses a running conversation.

> **Personal-first scope:** PiLot is built for a single owner running on macOS with Feishu and/or any of the 6 optional chat channel adapters (most prompts and some UI copy are Chinese). It is not a multi-tenant SaaS product.

<table>
  <tr>
    <td width="62%" align="center">
      <img src="assets/readme/client.png" alt="Native macOS desktop client built with Go and mygo/ui" /><br/>
      <sub><strong>Native macOS Client</strong> (Go + <code>mygo/ui</code> on Metal, no WebView)</sub>
    </td>
    <td width="38%" align="center">
      <img src="assets/readme/card.gif" alt="Feishu Card 2.0 streaming from Working to Done" /><br/>
      <sub><strong>Feishu Card 2.0</strong> (live streaming, approvals, clarify options)</sub>
    </td>
  </tr>
</table>

```bash
git clone https://github.com/ziludev/PiLot.git && cd PiLot && ./bin/durable setup
```

---

## Architecture

**Multi-channel surfaces, isolated sidecars, one SQLite writer.**

![Multi-channel surfaces, isolated sidecars, one SQLite writer](assets/readme/architecture.png)

- **Bridge (`src/`, Node + TypeScript):** Owns the Pi Durable harness, SQLite storage (single writer with PID lock), turn queues, approvals, memory, sub-agents, and the local HTTP/WS API (`127.0.0.1:8787`).
- **Multi-Channel Adapters (`src/channels/`, Node + TypeScript):** Opt-in adapters for **Telegram** (long polling), **Slack** (Socket Mode), **Discord** (Gateway v10), **DingTalk** (Stream Mode), **WeCom** (AES-256-CBC encrypted callback), and **Generic Webhook** (HMAC-SHA256 + async/sync replies). Zero extra npm dependencies, isolated startup failures, and live status at `GET /api/channels`.
- **Feishu Gateway (`feishu-gw/`, Go):** Holds the Feishu WebSocket long connection on its own `launchd` job (`127.0.0.1:8788`). Acks message events immediately and forwards asynchronously, while keeping card action callbacks synchronous.
- **Toolbox (`toolbox-go/`, Go):** Executes `bash`, `read`, `write`, and `edit` in a separate process over a Unix socket so tool execution stays isolated from the bridge event loop.
- **Desktop Client (`client-go/`, Go):** Native macOS Architectural Cockpit rendered with `mygo/ui` over Metal, streaming live frames over WebSocket with Chats, Mission Control (Live Task Flow Bezier graph), Session Inspector (diff/full-file + memory), Memory & Ops workspace, and a ⌘K command palette.

### Module Layering & Guardrails

![Strict downward DAG — zero cycles, zero inversions](assets/readme/layers.png)

`src/` enforces a strict downward DAG (`feishu/`, `channels/` & `server/` → `extensions/` → `runtime/` → `core/`), with `feishu/` and `channels/` decoupled from each other. Automated gates in `bash scripts/check.sh` pin **0 runtime import cycles**, **0 cross-layer inversions**, an **800-line file cap** across both TS and Go, an explicit `NON_CLIENT_ROUTES` allowlist, and **`quietCatchFallback = 0`**.

---

## How a Turn Runs

Every model request, tool call, and compaction is persisted **before** it executes. Kill the process mid-turn (`kill -9`) and the next boot recovers the in-flight submission, resumes or retries the interrupted call, and settles the Feishu card without posting duplicate answers.

![Durable turn lifecycle — checkpoint before every step](assets/readme/turn.png)

- **Structured progress & verdicts:** Tool steps fold cleanly in both the desktop transcript and Feishu Card 2.0 panels. Models can file an explicit `report_done({ met, why })` verdict or pause with an interactive `ask_clarify` option/free-text card.
- **Long-task continuity:** Ordered session checklists (`plan` / `tick`), seamless page-turn handoffs (`handoff`), and isolated per-conversation git worktrees (`.worktrees/conv-<id>`).
- **Resilience:** Outbox retries for failed Feishu deliveries, dead-token self-healing in `feishu-gw`, worker-thread isolation for QuickJS (`codemode`), and a `launchd` heartbeat watchdog (`agentctl watchdog`).

---

## Access Control & Approvals

Permissions are enforced in code (`beforeTool` hooks and storage policies), never left to prompt instructions.

![Access control and fail-closed DM approvals](assets/readme/access.png)

- **Three chat levels (`closed` / `owner` / `group`):** Enforced across Feishu and all 6 channel adapters (with thread/topic access inheritance). Unknown chats stay silent and notify the owner. Opened groups give teammates read-only tools (including read-only `bash` and diagnostics) and isolated per-group memory, while blocking writes and private data.
- **Fail-closed owner approvals:** Dangerous calls (`rm`, `force-push`, writes outside workspace, etc.) pause and route an approval prompt to the owner's DM (interactive buttons on Feishu, Telegram, Slack, and Discord; text approval commands on all channels), desktop client, and CLI. Only listed owner IDs can approve; no response within 10 minutes defaults to **deny**.

---

## Capabilities at a Glance

| Area | Highlights |
|---|---|
| **Feishu Bridge** | Topic-aware replies, streaming Card 2.0, interactive `ask_clarify` cards, image & local Whisper voice input, `/steer`, `/stop`, `/model`, `/memo`, `/ketchup`, `/digest` |
| **Multi-Channel** | Opt-in adapters in `src/channels/` for **Telegram**, **Slack**, **Discord**, **DingTalk**, **WeCom**, and **Generic Webhook** — interactive button approvals where supported, text approval fallback, media/voice input, threading, and chunking |
| **Desktop Client** | Native Go Architectural Cockpit (`client-go/`), Chats & Mission Control (Live Task Flow graph), Session Inspector (changed files diff/full-file + memory), Memory & Ops workspace, ⌘K palette, Markdown/HTML export |
| **Memory** | Three layers (`global`, `chat`, `work`) with tombstone deletion, bigram deduplication, source attribution, and review-before-apply curation |
| **Automation** | Durable `remind` tasks, recurring `routine` turns, `POST /api/hook/<name>` webhook trigger, and overnight morning digests |
| **Sub-Agents & Tools** | `delegate`, `delegate_parallel`, `build_feature` (staged pipeline with diff-reading reviewer), long-lived named agents (`spawn_agent`), Skills, MCP servers, and native Feishu tools via `lark-cli` |

---

## Quick Start

**Requirements:** macOS, Node `>= 22.6`, Go toolchain, `git`. Optional: `ffmpeg` + `whisper` (voice), `lark-cli` (Feishu calendar/tasks/docs).

### 1. Install & Configure

```bash
git clone https://github.com/ziludev/PiLot.git && cd PiLot
./bin/durable setup
```

`setup` installs dependencies, configures your model provider and Feishu app credentials, verifies Feishu console scopes/events, and installs the `launchd` services. For the Feishu developer console checklist, see [docs/feishu-setup.md](docs/feishu-setup.md).

### 2. Minimal `.env`

Full options and defaults live in [`.env.example`](.env.example). The minimum required keys to boot with Feishu are:

| Key | Purpose |
|---|---|
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | Feishu custom app credentials |
| `FEISHU_ALLOWED_SENDER_IDS` | Owner `open_id`(s) — required; controls ownership and approval taps |
| `FEISHU_GW_URL`, `FEISHU_GW_TOKEN` | Local `feishu-gw` endpoint and shared auth token |
| `AGENT_PROVIDER`, `AGENT_MODEL` | Default model provider and model ID |

**Optional channels:** All 6 additional channels (Telegram, Slack, Discord, DingTalk, WeCom, Generic Webhook) are opt-in and stay disabled until their credentials are set in `.env`. Only WeCom and Generic Webhook require a publicly reachable callback URL. See [docs/channels-setup.md](docs/channels-setup.md) and [`.env.example`](.env.example).

### 3. Desktop Client (Optional)

```bash
cd client-go
go run .                         # launch directly against the local bridge
go tool mygo build -skip-dmg     # package build/darwin-arm64/PiLot.app
```

---

## Everyday Commands

```bash
# CLI (link once: ln -sf "$PWD/bin/durable" ~/.local/bin/durable)
durable doctor              # verify local runtime, DB lock, and Feishu console config
durable chat                # interactive terminal REPL sharing the same SQLite state
durable ask "…"             # single-turn streamed query
durable approvals           # list pending approvals (approve / deny from terminal)

# Operations (Go CLI built from agentctl/)
./scripts/agentctl status           # bridge, feishu-gw, watchdog, and heartbeat status
./scripts/agentctl logs [n]         # tail bridge logs
./scripts/agentctl restart-later    # graceful restart once the active turn settles
./scripts/agentctl backup           # hot SQLite backup

# Verification
bash scripts/check.sh       # full gate: tsc + npm test + 3 Go modules + contract eval
npm test                    # unit, wire-contract & architecture DAG tests
npm run eval                # guard & config/doc contract evals
```

---

## Documentation

| Document | Topic |
|---|---|
| [docs/feishu-setup.md](docs/feishu-setup.md) | Step-by-step Feishu developer console setup ([中文](docs/feishu-setup.zh-CN.md)) |
| [docs/channels-setup.md](docs/channels-setup.md) | Setup checklists for Telegram, Slack, Discord, DingTalk, WeCom, and Generic Webhook channels |
| [docs/multi-channel-design.md](docs/multi-channel-design.md) | Multi-channel adapter architecture, surface ID namespaces, and security model |
| [docs/feishu-go-gateway.md](docs/feishu-go-gateway.md) | Why `feishu-gw` is a separate Go process and its HTTP contract |
| [docs/toolbox.md](docs/toolbox.md) | Go toolbox sidecar design and parity checks |
| [docs/worker-isolation.md](docs/worker-isolation.md) | Single-writer invariant, heartbeat watchdog, and QuickJS worker isolation |
| [docs/operations.md](docs/operations.md) | `launchd`, storage lock, backups, log rotation, and troubleshooting |
| [docs/loop-ledger.md](docs/loop-ledger.md) | Ordered session checklists (`plan` / `tick`) |
| [docs/wire-contract-guard.md](docs/wire-contract-guard.md) | Cross-language TS ↔ Go wire contract tests |
| [docs/thread-stream-ledger.md](docs/thread-stream-ledger.md) | Cross-runtime `pi.live` projection & stream sequence golden tests |
| [docs/magpie-routing.md](docs/magpie-routing.md) | Auxiliary model fallback and Magpie routing groups |
| [docs/harness-usage.md](docs/harness-usage.md) | Which Pi Durable capabilities are used vs deliberately skipped |
| [DESIGN.md](DESIGN.md) | Architectural Cockpit design system for desktop & Card 2.0 |
| [client-go/README.md](client-go/README.md) | Desktop client screens, shortcuts, and build notes |
| [evals/README.md](evals/README.md) | Offline guard and contract evaluation harness |

## License

MIT. See [LICENSE](LICENSE).
