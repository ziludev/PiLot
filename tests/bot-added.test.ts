import assert from "node:assert/strict";
import { test } from "node:test";
import { card, formMemo } from "../src/feishu/card-builder.ts";
import { botAddedCard, ownerDmTarget } from "../src/feishu/parsing.ts";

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

// The owner asked for the group's memory to be typed right on the card, so opening a group and
// telling the model what the group is for is one gesture instead of "open, then /memo add …".
test("the note box arrives with the buttons, inside a form Feishu will submit", () => {
  const built = card(
    "**我被拉进了一个新群**",
    "这个群还没开通",
    [{ label: "开通这个群", value: { kind: "open-chat", chatId: "oc_1" }, type: "primary" }],
    undefined,
    undefined,
    { memo: { name: "group_memo", placeholder: "群记忆（可选）", maxLength: 200 } },
  ) as { body: { elements: Array<Record<string, unknown>> } };
  const form = built.body.elements.find((element) => element["tag"] === "form");
  assert.ok(form !== undefined, "the buttons must sit in a form, or nothing typed comes back");
  const inner = form["elements"] as Array<Record<string, unknown>>;
  const input = inner.find((element) => element["tag"] === "input");
  assert.deepEqual(
    { name: input?.["name"], max: input?.["max_length"] },
    { name: "group_memo", max: 200 },
  );
  assert.ok(inner.some((element) => element["tag"] === "column_set"), "the buttons stay in the form");
});

test("a card with nothing to type keeps the plain row of buttons", () => {
  const built = card("body", "meta", [{ label: "忽略", value: { kind: "ignore" } }]) as {
    body: { elements: Array<Record<string, unknown>> };
  };
  assert.ok(!built.body.elements.some((element) => element["tag"] === "form"));
});

test("what comes back from the form is trimmed, bounded and never undefined", () => {
  assert.equal(formMemo({ group_memo: "  只讨论 Android 客户端 " }), "只讨论 Android 客户端");
  assert.equal(formMemo(undefined), "");
  assert.equal(formMemo({ group_memo: 42 }), "");
  assert.equal(formMemo({}), "");
  assert.equal(formMemo({ group_memo: "x".repeat(500) }).length, 200);
});

test("the new-group card offers the note box", () => {
  const { memo } = botAddedCard({ chatId: "oc_9", inviter: "?", ownerName: "alex" });
  assert.equal(memo.name, "group_memo");
  assert.match(memo.placeholder, /群记忆/);
});

// Both halves of this were rejected by Feishu at send time (230099): a form whose name repeats a
// field name (ErrCode 11310), and a form with no submit button (ErrCode 300123).
test("the form asks for a submit, and its name is not the field's name", () => {
  const built = card(
    "body",
    "meta",
    [{ label: "开通", value: { kind: "open-chat", chatId: "oc_1" }, type: "primary" }],
    undefined,
    undefined,
    { memo: { name: "group_memo", placeholder: "群记忆", maxLength: 200 } },
  ) as { body: { elements: Array<Record<string, unknown>> } };
  const form = built.body.elements.find((element) => element["tag"] === "form") as Record<string, unknown>;
  const inner = form["elements"] as Array<Record<string, unknown>>;
  const input = inner.find((element) => element["tag"] === "input");
  assert.notEqual(form["name"], input?.["name"], "Feishu: name(group_memo) duplicate");
  const row = inner.find((element) => element["tag"] === "column_set") as Record<string, unknown>;
  const button = ((row["columns"] as Array<Record<string, unknown>>)[0]?.["elements"] as Array<Record<string, unknown>>)[0];
  assert.equal(button?.["form_action_type"], "submit", "without a submit button the form will not render");
  assert.deepEqual(button?.["value"], { kind: "open-chat", chatId: "oc_1" }, "the value still says what was clicked");
  // A submit inside a form comes back as the form's fields: `action.value` is empty there, and
  // `action.name` is the only thing that still names the button pressed.
  assert.equal(button?.["name"], "open-chat_0");
});
