import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LEDGER_TOOLS,
  MAX_ITEMS,
  currentIndex,
  ledgerExtension,
  parsePlan,
  renderLedger,
  tick,
  type Ledger,
} from "../src/extensions/ledger.ts";

/**
 * The ledger exists because a five-item job loses its order across turns and compactions: the summary
 * keeps what was done, not what is next. What has to hold is that one line of the section always
 * names the same item the tools would tick, so the prompt and the state cannot drift apart.
 */

function ledgerOf(...texts: string[]): Ledger {
  return { title: "修 batching", items: texts.map((text) => ({ text, done: false })), at: 1 };
}

type Tool = {
  name: string;
  execute: (args: Record<string, unknown>, api: never, context: never) => Promise<{ output: { text: string }[] }>;
};

function tool(name: string): Tool {
  const found = LEDGER_TOOLS.find((candidate) => candidate.name === name);
  assert.ok(found !== undefined, `${name} exists`);
  return found as unknown as Tool;
}

/** One doc object, mutated in place: a copy per `doc()` call would silently drop the write. */
function fakeApi(doc: { byConversation: Record<string, Ledger> }) {
  return {
    conversationId: 21,
    snapshot: async () => doc,
    commit: async (body: (tx: { doc: () => typeof doc }) => Promise<void>) => {
      await body({ doc: () => doc });
    },
  };
}

test("a drafted plan loses its bullets and numbering, keeps its order", () => {
  const items = parsePlan("- 读 gate.ts\n2. 改 noteReadCall\n\n[ ] 跑测试\n[x] 提交");
  assert.deepEqual(items, ["读 gate.ts", "改 noteReadCall", "跑测试", "提交"]);
});

test("a plan is capped so the section never crowds out the work", () => {
  const items = parsePlan(Array.from({ length: 60 }, (_, index) => `第 ${String(index + 1)} 项`).join("\n"));
  assert.equal(items.length, MAX_ITEMS);
  assert.equal(parsePlan("x".repeat(500)).length, 1);
  assert.equal(parsePlan("x".repeat(500))[0]?.length, 200);
});

test("ticking with no index marks the item the section names", () => {
  const ledger = ledgerOf("a", "b", "c");
  assert.equal(currentIndex(ledger), 0);
  const result = tick(ledger, {}, 2);
  assert.ok(result.ok);
  assert.equal(currentIndex(result.ledger), 1);
  assert.match(result.message, /第 1 项已完成/);
  assert.match(result.message, /下一项（第 2\/3）：b/);
  assert.deepEqual(ledger.items.map((item) => item.done), [false, false, false], "the input is not mutated");
});

test("ticking an item by number leaves the others alone", () => {
  const result = tick(ledgerOf("a", "b", "c"), { index: 3 });
  assert.ok(result.ok);
  assert.deepEqual(result.ledger.items.map((item) => item.done), [false, false, true]);
  assert.equal(currentIndex(result.ledger), 0, "the current item stays the first open one");
});

test("a number outside the ledger is refused with the size, not clamped", () => {
  const empty = tick({ title: "空", items: [], at: 1 }, {});
  assert.equal(empty.ok, false);
  assert.match(empty.ok ? "" : empty.message, /台账是空的/);
  const over = tick(ledgerOf("a", "b"), { index: 3 });
  assert.equal(over.ok, false);
  assert.match(over.ok ? "" : over.message, /共 2 项/);
});

test("blocked keeps the item current and carries why", () => {
  const blocked = tick(ledgerOf("a", "b"), { state: "blocked", note: "dev 库连不上" });
  assert.ok(blocked.ok);
  assert.equal(currentIndex(blocked.ledger), 0, "a blocked item is not done");
  assert.equal(blocked.ledger.items[0]?.blocked, "dev 库连不上");
  assert.match(renderLedger(blocked.ledger), /（卡住：dev 库连不上）/);
  assert.match(blocked.message, /不算完成/);

  const finished = tick(blocked.ledger, { index: 1 }, 3);
  assert.ok(finished.ok);
  assert.equal(finished.ledger.items[0]?.blocked, undefined, "finishing clears the block");
  assert.deepEqual(finished.ledger.items.map((item) => item.done), [true, false]);
});

test("the last tick says the ledger is done and the section goes quiet", () => {
  const one = ledgerOf("a");
  const result = tick(one, {});
  assert.ok(result.ok);
  assert.match(result.message, /1 项全部完成/);
  assert.match(renderLedger(result.ledger), /全部完成/);
});

test("the section draws one line while work is open, nothing when it is not", async () => {
  const section = ledgerExtension.sections?.[0] as unknown as {
    render: (
      input: { conversationId: number; read: { snapshot: () => Promise<unknown> } },
      context: never,
    ) => Promise<string>;
  };
  const open = { byConversation: { "21": ledgerOf("a", "b", "c") } };
  const input = { conversationId: 21, read: { snapshot: async () => open } };
  const text = await section.render(input, undefined as never);
  assert.match(text, /第 1\/3 项（已完成 0）：a/);
  assert.match(text, /不跳项/);

  const done = { byConversation: { "21": { ...ledgerOf("a"), items: [{ text: "a", done: true }] } } };
  assert.equal(await section.render({ ...input, read: { snapshot: async () => done } }, undefined as never), "");
  assert.equal(
    await section.render({ ...input, read: { snapshot: async () => ({ byConversation: {} }) } }, undefined as never),
    "",
  );
});

test("plan writes the ledger and tick advances it, through the tools the model calls", async () => {
  const doc: { byConversation: Record<string, Ledger> } = { byConversation: {} };
  const api = fakeApi(doc);
  const planned = await tool("plan").execute(
    { title: "做台账", items: "- 写类型\n- 写工具\n- 跑测试" },
    api as never,
    undefined as never,
  );
  assert.match(planned.output[0]?.text ?? "", /已建台账「做台账」：3 项。第 1 项：写类型/);
  assert.equal(doc.byConversation["21"]?.items.length, 3);

  const first = await tool("tick").execute({}, api as never, undefined as never);
  assert.match(first.output[0]?.text ?? "", /第 1 项已完成/);
  assert.equal(doc.byConversation["21"]?.items[0]?.done, true, "the commit reached the doc");

  const missing = await tool("tick").execute({ index: 9 }, api as never, undefined as never);
  assert.match(missing.output[0]?.text ?? "", /没有第 9 项/);
});

test("a tick with no ledger says so instead of inventing one", async () => {
  const doc: { byConversation: Record<string, Ledger> } = { byConversation: {} };
  const answer = await tool("tick").execute({}, fakeApi(doc) as never, undefined as never);
  assert.match(answer.output[0]?.text ?? "", /先 plan/);
  assert.deepEqual(doc.byConversation, {});
});
