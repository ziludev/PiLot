import assert from "node:assert/strict";
import { test } from "node:test";
import { botAddedCard, ownerDmTarget } from "../src/feishu.ts";

// Being added to a group used to reach the bridge as a counter and nothing else, so the owner
// learned about a new group from somebody's message stuck behind "发 /allow" — in that group.
// These cover the card that replaces that, and the address it is sent to.

test("the card names the group, who added the bot and how many people it opens to", () => {
  const { markdown, meta, buttons } = botAddedCard({
    chatId: "oc_group",
    name: "Sitin 值班",
    members: 12,
    inviter: "Alex（`ou_alex`）",
    ownerName: "alex",
  });
  assert.match(markdown, /我被拉进了一个新群/);
  assert.match(markdown, /Sitin 值班/);
  assert.match(markdown, /oc_group/);
  assert.match(markdown, /Alex（`ou_alex`）/);
  assert.match(markdown, /12 人/);
  assert.match(markdown, /只有 alex 能做/);
  assert.equal(meta, "这个群还没开通");
  assert.equal(buttons.length, 2);
});

test("a chat whose name cannot be read says so instead of 'undefined'", () => {
  const { markdown } = botAddedCard({ chatId: "oc_gone", inviter: "?", ownerName: "alex" });
  assert.match(markdown, /读不到/);
  assert.match(markdown, /成员：未知/);
  assert.doesNotMatch(markdown, /undefined/);
});

test("one button opens that very chat, the other answers without changing anything", () => {
  const { buttons } = botAddedCard({ chatId: "oc_3", inviter: "?", ownerName: "alex" });
  assert.deepEqual(
    buttons.map((button) => button.value),
    [
      { kind: "open-chat", chatId: "oc_3" },
      { kind: "ignore" },
    ],
  );
  assert.equal(buttons[0]?.type, "primary");
});

test("the owner's DM is preferred, the open_id stands in until that DM is known", () => {
  assert.deepEqual(ownerDmTarget("oc_dm", ["ou_owner"]), { id: "oc_dm", type: "chat_id" });
  // Day one: no message from the owner yet, but an open_id still reaches their DM.
  assert.deepEqual(ownerDmTarget(undefined, ["ou_owner"]), { id: "ou_owner", type: "open_id" });
  assert.equal(ownerDmTarget(undefined, []), undefined);
  assert.equal(ownerDmTarget("", []), undefined);
});
