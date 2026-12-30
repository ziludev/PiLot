import { logError } from "../log.ts";

const DEFAULT_API_BASE = "https://api.dingtalk.com";
const MAX_SESSION_WEBHOOK_SECRETS = 50;

export type FetchLike = typeof fetch;

export type DingTalkSendTarget = {
  surfaceId: string;
  conversationId: string;
  chatType: "p2p" | "group";
  userId?: string;
  sessionWebhook?: string;
  sessionWebhookExpiresAt?: number;
  robotCode?: string;
};

export type DingTalkApiOptions = {
  clientId: string;
  clientSecret: string;
  robotCode: string;
  apiBase?: string;
  fetch?: FetchLike;
  now?: () => number;
};

export type DingTalkApi = {
  openStream: () => Promise<{ endpoint: string; ticket: string }>;
  sendMarkdown: (target: DingTalkSendTarget, text: string) => Promise<void>;
  redact: (text: string) => string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createDingTalkApi(options: DingTalkApiOptions): DingTalkApi {
  const apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const configuredSecrets = options.clientSecret.length > 0 ? [options.clientSecret] : [];
  const sessionWebhooks: string[] = [];
  let accessToken: string | undefined;
  let tokenExpiresAt = 0;

  function redact(text: string): string {
    let result = text;
    for (const secret of configuredSecrets) {
      result = result.split(secret).join("[REDACTED]");
    }
    if (accessToken !== undefined && accessToken.length > 0) {
      result = result.split(accessToken).join("[REDACTED]");
    }
    for (const webhook of sessionWebhooks) {
      result = result.split(webhook).join("[REDACTED]");
    }
    return result;
  }

  function rememberSessionWebhook(value: string): void {
    const existing = sessionWebhooks.indexOf(value);
    if (existing !== -1) sessionWebhooks.splice(existing, 1);
    sessionWebhooks.push(value);
    if (sessionWebhooks.length > MAX_SESSION_WEBHOOK_SECRETS) sessionWebhooks.shift();
  }

  async function readResponse(response: Response, action: string): Promise<{ raw: string; parsed: Record<string, unknown> }> {
    let raw = "";
    try {
      raw = await response.text();
    } catch (error: unknown) {
      logError("dingtalk", "could not read API response body", error);
      throw new Error(redact(`${action} failed: could not read response body`));
    }
    if (!response.ok) {
      throw new Error(redact(`${action} failed: HTTP ${response.status}${raw.length > 0 ? `: ${raw.slice(0, 300)}` : ""}`));
    }
    if (raw.length === 0) return { raw, parsed: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      logError("dingtalk", "invalid JSON response from API", error);
      throw new Error(redact(`${action} failed: invalid JSON response`));
    }
    if (!isRecord(parsed)) throw new Error(redact(`${action} failed: response must be a JSON object`));
    return { raw, parsed };
  }

  function assertSuccess(parsed: Record<string, unknown>, action: string): void {
    const code = parsed.code;
    if (typeof code === "string" && code.length > 0 && code !== "0") {
      const message = typeof parsed.message === "string" ? parsed.message : "unknown error";
      throw new Error(redact(`${action} failed: ${code} ${message}`));
    }
    if (parsed.success === false) {
      const message = typeof parsed.message === "string" ? parsed.message : "unknown error";
      throw new Error(redact(`${action} failed: ${message}`));
    }
  }

  async function getAccessToken(force = false): Promise<string> {
    if (!force && accessToken !== undefined && now() < tokenExpiresAt) return accessToken;
    const response = await fetchImpl(`${apiBase}/v1.0/oauth2/accessToken`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: options.clientId, appSecret: options.clientSecret }),
    });
    const { parsed } = await readResponse(response, "oauth2/accessToken");
    const tokenValue = parsed.accessToken;
    if (typeof tokenValue !== "string" || tokenValue.length === 0) {
      throw new Error(redact("oauth2/accessToken failed: missing accessToken"));
    }
    accessToken = tokenValue;
    const expireIn = typeof parsed.expireIn === "number" && parsed.expireIn > 0 ? parsed.expireIn : 7200;
    tokenExpiresAt = now() + Math.max(0, expireIn * 1000 - 60_000);
    return tokenValue;
  }

  async function sendSessionWebhook(target: DingTalkSendTarget, text: string): Promise<boolean> {
    const webhook = target.sessionWebhook;
    if (webhook === undefined || webhook.length === 0) return false;
    if (target.sessionWebhookExpiresAt !== undefined && target.sessionWebhookExpiresAt <= now()) return false;
    rememberSessionWebhook(webhook);
    let response: Response;
    try {
      response = await fetchImpl(webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ msgtype: "markdown", markdown: { title: "PiLot", text } }),
      });
    } catch (error: unknown) {
      const redacted = redact(errorText(error));
      logError("dingtalk", "sessionWebhook send failed; falling back to OpenAPI", redacted);
      return false;
    }
    if (response.ok) return true;
    let detail = "";
    try {
      detail = await response.text();
    } catch (error: unknown) {
      logError("dingtalk", "could not read sessionWebhook error body", error);
    }
    logError("dingtalk", "sessionWebhook rejected message; falling back to OpenAPI", redact(`HTTP ${response.status} ${detail.slice(0, 200)}`));
    return false;
  }

  async function sendOpenApi(target: DingTalkSendTarget, text: string): Promise<void> {
    const token = await getAccessToken();
    const robotCode = trimmedOrUndefined(target.robotCode) ?? trimmedOrUndefined(options.robotCode) ?? options.clientId;
    const msgParam = JSON.stringify({ title: "PiLot", text });
    const useP2p = target.chatType === "p2p" && target.userId !== undefined && target.userId.length > 0;
    const url = useP2p
      ? `${apiBase}/v1.0/robot/oToMessages/batchSend`
      : `${apiBase}/v1.0/robot/groupMessages/send`;
    const body = useP2p
      ? { robotCode, userIds: [target.userId], msgKey: "sampleMarkdown", msgParam }
      : { robotCode, openConversationId: target.conversationId, msgKey: "sampleMarkdown", msgParam };
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": token },
      body: JSON.stringify(body),
    });
    const { parsed } = await readResponse(response, useP2p ? "oToMessages/batchSend" : "groupMessages/send");
    assertSuccess(parsed, useP2p ? "oToMessages/batchSend" : "groupMessages/send");
  }

  async function openStream(): Promise<{ endpoint: string; ticket: string }> {
    const response = await fetchImpl(`${apiBase}/v1.0/gateway/connections/open`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        subscriptions: [
          { type: "SYSTEM", topic: "*" },
          { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
          { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
        ],
      }),
    });
    const { parsed } = await readResponse(response, "gateway/connections/open");
    const endpoint = parsed.endpoint;
    const ticket = parsed.ticket;
    if (typeof endpoint !== "string" || endpoint.length === 0 || typeof ticket !== "string" || ticket.length === 0) {
      throw new Error("gateway/connections/open failed: missing endpoint or ticket");
    }
    return { endpoint, ticket };
  }

  async function sendMarkdown(target: DingTalkSendTarget, text: string): Promise<void> {
    if (await sendSessionWebhook(target, text)) return;
    await sendOpenApi(target, text);
  }

  return { openStream, sendMarkdown, redact };
}
