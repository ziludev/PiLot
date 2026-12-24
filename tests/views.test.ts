import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_VIEW_BYTES,
  MAX_VIEW_ENTRIES,
  VIEW_TTL_MS,
  attachFullViewMeta,
  clearViews,
  getView,
  openView,
  routeView,
  viewUrl,
} from "../src/extensions/views.ts";

describe("views (/v/:token read-only detail pages)", () => {
  beforeEach(() => {
    clearViews();
  });

  it("opens, reads, and routes markdown views repeatedly within TTL", () => {
    const now = 1_700_000_000_000;
    const entry = openView(
      {
        title: "重构说明",
        kind: "markdown",
        content: "# 摘要\n\n- 改了 `src/extensions/views.ts`\n- 保留 **安全头**\n\n```ts\nconst x = 1;\n```",
        meta: { repo: "pi-durable-agent", branch: "main" },
      },
      now,
    );

    assert.equal(entry.token.length, 48);
    assert.equal(entry.truncated, false);
    assert.ok(viewUrl(entry.token).endsWith(`/v/${entry.token}`));

    const first = routeView("GET", `/v/${entry.token}`, now + 1000);
    assert.equal(first?.status, 200);
    assert.ok(first?.body.includes("<h1>摘要</h1>"));
    assert.ok(first?.body.includes("<code>src/extensions/views.ts</code>"));
    assert.ok(first?.body.includes("<strong>安全头</strong>"));
    assert.ok(first?.body.includes("pi-durable-agent"));

    // Read-only: second open still succeeds (unlike one-time /p/:token).
    const second = routeView("GET", `/v/${entry.token}`, now + 2000);
    assert.equal(second?.status, 200);

    // Non-GET/HEAD methods rejected; non-/v/ paths ignored.
    assert.equal(routeView("POST", `/v/${entry.token}`, now + 2000)?.status, 405);
    assert.equal(routeView("GET", "/api/health", now + 2000), undefined);
  });

  it("returns 410 after TTL expires and 404 for unknown tokens", () => {
    const now = 1_700_000_000_000;
    const entry = openView({ title: "过期测试", content: "hello" }, now);

    assert.equal(routeView("GET", "/v/nonexistent", now)?.status, 404);
    assert.equal(routeView("GET", `/v/${entry.token}`, now + VIEW_TTL_MS)?.status, 410);
    // Once expired and purged, subsequent lookups return 404.
    assert.equal(getView(entry.token, now + VIEW_TTL_MS + 1).status, "gone");
  });

  it("renders diff and log views with expected markup", () => {
    const diff = openView({
      title: "Patch",
      kind: "diff",
      content: "diff --git a/a.ts b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new",
    });
    const diffRes = routeView("GET", `/v/${diff.token}`);
    assert.equal(diffRes?.status, 200);
    assert.ok(diffRes?.body.includes("diff-file"));
    assert.ok(diffRes?.body.includes("diff-add"));
    assert.ok(diffRes?.body.includes("diff-del"));
    assert.ok(diffRes?.body.includes("diff-hunk"));

    const logEntry = openView({
      title: "check.sh",
      kind: "log",
      content: "line 1\nline 2",
    });
    const logRes = routeView("GET", `/v/${logEntry.token}`);
    assert.equal(logRes?.status, 200);
    assert.ok(logRes?.body.includes("log-body"));
    assert.ok(logRes?.body.includes("bottom-btn"));
  });

  it("escapes HTML in title, content, and metadata to prevent XSS", () => {
    const entry = openView({
      title: "<script>alert(1)</script>",
      kind: "markdown",
      content: "hello <img src=x onerror=alert(2)>",
      meta: { repo: "<b>repo</b>" },
    });
    const res = routeView("GET", `/v/${entry.token}`);
    assert.equal(res?.status, 200);
    assert.ok(!res?.body.includes("<script>alert(1)</script>"));
    assert.ok(!res?.body.includes("<img src=x onerror=alert(2)>"));
    assert.ok(res?.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(res?.body.includes("&lt;b&gt;repo&lt;/b&gt;"));
  });

  it("truncates oversized payloads and evicts LRU entries past MAX_VIEW_ENTRIES", () => {
    const huge = "a".repeat(MAX_VIEW_BYTES + 1024);
    const entry = openView({ title: "Huge", content: huge });
    assert.equal(entry.truncated, true);
    assert.ok(Buffer.byteLength(entry.content, "utf8") <= MAX_VIEW_BYTES);

    clearViews();
    const first = openView({ title: "first", content: "1" }, 1000);
    for (let i = 0; i < MAX_VIEW_ENTRIES; i += 1) {
      openView({ title: `v-${i}`, content: String(i) }, 1000 + i);
    }
    assert.equal(getView(first.token, 2000).status, "gone");
  });

  it("attachFullViewMeta appends a clickable view link while preserving existing meta", () => {
    const withMeta = attachFullViewMeta("改动 2 个文件", "长回复", "full body");
    assert.ok(withMeta.startsWith("改动 2 个文件 · [📄 网页查看完整内容]("));
    assert.ok(withMeta.includes("/v/"));

    const emptyMeta = attachFullViewMeta("", "长回复", "full body");
    assert.ok(emptyMeta.startsWith("[📄 网页查看完整内容]("));
  });
});
