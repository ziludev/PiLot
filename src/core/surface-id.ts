/**
 * One place that knows how a surface id is built and read. A surface is "where a person talks
 * to the agent": a Feishu chat, a desktop client conversation, a webhook session, and later other
 * chat platforms. Keeping the prefixes in a leaf module stops each call site from guessing.
 */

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

export type ParsedSurfaceId = { kind: ChannelKind | "other"; rawId: string };

const PREFIXES: Array<[string, ChannelKind]> = [
  ["client:", "client"],
  ["cli:", "cli"],
  ["tg:", "telegram"],
  ["slack:", "slack"],
  ["discord:", "discord"],
  ["dingtalk:", "dingtalk"],
  ["wecom:", "wecom"],
  ["webhook:", "webhook"],
];

export function makeSurfaceId(kind: ChannelKind, rawId: string): string {
  if (kind === "feishu") return rawId;
  if (kind === "telegram") return rawId.startsWith("tg:") ? rawId : `tg:${rawId}`;
  if (kind === "webhook") return rawId.startsWith("webhook:") ? rawId : `webhook:${rawId}`;
  const prefix = `${kind}:`;
  return rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`;
}

export function parseSurfaceId(surfaceId: string): ParsedSurfaceId {
  if (surfaceId.startsWith("oc_") || surfaceId.startsWith("on_")) {
    return { kind: "feishu", rawId: surfaceId };
  }
  for (const [prefix, kind] of PREFIXES) {
    if (surfaceId.startsWith(prefix)) return { kind, rawId: surfaceId.slice(prefix.length) };
  }
  return { kind: "other", rawId: surfaceId };
}

export function surfaceKind(surfaceId: string): ChannelKind | "other" {
  return parseSurfaceId(surfaceId).kind;
}

export function parseWebhookSurfaceId(surfaceId: string): { name: string; sessionId: string } | undefined {
  if (!surfaceId.startsWith("webhook:")) return undefined;
  const rest = surfaceId.slice("webhook:".length);
  const split = rest.indexOf(":");
  if (split <= 0 || split === rest.length - 1) return undefined;
  return { name: rest.slice(0, split), sessionId: rest.slice(split + 1) };
}

const LABELS: Record<ChannelKind | "other", string> = {
  feishu: "飞书消息",
  client: "桌面会话",
  cli: "命令行",
  telegram: "Telegram 消息",
  slack: "Slack 消息",
  discord: "Discord 消息",
  dingtalk: "钉钉消息",
  wecom: "企业微信消息",
  webhook: "Webhook 消息",
  other: "用户请求",
};

export function surfaceKindLabel(kind: string | null | undefined): string {
  if (kind === null || kind === undefined) return LABELS.other;
  if (Object.prototype.hasOwnProperty.call(LABELS, kind)) return LABELS[kind as ChannelKind | "other"];
  return LABELS.other;
}
