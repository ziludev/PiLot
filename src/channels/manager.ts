import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "../config.ts";
import { listChannelStatuses, notifyAllOwners, registerChannel, unregisterChannel, type ChannelStatus } from "../core/channel.ts";
import { logError } from "../log.ts";
import type { AgentRuntime } from "../runtime-types.ts";
import { createWebhookChannel, type WebhookChannelOptions } from "./webhook.ts";
import { createTelegramChannel, type TelegramChannelOptions } from "./telegram.ts";
import { createSlackChannel, type SlackChannelOptions } from "./slack.ts";
import { createDiscordChannel, type DiscordChannelOptions } from "./discord.ts";
import { createDingTalkChannel, type DingTalkChannelOptions } from "./dingtalk.ts";
import { createWeComChannel, type WeComChannelOptions } from "./wecom.ts";
import type { ChannelAdapter } from "./types.ts";

export type ChannelManagerOptions = {
  runtime: AgentRuntime;
  /** Extra adapters for tests or future channels; webhook is added from config unless listed here. */
  adapters?: ChannelAdapter[];
  webhook?: Partial<WebhookChannelOptions>;
  telegram?: Partial<Omit<TelegramChannelOptions, "runtime">>;
  slack?: Partial<Omit<SlackChannelOptions, "runtime">>;
  discord?: Partial<Omit<DiscordChannelOptions, "runtime">>;
  dingtalk?: Partial<Omit<DingTalkChannelOptions, "runtime">>;
  wecom?: Partial<Omit<WeComChannelOptions, "runtime">>;
};

export type ChannelManager = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  handleHttp: (req: IncomingMessage, res: ServerResponse, url: URL, path: string) => Promise<boolean>;
  statuses: () => ChannelStatus[];
  notifyOwners: (text: string) => Promise<void>;
};

