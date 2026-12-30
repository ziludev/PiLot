# Multi-Channel Architecture Design (`PiLot`)

> **Status:** Approved design for 3-milestone implementation  
> **Scope:** Add **Telegram**, **Slack**, **Discord**, **DingTalk (钉钉)**, **WeCom (企业微信)**, and **Generic Webhook** inside the Node 22 / TypeScript bridge (`src/channels/`), while keeping **Feishu (`src/feishu/` + `feishu-gw/`)** 100% backwards-compatible.  
> **Dependencies:** **Zero new npm dependencies** — use Node 22 built-ins (`fetch`, `node:crypto`, `node:http`) and the already-installed `ws` package (`^8.21.0`).

---

## 1. Goals & Non-Goals

### Goals
- Support 6 new channels alongside Feishu and the native desktop client / CLI:
  1. **Telegram** — HTTP Long Polling (`getUpdates`), inline keyboard approvals & clarify, forum `message_thread_id`, file/image/voice download.
  2. **Slack** — Socket Mode over `ws` (`apps.connections.open`) + Web API, Block Kit interactive buttons for approvals & clarify, `thread_ts` threading.
  3. **Discord** — Gateway v10 over `ws` (Heartbeat / Identify / Resume) + REST API v10, Message Component buttons via `INTERACTION_CREATE`, 2000-char chunking.
  4. **DingTalk (钉钉)** — Stream Mode over `ws` (`/v1.0/gateway/connections/open`), immediate CALLBACK ACK, `sessionWebhook` + OpenAPI `oToMessages/batchSend` & `groupMessages/send`, OAuth token cache, ActionCard / Markdown + `/approve` `/deny`.
  5. **WeCom (企业微信)** — HTTP callback `GET/POST /channels/wecom/callback` with pure `node:crypto` SHA-1 + AES-256-CBC PKCS#7-32 decrypt/encrypt & minimal XML parser (`src/channels/wecom-crypto.ts`), instant 200 ACK + async execution, `gettoken` + `message/send` 2048-byte UTF-8 chunking + `media/get`.
  6. **Generic Webhook** — `POST /channels/webhook/:name` and `POST /channels/webhook/:name/approval`, HMAC-SHA256 `X-PiLot-Signature-256` timing-safe verification + optional `X-PiLot-Timestamp` replay guard, async `callbackUrl` delivery with HMAC signing + optional sync `wait: true` mode.
- Keep all channels **opt-in**: a channel only starts when its required credentials / secret env vars are configured. A misconfigured or failing channel must never prevent the bridge, desktop client, CLI, or other channels from running.
- Reuse existing Pi Durable kernel facilities: single SQLite writer, `app.chats`, `app.surface-meta`, `app.chat-access`, `app.outbox`, `src/core/approvals.ts`, `src/core/inbound-dedupe.ts`, `src/core/pending-ask.ts`, `src/runtime/asr.ts`, and `src/extensions/turn-lifecycle.ts`.

### Non-Goals
- No changes to `feishu-gw/` or `toolbox-go/`.
- No breaking changes to `GET /api/health` or `contract/fixtures/*.json` (do not touch `client-go` wire contracts).
- No new npm packages or build step (Node 22 executes `.ts` directly).
- No rewriting of Feishu's Card 2.0 or `src/feishu/inbound.ts`.

---

## 2. Architecture & Hard Guardrails

All existing repository gates in `bash scripts/check.sh` must stay green on every milestone:

### 2.1 Strict Downward Layer DAG (`tests/architecture.test.ts`)
Add `channels` as a peer top-level surface layer alongside `feishu` and `server`:

```
  feishu/    channels/    server/
       \         |         /
        v        v        v
            extensions/
                 |
                 v
              runtime/
                 |
                 v
               core/
```

Forbidden edges to add to `FORBIDDEN_LAYER_EDGES` in `tests/architecture.test.ts`:
- `core->channels`
- `runtime->channels`
- `extensions->channels`
- `channels->assembly`
- `feishu->channels`
- `channels->feishu`

(Because `channels` and `feishu` cannot import each other, shared turn-queue helpers are extracted to `src/core/turn-queue.ts` and re-exported by `src/feishu/turn-queue.ts`.)

