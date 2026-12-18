import type { IncomingMessage, ServerResponse } from "node:http";
import type { Conversation } from "@earendil-works/pi-durable";
import type { context as harnessContext, AgentRuntime } from "../runtime-types.ts";

export type ServerRouteContext = {
  runtime: AgentRuntime;
  startedAt: number;
  context: typeof harnessContext;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  resolveConversation: (id: number | undefined) => Promise<Conversation | undefined>;
  dirFor: (conversationId: number | undefined) => Promise<string>;
  countTurns: (conversationId: number) => Promise<number>;
  usageOf: (conversationId: number) => Promise<{ cost: number; tokens: number }>;
  latestAsk: (conversationId: number, conversation: Conversation) => Promise<string>;
};
