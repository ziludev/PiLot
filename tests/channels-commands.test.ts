import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { dropAllApprovals, registerApproval } from "../src/core/approvals.ts";
import { chatAccess } from "../src/core/access.ts";
import { resetChannelState } from "../src/core/channel.ts";
import { resetTurnQueues, enqueueTurn } from "../src/core/turn-queue.ts";
import { handleSharedCommand, type SharedCommandInput } from "../src/channels/commands.ts";

const context = {} as Context;

function fakeHarness() {
  const store = new Map<string, Record<string, unknown>>();
  type Doc = { definition: { kind: string; initial: () => unknown } };
  const kindOf = (doc: Doc) => doc.definition.kind;
  const harness = {
    snapshot: async (doc: Doc) => structuredClone(store.get(kindOf(doc)) ?? doc.definition.initial()),
    commit: async (body: (tx: unknown) => Promise<unknown>) => {
      const pending = new Map<string, Record<string, unknown>>();
      const open = (doc: Doc) => {
        if (!pending.has(kindOf(doc))) {
          pending.set(kindOf(doc), structuredClone(store.get(kindOf(doc)) ?? doc.definition.initial()) as Record<string, unknown>);
        }
        return pending.get(kindOf(doc)) as Record<string, unknown>;
      };
      const result = await body({ doc: async (doc: never) => open(doc) });
      for (const [kind, doc] of pending) store.set(kind, doc);
      return result;
    },
  };
  // @ts-expect-error test double implements only the harness methods the commands touch
  return harness as Harness;
}

function fakeConversation() {
  const calls: string[] = [];
  const conversation = {
    id: "7",
    abort: async () => { calls.push("abort"); },
    reset: async (handoff: string | undefined) => { calls.push(`reset:${handoff ?? ""}`); },
    submit: async () => ({ status: "accepted", wait: async () => ({ entry: "1", answer: "2", status: "done" }) }),
    compact: async () => undefined,
    agent: async () => ({ model: undefined, thinkingLevel: "off" }),
  };
  // @ts-expect-error test double implements only the conversation methods the commands touch
  return { conversation: conversation as Conversation, calls };
}

function baseInput(text: string, overrides: Partial<SharedCommandInput> = {}): SharedCommandInput {
  const harness = fakeHarness();
  const { conversation, calls } = fakeConversation();
  // @ts-expect-error test double implements only grantSession
  const runtime: SharedCommandInput["runtime"] = { grantSession: async () => {} };
  return {
    runtime,
    harness,
    context,
    channelKind: "webhook",
    surfaceId: "webhook:alerts:s1",
    senderId: "alice",
    isOwner: true,
    ownerName: "Alice",
    conversationId: 7,
    conversation,
    chatType: "p2p",
    text,
    ...overrides,
  };
}

beforeEach(() => {
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
});

afterEach(() => {
  resetTurnQueues();
  dropAllApprovals();
  resetChannelState();
});

test("/help and owner-only guards", async () => {
  const help = await handleSharedCommand(baseInput("/help"));
  assert.equal(help.handled, true);
  assert.match(help.reply ?? "", /\/approve/);
  const denied = await handleSharedCommand(baseInput("/allow", { isOwner: false }));
  assert.equal(denied.handled, true);
  assert.match(denied.reply ?? "", /只有 Alice/);
});

test("/allow and /close update the surface access level", async () => {
  const allowed = baseInput("/allow");
  const result = await handleSharedCommand(allowed);
  assert.match(result.reply ?? "", /已放行/);
  assert.equal((await chatAccess(allowed.harness, context))[allowed.surfaceId], "owner");
  const closed = await handleSharedCommand({ ...allowed, text: "/close" });
  assert.match(closed.reply ?? "", /已关闭/);
  assert.equal((await chatAccess(allowed.harness, context))[allowed.surfaceId], "closed");
});

test("/stop cancels queued turns without aborting the running one", async () => {
  const { conversation, calls } = fakeConversation();
  const input = baseInput("/stop", { conversation });
  const first = enqueueTurn(7);
  const second = enqueueTurn(7);
  const result = await handleSharedCommand(input);
  assert.match(result.reply ?? "", /撤销排队的 1 条/);
  assert.equal(first.cancelled(), false);
  assert.equal(second.cancelled(), true);
  assert.deepEqual(calls, []);
  first.done();
  second.done();
});

test("/stop aborts the running turn when nothing is queued", async () => {
  const { conversation, calls } = fakeConversation();
  const result = await handleSharedCommand(baseInput("/stop", { conversation }));
  assert.match(result.reply ?? "", /已中断当前任务/);
  assert.deepEqual(calls, ["abort"]);
});

test("/new resets the conversation with an optional handoff", async () => {
  const { conversation, calls } = fakeConversation();
  const result = await handleSharedCommand(baseInput("/new 继续上次", { conversation }));
  assert.match(result.reply ?? "", /交接：「继续上次」/);
  assert.deepEqual(calls, ["reset:继续上次"]);
});

test("shared commands accept Slack/Discord mentions and Telegram bot suffixes", async () => {
  const slacked = baseInput("<@U123> /allow@my_bot");
  const allowed = await handleSharedCommand(slacked);
  assert.match(allowed.reply ?? "", /已放行/);
  assert.equal((await chatAccess(slacked.harness, context))[slacked.surfaceId], "owner");
  const help = await handleSharedCommand(baseInput("<@!U456> /help"));
  assert.equal(help.handled, true);
  assert.match(help.reply ?? "", /\/approve/);
});

test("/approve and /deny resolve pending approvals by short id", async () => {
  const decided: unknown[] = [];
  registerApproval({
    callId: "call-12345678",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "ls",
    surfaceId: "webhook:alerts:s1",
    resolve: (decision) => decided.push(decision),
  });
  const approved = await handleSharedCommand(baseInput("/approve 12345678"));
  assert.match(approved.reply ?? "", /已允许 12345678/);
  assert.deepEqual(decided, [{ kind: "approved", by: "webhook:alice", pick: "approve" }]);

  registerApproval({
    callId: "call-abcdef01",
    conversationId: 7,
    tool: "bash",
    reason: "test",
    summary: "rm",
    surfaceId: "webhook:alerts:s1",
    resolve: (decision) => decided.push(decision),
  });
  const denied = await handleSharedCommand(baseInput("/deny abcdef01"));
  assert.match(denied.reply ?? "", /已拒绝 abcdef01/);
  assert.deepEqual(decided[1], { kind: "denied", by: "webhook:alice" });
});