### 2.2 File Size Cap (800 lines)
- Every `.ts` file under `src/` and every `.go` file must stay **≤ 800 lines** (`MAX_FILE_LINES = 800`).
- **Pitfall:** `src/feishu/bridge.ts` is already **774 lines** and `src/feishu/inbound.ts` is already **751 lines**.
  - Keep edits to `src/feishu/bridge.ts` **≤ 15 lines** (only minimal channel registration / status hook).
  - Do **NOT** add lines to `src/feishu/inbound.ts`.

### 2.3 Unsafe Type Cast Ratchet
- `MAX_UNSAFE_CASTS = 47` in `tests/architecture.test.ts`.
- **Zero new** `as unknown as` or `as never` casts anywhere in `src/`. Use type guards, `Record<string, unknown>` narrowing, and `src/ids.ts`.

### 2.4 Quiet Catch Ratchet (`evals/suites/contract.ts`)
- **Zero new** `catch(() => {})`, `catch(() => undefined)`, `catch(() => null)`, `.catch(() => []/""/false/true/0/({}))`, or bare `} catch {` blocks.
- Always bind `(error: unknown)` and call `logError(scope, message, error)`.

### 2.5 Config / Doc / Secret Contract (`evals/suites/contract.ts`)
- Every env key read in `src/config.ts` MUST be present in `.env.example`, and every key in `.env.example` (except `EXTERNAL_KEYS` / `INTERNAL_KEYS`) MUST be read in `src/`.
- Every new credential / secret env var captured into `config` MUST be added to `CAPTURED_SECRETS` in `src/config.ts` so `bash` / MCP child processes never inherit it.

### 2.6 Route & Wire Contract (`tests/contract-routes.test.ts`, `client-go/internal/api/fixture_contract_test.go`)
- Do **NOT** alter the shape of `GET /api/health` or any file in `contract/fixtures/*.json`.
- Expose multi-channel status at `GET /api/channels` (returning `{ channels: ChannelStatus[] }`) in `src/server/admin.ts`, and add `"/api/channels"` to `NON_CLIENT_ROUTES` in `tests/contract-routes.test.ts` with a comment explaining it is consumed by ops/CLI/external monitoring.
- External push webhooks live under `/channels/...` (NOT `/api/...`), handled in `src/server/index.ts` **before** the `AGENT_HTTP_TOKEN` check, because each channel verifies its own cryptographic signature (WeCom SHA-1 + AES, Webhook HMAC-SHA256).

---

## 3. Core Abstractions

### 3.1 `src/core/surface-id.ts`
Single source of truth for surface ID namespaces and labels:

```ts
export type ChannelKind =
  | "feishu"
  | "client"
  | "cli"
  | "telegram"
  | "slack"
  | "discord"
  | "dingtalk"
  | "wecom"
  | "webhook";

export function makeSurfaceId(kind: ChannelKind, rawId: string): string;
export function surfaceKind(surfaceId: string): ChannelKind | "other";
export function surfaceKindLabel(kind: string | null | undefined): string;
export function parseSurfaceId(surfaceId: string): { kind: ChannelKind | "other"; rawId: string };
```

Namespace rules:
- `oc_...` / `on_...` → `feishu` (rawId preserved for 100% backwards compatibility)
- `client:...` → `client`
- `cli:...` → `cli`
- `tg:<chatId>` → `telegram`
- `slack:<channelId>` → `slack`
- `discord:<channelId>` → `discord`
- `dingtalk:<conversationId>` → `dingtalk`
- `wecom:<chatIdOrUserId>` → `wecom`
- `webhook:<name>:<sessionId>` → `webhook` (with `<name>` and `<sessionId>` cleanly parsed)

Update call sites:
- `src/server/chat.ts`: use `surfaceKind(surfaceId)` in `buildStatePayload`, AND derive `kind` for `forkSurfaces` from `surfaceKind(info.surfaceId)` instead of hardcoded `"feishu"`.
- `src/server/tasks.ts`: use `surfaceKind(surfaceId)` instead of `startsWith("oc_")` / `startsWith("client:")`.
- `src/core/task-flow.ts`: use `surfaceKindLabel(task.surfaceKind)` instead of hardcoded `"feishu"` / `"client"` branches.

