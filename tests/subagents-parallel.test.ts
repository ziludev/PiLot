import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureChild } from "../src/extensions/subagents.ts";

test("parallel delegate calls keep one memo entry per child instead of overwriting a shared map", async () => {
  const memo = new Map<string, unknown>();
  let nextId = 100;
  const api = {
    conversationId: 42,
    taskId: 9,
    snapshot: async () => undefined,
    memo: async (...args: unknown[]): Promise<unknown> => {
      const key = String(args[0]);
      if (args.length >= 3) {
        memo.set(key, args[1]);
        return args[1];
      }
      return memo.get(key);
    },
    commit: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const tx = {
        createConversation: async () => ({ id: nextId++ }),
        doc: async () => ({}),
      };
      return fn(tx);
    },
  };
  const keys = ["parallel-0", "parallel-1", "parallel-2"];
  const children = await Promise.all(
    keys.map((key) => ensureChild(api as never, {} as never, key, "reviewer")),
  );
  assert.deepEqual(children.map((id) => Number(id)), [100, 101, 102]);
  for (const key of keys) {
    assert.ok(memo.has(`subagents:children:${key}`), `memo entry for ${key} must survive parallel creation`);
  }
});