export function createChannelManager(options: ChannelManagerOptions): ChannelManager {
  const { runtime } = options;
  const adapters: ChannelAdapter[] = [...(options.adapters ?? [])];
  function addAdapter(kind: string, create: () => ChannelAdapter): void {
    try {
      adapters.push(create());
    } catch (error: unknown) {
      logError(kind, "could not create channel adapter", error);
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "webhook")) {
    const webhookConfig = config.channels.webhook;
    const secret = options.webhook?.secret ?? webhookConfig.secret;
    if (secret.length > 0) {
      addAdapter("webhook", () =>
        createWebhookChannel({
          runtime,
          secret,
          callbackUrl: options.webhook?.callbackUrl ?? webhookConfig.callbackUrl,
          allowedSenders: options.webhook?.allowedSenders ?? webhookConfig.allowedSenders,
          maxSkewSeconds: options.webhook?.maxSkewSeconds ?? webhookConfig.maxSkewSeconds,
          now: options.webhook?.now,
        }),
      );
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "telegram")) {
    const channelConfig = config.channels.telegram;
    const channelOptions = options.telegram;
    const token = channelOptions?.token ?? channelConfig.token;
    if (token.length > 0) {
      addAdapter("telegram", () =>
        createTelegramChannel({
          ...channelOptions,
          runtime,
          token,
          apiBase: channelOptions?.apiBase ?? channelConfig.apiBase,
          allowedSenders: channelOptions?.allowedSenders ?? channelConfig.allowedSenders,
          allowedChats: channelOptions?.allowedChats ?? channelConfig.allowedChats,
          mentionsOnly: channelOptions?.mentionsOnly ?? channelConfig.mentionsOnly,
        }),
      );
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "slack")) {
    const channelConfig = config.channels.slack;
    const channelOptions = options.slack;
    const botToken = channelOptions?.botToken ?? channelConfig.botToken;
    const appToken = channelOptions?.appToken ?? channelConfig.appToken;
    if (botToken.length > 0 && appToken.length > 0) {
      addAdapter("slack", () =>
        createSlackChannel({
          ...channelOptions,
          runtime,
          botToken,
          appToken,
          allowedSenders: channelOptions?.allowedSenders ?? channelConfig.allowedSenders,
          allowedChats: channelOptions?.allowedChats ?? channelConfig.allowedChats,
          mentionsOnly: channelOptions?.mentionsOnly ?? channelConfig.mentionsOnly,
        }),
      );
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "discord")) {
    const channelConfig = config.channels.discord;
    const channelOptions = options.discord;
    const token = channelOptions?.token ?? channelConfig.token;
    if (token.length > 0) {
      addAdapter("discord", () =>
        createDiscordChannel({
          ...channelOptions,
          runtime,
          token,
          allowedSenders: channelOptions?.allowedSenders ?? channelConfig.allowedSenders,
          allowedChats: channelOptions?.allowedChats ?? channelConfig.allowedChats,
          mentionsOnly: channelOptions?.mentionsOnly ?? channelConfig.mentionsOnly,
        }),
      );
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "dingtalk")) {
    const channelConfig = config.channels.dingtalk;
    const channelOptions = options.dingtalk;
    const clientId = channelOptions?.clientId ?? channelConfig.clientId;
    const clientSecret = channelOptions?.clientSecret ?? channelConfig.clientSecret;
    if (clientId.length > 0 && clientSecret.length > 0) {
      addAdapter("dingtalk", () =>
        createDingTalkChannel({
          ...channelOptions,
          runtime,
          clientId,
          clientSecret,
          robotCode: channelOptions?.robotCode ?? channelConfig.robotCode,
          allowedSenders: channelOptions?.allowedSenders ?? channelConfig.allowedSenders,
          allowedChats: channelOptions?.allowedChats ?? channelConfig.allowedChats,
        }),
      );
    }
  }
  if (!adapters.some((adapter) => adapter.kind === "wecom")) {
    const channelConfig = config.channels.wecom;
    const channelOptions = options.wecom;
    const corpId = channelOptions?.corpId ?? channelConfig.corpId;
    const secret = channelOptions?.secret ?? channelConfig.secret;
    const token = channelOptions?.token ?? channelConfig.token;
    const encodingAesKey = channelOptions?.encodingAesKey ?? channelConfig.encodingAesKey;
    if (corpId.length > 0 && secret.length > 0 && token.length > 0 && encodingAesKey.length > 0) {
      addAdapter("wecom", () =>
        createWeComChannel({
          ...channelOptions,
          runtime,
          corpId,
          agentId: channelOptions?.agentId ?? channelConfig.agentId,
          secret,
          token,
          encodingAesKey,
          allowedSenders: channelOptions?.allowedSenders ?? channelConfig.allowedSenders,
          allowedChats: channelOptions?.allowedChats ?? channelConfig.allowedChats,
        }),
      );
    }
  }
  const registered: ChannelAdapter[] = [];
  let started = false;

  return {
    start: async () => {
      if (started) return;
      for (const adapter of adapters) {
        try {
          await adapter.start();
          registerChannel({
            kind: adapter.kind,
            notify: adapter.notify,
            startTurn: adapter.startTurn,
            requestApproval: adapter.requestApproval,
            status: adapter.status,
            ...(adapter.notifyOwner !== undefined ? { notifyOwner: adapter.notifyOwner } : {}),
          });
          registered.push(adapter);
        } catch (error: unknown) {
          logError(adapter.kind, "channel failed to start", error);
        }
      }
      started = true;
    },
    stop: async () => {
      if (!started) return;
      started = false;
      for (const adapter of registered) {
        unregisterChannel(adapter.kind);
        await adapter.stop().catch((error: unknown) => {
          logError(adapter.kind, "could not stop channel adapter", error);
        });
      }
      registered.length = 0;
    },
    handleHttp: async (req, res, url, path) => {
      for (const adapter of adapters) {
        if (adapter.handleHttp === undefined) continue;
        try {
          if (await adapter.handleHttp(req, res, url, path)) return true;
        } catch (error: unknown) {
          logError(adapter.kind, "channel HTTP handler failed", error);
          if (!res.headersSent) {
            const payload = JSON.stringify({ ok: false, error: "channel handler failed" });
            res.writeHead(500, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
            res.end(payload);
          }
          return true;
        }
      }
      return false;
    },
    statuses: () => listChannelStatuses(),
    notifyOwners: async (text) => {
      await notifyAllOwners(text);
    },
  };
}