### 3.2 `src/core/turn-queue.ts`
Extract channel-agnostic turn serialization and burst helpers from `src/feishu/turn-queue.ts`:
- `enqueueTurn(conversationId)`
- `cancelQueuedTurns(conversationId)`
- `pendingQueueStats()`
- `resetTurnQueues()`
- `mergeUserContent(items)`
- Types: `UserContent`, `TurnSlot`, `QueueWaiter`
- Map: `turnQueues`

Keep `src/feishu/turn-queue.ts` re-exporting all of the above (plus its Feishu-specific `BURST_MS`, `BurstItem`, `bursts`, `collectBurst`). Because `turnQueues` lives in one shared module, `stopConversation` in `src/feishu/bridge.ts` and `src/channels/pipeline.ts` automatically cancels queued turns on any channel.

### 3.3 `src/core/channel.ts` (Multi-Channel Registry)
Upgrade `src/core/channel.ts` while keeping **100% backwards compatibility** with existing singleton setters (`setNotifier`, `setTurnStarter`, `setApprovalDecider`):

```ts
export type ChannelStatus = {
  kind: ChannelKind;
  enabled: boolean;
  ready: boolean;
  since: number;
  flaps: number;
  lastError?: string;
  lastErrorAt?: number;
  detail?: string;
};

export type ChannelHooks = {
  kind: ChannelKind;
  notify: (surfaceId: string, text: string) => Promise<void>;
  startTurn: (surfaceId: string, text: string, key: string) => Promise<boolean>;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  status?: () => ChannelStatus;
  notifyOwner?: (text: string) => Promise<void>;
};

export function registerChannel(hooks: ChannelHooks): void;
export function unregisterChannel(kind: ChannelKind): void;
export function getChannel(kind: ChannelKind): ChannelHooks | undefined;
export function listChannelStatuses(): ChannelStatus[];
export async function notifyAllOwners(text: string): Promise<void>;
```

Routing rules:
- `notify(surfaceId, text)`:
  1. Look up `kind = surfaceKind(surfaceId)`. If a channel is registered for `kind`, call `channel.notify(surfaceId, text)`.
  2. Otherwise fall back to the legacy singleton `notifier` (if set), else log `[notify:${surfaceId}]`.
- `startTurn(surfaceId, text, key)`:
  1. Route to registered channel for `surfaceKind(surfaceId)`.
  2. Otherwise fall back to legacy singleton `turnStarter`, else return `false`.
- `requestApproval(request)`:
  1. Route to registered channel for `surfaceKind(request.surfaceId)`.
  2. Otherwise fall back to legacy singleton `decider`.
  3. If neither exists, **fail closed**: return `{ kind: "denied", by: "no-decider" }`.
- `resetChannelState()` clears the channel registry map as well as legacy singletons and surface caches.

### 3.4 `src/channels/` Layout

