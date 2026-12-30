# Channel Setup Checklists

All non-Feishu channels are opt-in: leave the credentials blank to keep an adapter disabled. Owner sender IDs control approvals and owner-only commands; allowed chats are pre-opened owner conversations. See [`.env.example`](../.env.example) for every variable.

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the HTTP API token into `TELEGRAM_BOT_TOKEN`.
2. Set your numeric Telegram user ID in `TELEGRAM_ALLOWED_SENDER_IDS` (owner/approvals).
3. Optionally pre-open chats with `TELEGRAM_ALLOWED_CHAT_IDS`; leave `TELEGRAM_MENTIONS_ONLY=true` to require an @mention in groups.
4. No public webhook is needed: the adapter uses HTTP long polling (`getUpdates`). Optional: override `TELEGRAM_API_BASE` for a self-hosted Bot API server.
5. Approvals use inline keyboard buttons; sending `/approve <id>` or `/deny <id>` also works.

## Slack

1. Create a Slack app, enable **Socket Mode**, and generate an app-level token with `connections:write` for `SLACK_APP_TOKEN`.
2. Install the app to the workspace and add the bot token with `chat:write`, `channels:history`, `groups:history`, `im:history`, and `app_mentions:read` (plus `users:read` if needed) for `SLACK_BOT_TOKEN`.
3. Subscribe to message and app mention events; Socket Mode avoids a public request URL.
4. Set owner Slack user IDs in `SLACK_ALLOWED_SENDER_IDS`, optionally pre-open channels in `SLACK_ALLOWED_CHAT_IDS`, and configure `SLACK_MENTIONS_ONLY`.
5. Approvals use Block Kit buttons, with `/approve <id>` / `/deny <id>` text fallback.

## Discord

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications), then copy the bot token into `DISCORD_BOT_TOKEN`.
2. Enable the **Message Content** privileged intent so the bot can read message text.
3. Invite the bot with the `bot` scope and permissions to read/send messages and embed links (and manage interactions).
4. Set owner Discord user IDs in `DISCORD_ALLOWED_SENDER_IDS`, optionally pre-open channels in `DISCORD_ALLOWED_CHAT_IDS`, and configure `DISCORD_MENTIONS_ONLY`.
5. The adapter uses the Gateway v10 WebSocket and REST API v10 directly; no public callback URL is needed. Approvals use Message Component buttons with `/approve <id>` / `/deny <id>` text fallback.

## DingTalk

1. Create an internal app/robot in the DingTalk developer console and enable **Stream Mode**.
2. Put the app client ID and client secret in `DINGTALK_CLIENT_ID` and `DINGTALK_CLIENT_SECRET`; optionally set `DINGTALK_ROBOT_CODE` (defaults to the client ID).
3. Subscribe to robot message callbacks and card callback events; the adapter opens `/v1.0/gateway/connections/open` and acknowledges callbacks immediately.
4. Set owner DingTalk sender IDs in `DINGTALK_ALLOWED_SENDER_IDS` and optionally pre-open conversations in `DINGTALK_ALLOWED_CHAT_IDS`.
5. Replies use the message `sessionWebhook` while valid, then fall back to OpenAPI robot sends. Approvals use ActionCard/Markdown with `/approve <id>` / `/deny <id>` text fallback.

## WeCom (企业微信)

1. Create a self-built app in the WeCom admin console and copy the CorpID, AgentID, and app secret into `WECOM_CORP_ID`, `WECOM_AGENT_ID`, and `WECOM_SECRET`.
2. In the app's **Receive Messages** settings, configure the callback URL `https://<your-host>/channels/wecom/callback` (the bridge must be reachable from WeCom).
3. Generate a callback Token and 43-character Base64 EncodingAESKey; set `WECOM_TOKEN` and `WECOM_ENCODING_AES_KEY`.
4. Set owner WeCom user IDs in `WECOM_ALLOWED_SENDER_IDS` and optionally pre-open chats in `WECOM_ALLOWED_CHAT_IDS`.
5. The adapter verifies the GET challenge and POST signatures, decrypts AES-256-CBC messages, acknowledges POSTs immediately, and replies asynchronously (text chunks at 2048 UTF-8 bytes). Approvals use text messages with `/approve <id>` / `/deny <id>`.

## Generic Webhook

1. Set a strong shared secret in `WEBHOOK_CHANNEL_SECRET` (leave blank to disable the channel).
2. Optionally set `WEBHOOK_CHANNEL_CALLBACK_URL` as the default async reply target; a request body `callbackUrl` overrides it per request.
3. Set owner sender IDs in `WEBHOOK_CHANNEL_ALLOWED_SENDERS` (fail-closed: empty means nobody can approve).
4. Choose a route name (for example `ci`) and send inbound JSON to `POST /channels/webhook/<name>` signed with header `X-PiLot-Signature-256: sha256=<hex HMAC-SHA256 of the raw body>`.
5. For approvals, send signed JSON to `POST /channels/webhook/<name>/approval` with `senderId`, `callId` (or `id`), and `action` / `approved`.
6. Configure `WEBHOOK_CHANNEL_MAX_SKEW_SECONDS` if you send a timestamp and want replay protection (`0` disables timestamp checks).
