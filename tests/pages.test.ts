import { strict as assert } from "node:assert";
import { test } from "node:test";

import { MAX_LENGTH, PAGE_TTL_MS, answerPage, openPage, pageHtml, routePage, waitFor } from "../src/extensions/pages.ts";

const read = (body: string) => async () => body;

test("a page renders the title, the hint and the token in its own form", () => {
  const request = openPage({ title: "登录 example.com", hint: "需要你的密码", kind: "password" });
  const html = pageHtml(request);
  assert.match(html, /登录 example\.com/);
  assert.match(html, /需要你的密码/);
  assert.match(html, new RegExp(`action="/p/${request.token}"`));
  assert.match(html, /type="password"/);
});

test("what a person types is escaped, not rendered", () => {
  const request = openPage({ title: '<script>alert("x")</script>', hint: "&", kind: "code" });
  const html = pageHtml(request);
  assert.ok(!html.includes("<script>alert"));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&amp;/);
});

test("one answer per link, and the value reaches the one waiter", async () => {
  const request = openPage({ title: "验证码", hint: "手机上收到的 6 位", kind: "code" });
  const pending = waitFor(request.token, 2_000);
  const posted = await routePage("POST", `/p/${request.token}`, read("value=482913"));
  assert.equal(posted?.status, 200);
  assert.equal(await pending, "482913");
  // The link is spent: a second submit is not a second answer.
  assert.equal((await routePage("POST", `/p/${request.token}`, read("value=111111")))?.status, 410);
  assert.deepEqual(answerPage(request.token, "222222"), { status: "gone" });
});

test("an empty submit is refused and the page stays usable", async () => {
  const request = openPage({ title: "验证码", hint: "", kind: "code" });
  assert.equal((await routePage("POST", `/p/${request.token}`, read("value=   ")))?.status, 400);
  assert.equal((await routePage("GET", `/p/${request.token}`, read("")))?.status, 200);
});

test("a link is gone after ten minutes, and an unknown one was never there", async () => {
  const stale = openPage({ title: "过期", hint: "", kind: "code" }, Date.now() - PAGE_TTL_MS - 1);
  assert.equal((await routePage("GET", `/p/${stale.token}`, read("")))?.status, 410);
  assert.equal((await routePage("GET", "/p/does-not-exist", read("")))?.status, 404);
  // Paths that are not pages are somebody else's.
  assert.equal(await routePage("GET", "/api/state", read("")), undefined);
});

test("a long paste is cut instead of kept whole", async () => {
  const request = openPage({ title: "密码", hint: "", kind: "password" });
  const value = "x".repeat(MAX_LENGTH + 500);
  const pending = waitFor(request.token, 2_000);
  await routePage("POST", `/p/${request.token}`, read(`value=${value}`));
  assert.equal((await pending)?.length, MAX_LENGTH);
});

test("aborting a wait removes the page token", async () => {
  const request = openPage({ title: "取消", hint: "", kind: "code" });
  const controller = new AbortController();
  const pending = waitFor(request.token, 10_000, controller.signal);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal((await routePage("GET", `/p/${request.token}`, read("")))?.status, 404);
});

test("an invalid, used or expired POST is rejected before the body is read", async () => {
  let reads = 0;
  const spy = async () => {
    reads += 1;
    return "value=secret";
  };
  assert.equal((await routePage("POST", "/p/not-a-token", spy))?.status, 410);
  const stale = openPage({ title: "过期", hint: "", kind: "code" }, Date.now() - PAGE_TTL_MS - 1);
  assert.equal((await routePage("POST", `/p/${stale.token}`, spy))?.status, 410);
  const used = openPage({ title: "已用", hint: "", kind: "code" });
  answerPage(used.token, "done");
  assert.equal((await routePage("POST", `/p/${used.token}`, spy))?.status, 410);
  assert.equal(reads, 0);
});
