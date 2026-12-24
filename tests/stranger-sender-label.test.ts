import assert from "node:assert/strict";
import { test } from "node:test";
import { senderLabel } from "../src/feishu/parsing.ts";

/**
 * The owner gets one card when a stranger talks to the bot. An open_id alone tells nobody who
 * that is, so the card shows the contact name — but the lookup needs `contact:user.base:readonly`,
 * and without it the card must still be usable (the id is copyable, the name is not invented).
 */

test("a resolved contact name goes in front of the open_id", () => {
  assert.equal(senderLabel("王志坤", "ou_2d9d2f95e21d09402562e26278ac1ad4"), "王志坤（`ou_2d9d2f95e21d09402562e26278ac1ad4`）");
});

test("without the scope the card falls back to the bare open_id", () => {
  assert.equal(senderLabel(undefined, "ou_2d9d2f95e21d09402562e26278ac1ad4"), "`ou_2d9d2f95e21d09402562e26278ac1ad4`");
  assert.equal(senderLabel("", "ou_2d9d2f95e21d09402562e26278ac1ad4"), "`ou_2d9d2f95e21d09402562e26278ac1ad4`");
});