| File | Responsibility |
|---|---|
| `src/channels/types.ts` | `ChannelAdapter`, `InboundEvent`, `OutboundHandle`, `ApprovalPrompt`, `ClarifyPrompt`, `ChannelChunkPolicy`, `ChannelContext`, `ChannelHttpHandler` |
| `src/channels/chunk.ts` | Pure text/UTF-8 byte chunking helpers (`chunkTextByChars`, `chunkTextByBytes`, `truncateLabel`) shared by Discord/Telegram/Slack/DingTalk/WeCom |
| `src/channels/owners.ts` | Session-scoped doc `app.channel-owners` (`Record<string, string>` mapping `ChannelKind -> ownerSurfaceId`) + helpers `getChannelOwnerSurface`, `rememberChannelOwnerSurface` |
| `src/channels/commands.ts` | Shared slash-command handler for non-Feishu channels: `/help`, `/new`, `/stop`, `/steer`, `/cost`, `/memory`, `/memo`, `/project`, `/id`, `/ketchup`, `/digest`, `/model`, `/proactive`, `/allow`, `/open`, `/close`, `/approve`, `/deny` |
| `src/channels/approvals.ts` | Shared approval wiring into `src/core/approvals.ts`: routes DM approval prompt to owner's surface (fallback to source surface + warning), registers approval with timeout, handles button callbacks (`approve` / `session` / `all` / `deny`) and text fallback (`/approve <shortId>`, `/deny <shortId>`), freezes/updates prompt on settle |
| `src/channels/pipeline.ts` | Shared 4-stage turn pipeline: (1) `authorizeInbound` (dedupe via `firstDelivery`, owner/chat access level via `core/access.ts`, early commands), (2) `prepareTurn` (resolve conversation/thread, slash commands, queue slot via `core/turn-queue.ts`, placeholder/status message), (3) `executeTurn` (download images/ASR audio via `runtime/asr.ts`, submit turn, throttled streaming edit with `>= 800ms` min interval), (4) `settleTurn` (chunked final answer, verdict/clarify prompt, page-turn/handoff, `turnEnded`) |
| `src/channels/webhook.ts` | Generic Webhook adapter (`POST /channels/webhook/:name`, `POST /channels/webhook/:name/approval`), HMAC-SHA256 verification + optional timestamp replay guard, async `callbackUrl` + sync `wait: true` |
| `src/channels/manager.ts` | Opt-in lifecycle orchestrator: starts enabled adapters, registers hooks with `core/channel.ts`, exposes `handleHttp(req, res, url, path)` for `/channels/...`, `listStatuses()`, `notifyOwners(text)`, `stop()` |
| `src/channels/telegram.ts` | *(Milestone 2)* Telegram Bot API long-polling adapter |
| `src/channels/slack.ts` | *(Milestone 2)* Slack Socket Mode + Web API adapter |
| `src/channels/discord.ts` | *(Milestone 2)* Discord Gateway v10 + REST API v10 adapter |
| `src/channels/dingtalk-api.ts` | *(Milestone 3)* DingTalk OAuth token cache, Stream Mode ticket open, OpenAPI send helpers |
| `src/channels/dingtalk.ts` | *(Milestone 3)* DingTalk Stream Mode adapter |
| `src/channels/wecom-crypto.ts` | *(Milestone 3)* Pure `node:crypto` WeCom SHA-1 signature, AES-256-CBC PKCS#7-32 encrypt/decrypt, minimal XML extract/build helpers |
| `src/channels/wecom.ts` | *(Milestone 3)* WeCom callback + active send adapter |

### 3.5 Security Model (All Channels)
- **Fail-closed ownership**: If a channel has no configured `OWNER_IDS` (allowlist of platform sender IDs), **never** treat arbitrary senders as owner. Log a clear startup warning and deny privileged actions / approvals.
- **Chat access levels**: Reuse `src/core/access.ts` (`closed` / `owner` / `group`) keyed by namespaced `surfaceId` (`tg:...`, `slack:...`, `discord:...`, `dingtalk:...`, `wecom:...`, `webhook:...`). Unknown chats stay silent to the sender and notify the channel's owner DM if known (or log with the surface ID so the owner can run `/allow` or `POST /api/access`).
- **Approvals**: Only the owner (`ownerIds` match or desktop client) can approve or deny. Text fallback `/approve <id>` / `/deny <id>` verifies `isOwner` strictly. Timeout defaults to deny.
- **Webhook / WeCom crypto**: Always use `crypto.timingSafeEqual` for signature comparison (checking byte length first). Never log secrets, bot tokens, or raw webhook signatures. Scrub all secrets via `CAPTURED_SECRETS` in `src/config.ts`.
- **Group isolation**: Opened groups call `setIsolatedPolicy(runtime.harness, context, convId)` and prepend concise group safety instructions just like Feishu.

---

## 4. Environment Variables (Introduced Per Milestone)

