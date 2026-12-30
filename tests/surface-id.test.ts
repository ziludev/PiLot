import assert from "node:assert/strict";
import { test } from "node:test";
import { makeSurfaceId, parseSurfaceId, parseWebhookSurfaceId, surfaceKind, surfaceKindLabel } from "../src/core/surface-id.ts";

test("surface ids round-trip through the shared namespace table", () => {
  assert.equal(makeSurfaceId("feishu", "oc_123"), "oc_123");
  assert.equal(makeSurfaceId("telegram", "42"), "tg:42");
  assert.equal(makeSurfaceId("webhook", "alerts:abc"), "webhook:alerts:abc");
  assert.deepEqual(parseSurfaceId("oc_123"), { kind: "feishu", rawId: "oc_123" });
  assert.deepEqual(parseSurfaceId("on_456"), { kind: "feishu", rawId: "on_456" });
  assert.deepEqual(parseSurfaceId("tg:42"), { kind: "telegram", rawId: "42" });
  assert.deepEqual(parseSurfaceId("client:7"), { kind: "client", rawId: "7" });
  assert.deepEqual(parseSurfaceId("mystery"), { kind: "other", rawId: "mystery" });
});

test("webhook session ids parse name and session cleanly", () => {
  const surfaceId = makeSurfaceId("webhook", "alerts:session-1");
  assert.equal(surfaceKind(surfaceId), "webhook");
  assert.deepEqual(parseWebhookSurfaceId(surfaceId), { name: "alerts", sessionId: "session-1" });
  assert.equal(parseWebhookSurfaceId("webhook:missing-session"), undefined);
  assert.equal(parseWebhookSurfaceId("tg:42"), undefined);
});

test("labels cover every channel kind and fall back to user request", () => {
  assert.equal(surfaceKindLabel("feishu"), "飞书消息");
  assert.equal(surfaceKindLabel("webhook"), "Webhook 消息");
  assert.equal(surfaceKindLabel("other"), "用户请求");
  assert.equal(surfaceKindLabel(null), "用户请求");
});
