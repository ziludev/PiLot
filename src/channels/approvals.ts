import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { getApproval, listApprovals, registerApproval, resolveApproval } from "../core/approvals.ts";
import { sessionGrantKeys } from "../core/grants.ts";
import type { ApprovalDecision, ApprovalRequest } from "../core/channel.ts";
import type { ChannelKind } from "../core/surface-id.ts";
import { logError } from "../log.ts";
import { getChannelOwnerSurface } from "./owners.ts";
import type { ApprovalPrompt, ChannelAdapter, OutboundHandle } from "./types.ts";

export type ApprovalAction = "approve" | "session" | "all" | "deny";

/** Short suffix shown in text prompts; completion matches by exact call id or unique suffix. */
export function shortApprovalId(callId: string): string {
  return callId.slice(-8);
}

export function buildApprovalPrompt(request: ApprovalRequest): ApprovalPrompt {
  const shortId = shortApprovalId(request.callId);
  const title = `🔐 需要确认：${request.tool}`;
  const body = [
    `原因：${request.reason}`,
    request.summary.length > 0 ? `内容：${request.summary}` : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
  const text = `${title}\n${body}\n回复 /approve ${shortId} 或 /deny ${shortId}（也支持 /approve ${shortId} session|all）`;
  return { callId: request.callId, shortId, surfaceId: request.surfaceId, title, body, text };
}

export function freezeApprovalPrompt(prompt: ApprovalPrompt, outcome: ApprovalDecision): string {
  const verdict =
    outcome.kind === "approved"
      ? `✅ 已允许（${outcome.pick ?? outcome.by}）`
      : outcome.kind === "denied"
        ? `❌ 已拒绝（${outcome.by}）`
        : outcome.kind === "timeout"
          ? "⌛ 等待超时，已拒绝"
          : "⏹ 服务关闭，审批未完成";
  return `${prompt.title}\n${prompt.body}\n${verdict}`;
}

/** Find a pending approval by full call id or unique short suffix (what a text command carries). */
export function findPendingApproval(query: string): ReturnType<typeof getApproval> | undefined {
  const exact = getApproval(query);
  if (exact !== undefined) return exact;
  if (query.length < 4) return undefined;
  const matches = listApprovals().filter((entry) => shortApprovalId(entry.callId) === query || entry.callId.endsWith(query));
  return matches.length === 1 ? matches[0] : undefined;
}

export type ApprovalActionInput = {
  action: ApprovalAction;
  query: string;
  by: string;
  runtime?: { grantSession: (conversationId: number, key: string) => Promise<void> };
};

/** Resolve one pending approval from a text command or webhook approval callback. */
export async function resolveApprovalAction(
  input: ApprovalActionInput,
): Promise<{ ok: true; callId: string; granted: string[] } | { ok: false; error: string }> {
  const pending = findPendingApproval(input.query);
  if (pending === undefined) return { ok: false, error: "no pending approval matches that id" };
  if (input.action === "deny") {
    resolveApproval(pending.callId, false, input.by);
    return { ok: true, callId: pending.callId, granted: [] };
  }
  const granted: string[] = [];
  if ((input.action === "session" || input.action === "all") && pending.grantKey !== undefined && pending.conversationId !== undefined) {
    if (input.runtime === undefined) return { ok: false, error: "session grants are not available" };
    const blanket = input.action === "all";
    for (const key of sessionGrantKeys(blanket, pending.grantKey)) {
      await input.runtime.grantSession(pending.conversationId, key);
      granted.push(key);
    }
  }
  resolveApproval(pending.callId, true, input.by, input.action);
  return { ok: true, callId: pending.callId, granted };
}

/** Generic approval requester: DM the owner (or fall back to source), register pending, text fallback. */
export function createApprovalRequester(params: {
  channel: Pick<ChannelAdapter, "kind" | "notify">;
  harness: Harness;
  context: Context;
  sendPrompt?: (target: string, prompt: ApprovalPrompt, request: ApprovalRequest) => Promise<OutboundHandle | undefined>;
  onSettledPrompt?: (handle: OutboundHandle, prompt: ApprovalPrompt, outcome: ApprovalDecision) => Promise<void>;
}): (request: ApprovalRequest) => Promise<ApprovalDecision> {
  const { channel, harness, context } = params;
  return async (request) => {
    const prompt = buildApprovalPrompt(request);
    const ownerSurface = await getChannelOwnerSurface(harness, context, channel.kind);
    const target = ownerSurface ?? request.surfaceId;
    if (ownerSurface === undefined) {
      await channel.notify(request.surfaceId, "未登记 owner 会话，审批请求回退到来源会话。").catch((error: unknown) => {
        logError(channel.kind, "could not notify fallback approval warning", error);
      });
    }
    let promptHandle: OutboundHandle | undefined;
    if (params.sendPrompt !== undefined) {
      try {
        promptHandle = await params.sendPrompt(target, prompt, request);
      } catch (error: unknown) {
        logError(channel.kind, "could not send approval prompt", error);
      }
      if (promptHandle === undefined) {
        await channel.notify(target, prompt.text).catch((error: unknown) => {
          logError(channel.kind, "could not deliver approval prompt", error);
        });
      }
    } else {
      await channel.notify(target, prompt.text).catch((error: unknown) => {
        logError(channel.kind, "could not deliver approval prompt", error);
      });
    }
    return await new Promise<ApprovalDecision>((resolve) => {
      registerApproval({
        callId: request.callId,
        conversationId: request.conversationId,
        grantKey: request.grantKey,
        tool: request.tool,
        summary: request.summary,
        reason: request.reason,
        surfaceId: request.surfaceId,
        timeoutMs: request.timeoutMs,
        resolve,
        onSettled: (outcome) => {
          if (promptHandle !== undefined && params.onSettledPrompt !== undefined) {
            void params.onSettledPrompt(promptHandle, prompt, outcome).catch((error: unknown) => {
              logError(channel.kind, "could not settle approval prompt", error);
            });
            return;
          }
          const frozen = freezeApprovalPrompt(prompt, outcome);
          void channel.notify(target, frozen).catch((error: unknown) => {
            logError(channel.kind, "could not deliver settled approval", error);
          });
        },
      });
    });
  };
}

/** Optional adapter extension: button-driven approval action with owner verification at call site. */
export type ChannelApprovalAction = {
  kind: ChannelKind;
  action: ApprovalAction;
  query: string;
  senderId: string;
  ownerIds: readonly string[];
  runtime?: { grantSession: (conversationId: number, key: string) => Promise<void> };
};