### Milestone 1 — Generic Webhook
| Key | Secret? | Default | Description |
|---|---|---|---|
| `WEBHOOK_CHANNEL_SECRET` | Yes (`CAPTURED_SECRETS`) | `""` | HMAC-SHA256 shared secret; enables `/channels/webhook/:name` when non-empty |
| `WEBHOOK_CHANNEL_CALLBACK_URL` | No | `""` | Default callback URL for async replies / notifications / approvals |
| `WEBHOOK_CHANNEL_ALLOWED_SENDERS` | No | `""` | Comma-separated owner sender IDs permitted to approve via webhook |
| `WEBHOOK_CHANNEL_MAX_SKEW_SECONDS` | No | `300` | Replay protection window for `X-PiLot-Timestamp` (0 disables timestamp check) |

### Milestone 2 — Telegram, Slack, Discord
| Key | Secret? | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Yes | `""` | Bot token from `@BotFather` |
| `TELEGRAM_ALLOWED_SENDER_IDS` | No | `""` | Comma-separated numeric Telegram user IDs (owner) |
| `TELEGRAM_ALLOWED_CHAT_IDS` | No | `""` | Comma-separated Telegram chat IDs pre-opened as owner chats |
| `TELEGRAM_API_BASE` | No | `https://api.telegram.org` | Optional custom API base URL |
| `TELEGRAM_MENTIONS_ONLY` | No | `true` | Require `@bot` mention or reply in groups |
| `SLACK_BOT_TOKEN` | Yes | `""` | `xoxb-...` bot token |
| `SLACK_APP_TOKEN` | Yes | `""` | `xapp-...` app-level token for Socket Mode |
| `SLACK_ALLOWED_SENDER_IDS` | No | `""` | Comma-separated Slack user IDs (owner) |
| `SLACK_ALLOWED_CHAT_IDS` | No | `""` | Comma-separated Slack channel IDs pre-opened as owner chats |
| `SLACK_MENTIONS_ONLY` | No | `true` | Require `@bot` mention in channels |
| `DISCORD_BOT_TOKEN` | Yes | `""` | Discord bot token |
| `DISCORD_ALLOWED_SENDER_IDS` | No | `""` | Comma-separated Discord user IDs (owner) |
| `DISCORD_ALLOWED_CHAT_IDS` | No | `""` | Comma-separated Discord channel IDs pre-opened as owner chats |
| `DISCORD_MENTIONS_ONLY` | No | `true` | Require `@bot` mention in guild channels |

### Milestone 3 — DingTalk & WeCom
| Key | Secret? | Default | Description |
|---|---|---|---|
| `DINGTALK_CLIENT_ID` | No | `""` | DingTalk AppKey / ClientId |
| `DINGTALK_CLIENT_SECRET` | Yes | `""` | DingTalk AppSecret / ClientSecret |
| `DINGTALK_ROBOT_CODE` | No | `""` | Robot code (defaults to `DINGTALK_CLIENT_ID` when empty) |
| `DINGTALK_ALLOWED_SENDER_IDS` | No | `""` | Comma-separated DingTalk `staffId` / `senderId` (owner) |
| `DINGTALK_ALLOWED_CHAT_IDS` | No | `""` | Comma-separated DingTalk conversation IDs |
| `WECOM_CORP_ID` | No | `""` | WeCom Corp ID |
| `WECOM_AGENT_ID` | No | `""` | WeCom Agent ID |
| `WECOM_SECRET` | Yes | `""` | WeCom App Secret |
| `WECOM_TOKEN` | Yes | `""` | WeCom Callback verification token |
| `WECOM_ENCODING_AES_KEY` | Yes | `""` | WeCom 43-char Base64 EncodingAESKey |
| `WECOM_ALLOWED_SENDER_IDS` | No | `""` | Comma-separated WeCom `userid`s (owner) |
| `WECOM_ALLOWED_CHAT_IDS` | No | `""` | Comma-separated WeCom chat IDs |

---

## 5. Three-Milestone Delivery Plan

