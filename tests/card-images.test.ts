import assert from "node:assert/strict";
import { test } from "node:test";
import { card } from "../src/feishu/card-builder.ts";
import { bodyElements, demoteImages } from "../src/feishu/card-markdown.ts";

/**
 * Feishu draws an image in a card only from an uploaded `image_key`. Anything else that looks like
 * a markdown image gets the *whole card* refused — `230099 / 200570 card contains invalid image
 * keys` — and the card keeps whatever it showed before: a finished turn stays at 「处理中」.
 *
 * That is not hypothetical: a `bash` step printing a fetched tweet page put
 * `[![Image 19: @systematicls](https://pbs.twimg.com/profile_images/…_normal.jpg)](https://x.com/…)`
 * into the step panel's preview, and the final patch failed four times.
 */

const PREVIEW =
  "[![Image 19: @systematicls](https://pbs.twimg.com/profile_images/1982988371661336578/abc_normal.jpg)](https://x.com/systematicls)";

const imagesIn = (value: unknown): number => (JSON.stringify(value).match(/!\[/g) ?? []).length;

test("a web image becomes a link; an uploaded image is left alone", () => {
  assert.equal(
    demoteImages("![](https://pbs.twimg.com/a.jpg)"),
    "[图片](https://pbs.twimg.com/a.jpg)",
  );
  assert.equal(
    demoteImages("![头像](https://pbs.twimg.com/a.jpg)"),
    "[头像](https://pbs.twimg.com/a.jpg)",
  );
  assert.equal(demoteImages("![](img_v2_9f8c1d)"), "![](img_v2_9f8c1d)");
});

test("a picture wrapped in its own link keeps the link, not the picture", () => {
  assert.equal(demoteImages(PREVIEW), "[Image 19: @systematicls](https://x.com/systematicls)");
});

test("a fenced block is the tool's own output and is left as printed", () => {
  const fenced = ["```", "![x](https://pbs.twimg.com/a.jpg)", "```"].join("\n");
  assert.equal(demoteImages(fenced), fenced);
});

test("the card body never carries a web image", () => {
  const value = card(`看图：${PREVIEW}`);
  assert.equal(imagesIn(value), 0);
  assert.match(JSON.stringify(value), /x\.com\/systematicls/);
});

test("a step preview that quotes a web image does not poison the card", () => {
  const value = card("答案本身没问题。", undefined, undefined, undefined, {
    steps: [{ name: "bash", ok: true, preview: PREVIEW }],
    seconds: 78,
    costUsd: 0.01,
  });
  assert.equal(imagesIn(value), 0);
  assert.match(JSON.stringify(value), /本轮执行详情/, "the panel is still there");
});

test("the meta line and the prompt excerpt are cleaned too", () => {
  const value = card("正文", `![m](https://pbs.twimg.com/a.jpg)`, undefined, undefined, undefined, {
    prompt: "帮我看看 ![p](https://pbs.twimg.com/b.jpg)",
  });
  assert.equal(imagesIn(value), 0);
});

test("bodyElements is the funnel, so a caller cannot slip an image past it", () => {
  const elements = bodyElements(PREVIEW);
  assert.equal(imagesIn(elements), 0);
});
