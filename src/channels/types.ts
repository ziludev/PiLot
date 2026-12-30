import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { AgentRuntime } from "../runtime-types.ts";
import type { ApprovalDecision, ApprovalRequest, ChannelStatus } from "../core/channel.ts";
import type { ChannelKind } from "../core/surface-id.ts";

export type InboundImage = { data?: string; url?: string; mimeType?: string };
export type InboundAudio = { data?: string; url?: string; mimeType?: string; extension?: string };

export type InboundEvent = {
  kind: ChannelKind;
  /** Channel-side event id; prefixed per channel before dedupe. */
  id: string;
  surfaceId: string;
  parentSurfaceId?: string;
  senderId: string;
  text: string;
  chatType?: "p2p" | "group";
  threadKey?: string;
  chatTitle?: string;
  senderName?: string;
  mentionedBot?: boolean;
  isOwner?: boolean;
  images?: InboundImage[];
  audio?: InboundAudio;
  callbackUrl?: string;
  key?: string;
  wait?: boolean;
  raw?: unknown;
};

export type OutboundHandle = {
  id?: string;
  update: (text: string, options?: { final?: boolean }) => Promise<void>;
  finish?: (text?: string) => Promise<void>;
};

export type ApprovalPrompt = {
  callId: string;
  shortId: string;
  surfaceId: string;
  title: string;
  body: string;
  text: string;
};

export type ChannelChunkPolicy = {
  maxChars: number;
  maxBytes?: number;
  labelMaxChars?: number;
};

export type ChannelHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
) => Promise<boolean>;

export type ChannelAdapter = {
  kind: ChannelKind;
  chunkPolicy: ChannelChunkPolicy;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  handleHttp?: ChannelHttpHandler;
  notify: (surfaceId: string, text: string) => Promise<void>;
  startTurn: (surfaceId: string, text: string, key: string) => Promise<boolean>;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  status: () => ChannelStatus;
  notifyOwner?: (text: string) => Promise<void>;
};

export type ChannelPipelineDeps = {
  runtime: AgentRuntime;
  channel: ChannelAdapter;
  ownerIds: readonly string[];
  /** Normalized surface IDs allowed to use the channel even before a chat-level override exists. */
  allowedChatIds?: readonly string[];
  mentionsOnly?: boolean;
  createProgressHandle?: (surfaceId: string, event: InboundEvent) => Promise<OutboundHandle | undefined>;
  /** Synchronous webhook replies capture here instead of posting a callback. */
  deliver?: (surfaceId: string, text: string) => Promise<void>;
};

export type ChannelRuntimeEnv = {
  harness: Harness;
  context: Context;
  runtime: AgentRuntime;
};