### Milestone 1 — Multi-Channel Core Foundation & Generic Webhook *(IMPLEMENT NOW)*
1. Create `src/core/surface-id.ts`.
2. Extract `src/core/turn-queue.ts` and make `src/feishu/turn-queue.ts` re-export shared symbols cleanly.
3. Upgrade `src/core/channel.ts` with multi-channel registry (`registerChannel`, `unregisterChannel`, `getChannel`, `listChannelStatuses`, `notifyAllOwners`) while keeping legacy singleton setters working.
4. Create `src/channels/types.ts`, `src/channels/chunk.ts`, `src/channels/owners.ts`, `src/channels/commands.ts`, `src/channels/approvals.ts`, `src/channels/pipeline.ts`, `src/channels/webhook.ts`, `src/channels/manager.ts`.
5. Update `src/config.ts` (add `config.channels.webhook`, scrub `WEBHOOK_CHANNEL_SECRET` in `CAPTURED_SECRETS`) and `.env.example` (keep 100% synced).
6. Wire into:
   - `src/main.ts` (start `channelManager`, pass HTTP handler to server or register cleanly, announce boot via `notifyAllOwners` / per-channel owner, stop cleanly on shutdown).
   - `src/server/index.ts` (route `/channels/...` before `AGENT_HTTP_TOKEN` check when handled by `channelManager`).
   - `src/server/admin.ts` (`GET /api/channels` returning `{ channels: listChannelStatuses() }`).
   - `src/server/chat.ts`, `src/server/tasks.ts`, `src/core/task-flow.ts` (use `surfaceKind` & `surfaceKindLabel`).
   - `src/feishu/bridge.ts` (minimal ≤ 15-line registration via `registerChannel({ kind: "feishu", ... })` and `unregisterChannel("feishu")` on `stop()`, keeping file well under 800 lines).
7. Update `tests/architecture.test.ts` (add `channels` forbidden layer edges) and `tests/contract-routes.test.ts` (add `"/api/channels"` to `NON_CLIENT_ROUTES`).
8. Add unit tests:
   - `tests/surface-id.test.ts`
   - `tests/channel-registry.test.ts`
   - `tests/channels-webhook.test.ts` (HMAC verify, replay guard, approve endpoint, async callback, sync `wait: true`, bad signature 401)
   - `tests/channels-commands.test.ts` (`/approve`, `/deny`, `/help`, `/allow`, `/close`, `/stop`, `/new`)
   - `tests/channels-chunk.test.ts`
9. Run `bash scripts/check.sh` — must exit 0 with 0 failures and 0 new lint/ratchet issues.
10. **Stop after Milestone 1 and wait for review.**

### Milestone 2 — Telegram, Slack & Discord Adapters *(After M1 Review)*
1. Add Telegram, Slack, Discord keys to `src/config.ts` (`CAPTURED_SECRETS`) and `.env.example`.
2. Implement `src/channels/telegram.ts`, `src/channels/slack.ts`, `src/channels/discord.ts` (each wired into `src/channels/manager.ts`).
   - Reconnect with bounded exponential backoff on transient WS/polling failures.
   - Support inline/Block Kit/Component buttons for approvals & clarify + text fallback.
   - Proper threading (`message_thread_id`, `thread_ts`, Discord message reply / thread).
   - Safe chunking (Telegram 4096 chars, Slack 39000/3000 block text, Discord 2000 chars).
3. Add unit tests with mocked `fetch` / WebSocket (`tests/channels-telegram.test.ts`, `tests/channels-slack.test.ts`, `tests/channels-discord.test.ts`).
4. Run `bash scripts/check.sh` — must exit 0.

### Milestone 3 — DingTalk, WeCom & Documentation *(After M2 Review)*
1. Add DingTalk & WeCom keys to `src/config.ts` (`CAPTURED_SECRETS`) and `.env.example`.
2. Implement `src/channels/dingtalk-api.ts`, `src/channels/dingtalk.ts`.
3. Implement `src/channels/wecom-crypto.ts`, `src/channels/wecom.ts` (GET URL verification + POST encrypted XML callback + active send with 2048-byte UTF-8 chunking + media download).
4. Wire both into `src/channels/manager.ts`.
5. Add unit tests (`tests/channels-dingtalk.test.ts`, `tests/channels-wecom.test.ts`, `tests/wecom-crypto.test.ts` covering official round-trip encrypt/decrypt, PKCS#7-32 padding, signature mismatch, XML escaping).
6. Add `docs/channels-setup.md` with setup checklists for all 6 channels and link it from `README.md`.
7. Run `bash scripts/check.sh` — must exit 0.
