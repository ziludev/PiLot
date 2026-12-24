import { randomBytes } from "node:crypto";

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";

import { publicBaseUrl } from "../config.ts";
import { notify } from "../core/channel.ts";
import { log, logError } from "../log.ts";
import { getRuntime } from "../runtime-ref.ts";
import { idNumber } from "../ids.ts";

/**
 * A one-time page for the one thing a chat must not carry: a password, a verification code.
 *
 * Feishu keeps every word, and a pasted code sits in the transcript, in the summary and in whatever
 * the model writes next. So the chat gets a link instead: the value is typed into a page served on
 * the loopback address, kept in memory, and handed to the one turn that asked for it. The link is
 * the credential — 24 random bytes, valid ten minutes, gone the moment it is answered — which is
 * also why it does not need the API token.
 */

export const PAGE_TTL_MS = 10 * 60_000;

/** A password is not longer than this; anything past it is a paste of the wrong thing. */
export const MAX_LENGTH = 4_000;

export type PageKind = "code" | "password";

export type PageRequest = {
  token: string;
  title: string;
  hint: string;
  kind: PageKind;
  at: number;
  used: boolean;
  conversationId?: number;
};

const open = new Map<string, PageRequest>();
const waiting = new Map<string, (value: string) => void>();

/** 24 random bytes: guessing one inside its ten minutes is not a threat model worth more words. */
export function newToken(): string {
  return randomBytes(24).toString("hex");
}

/** The address the link points at; uses AGENT_PUBLIC_URL when configured, else the local bridge. */
export function pageUrl(token: string): string {
  return `${publicBaseUrl()}/p/${token}`;
}

/** Register a page and answer its token; the caller waits with `waitFor`. */
export function openPage(
  input: { title: string; hint: string; kind: PageKind; conversationId?: number },
  now: number = Date.now(),
): PageRequest {
  const request: PageRequest = { token: newToken(), ...input, at: now, used: false };
  open.set(request.token, request);
  return request;
}

/** Unexpired one-time pages for the desktop client; never exposes any answered value. */
export function pendingPages(
  conversationId?: number,
  now: number = Date.now(),
): Array<{
  token: string;
  title: string;
  hint: string;
  kind: PageKind;
  conversationId: number | null;
  url: string;
  at: number;
}> {
  for (const [token, request] of open) {
    if (request.used || now - request.at > PAGE_TTL_MS) open.delete(token);
  }
  return [...open.values()]
    .filter((request) => conversationId === undefined || request.conversationId === conversationId)
    .map((request) => ({
      token: request.token,
      title: request.title,
      hint: request.hint,
      kind: request.kind,
      conversationId: request.conversationId ?? null,
      url: pageUrl(request.token),
      at: request.at,
    }));
}

/** The value typed into a page, or why it never arrived. One answer per token, ever. */
export function answerPage(
  token: string,
  value: string,
  now: number = Date.now(),
): { status: "ok"; request: PageRequest } | { status: "gone" | "used" | "empty" } {
  const request = open.get(token);
  if (request === undefined) return { status: "gone" };
  if (request.used) return { status: "used" };
  if (now - request.at > PAGE_TTL_MS) {
    open.delete(token);
    return { status: "gone" };
  }
  const trimmed = value.trim();
  if (trimmed === "") return { status: "empty" };
  request.used = true;
  open.delete(token);
  const resolve = waiting.get(token);
  waiting.delete(token);
  resolve?.(trimmed.slice(0, MAX_LENGTH));
  return { status: "ok", request };
}

/** Wait for the page to be answered; `undefined` when it never was. */
export function waitFor(
  token: string,
  timeoutMs: number = PAGE_TTL_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const finish = (value: string | undefined, cleanupOpen: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      waiting.delete(token);
      if (cleanupOpen) open.delete(token);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined, true);
    const timer = setTimeout(() => finish(undefined, true), timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    waiting.set(token, (value) => finish(value, false));
  });
}

function escape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The form: one field, the reason it is asked for, and nothing else to get wrong. */
export function pageHtml(request: PageRequest, note?: string): string {
  const label = request.kind === "password" ? "密码" : "验证码";
  const type = request.kind === "password" ? "password" : "text";
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(request.title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif;background:#0b0b0c;color:#e8e8ea}
.card{width:min(420px,90vw);padding:28px;border-radius:14px;background:#141416;border:1px solid #26262a}
h1{margin:0 0 6px;font-size:18px;font-weight:600}
p{margin:0 0 18px;color:#9a9aa2;font-size:14px}
input{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:10px;border:1px solid #33333a;background:#0f0f11;color:#e8e8ea;font-size:16px}
button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;background:#e8e8ea;color:#111;font-size:15px;font-weight:600;cursor:pointer}
.note{margin-top:14px;color:#f0a35e;font-size:13px}
@media (prefers-color-scheme:light){body{background:#f6f6f7;color:#1b1b1f}.card{background:#fff;border-color:#e5e5ea}p{color:#6b6b73}input{background:#fafafa;border-color:#d9d9df;color:#1b1b1f}button{background:#1b1b1f;color:#fff}}
</style></head>
<body><div class="card">
<h1>${escape(request.title)}</h1>
<p>${escape(request.hint)}</p>
<form method="post" action="/p/${request.token}">
<input name="value" type="${type}" inputmode="${request.kind === "code" ? "numeric" : "text"}" autocomplete="one-time-code" autofocus required placeholder="${label}">
<button type="submit">提交</button>
</form>
${note === undefined ? "" : `<div class="note">${escape(note)}</div>`}
<p style="margin-top:18px;font-size:12px">只能用一次，10 分钟内有效；提交后这个链接作废。</p>
</div></body></html>`;
}

function readForm(body: string): string {
  const params = new URLSearchParams(body);
  return params.get("value") ?? "";
}

/**
 * The page half of the HTTP server, kept out of it: one function that either answers a page route
 * or says it is not one. `read` is passed in so a test needs no socket.
 */
export async function routePage(
  method: string,
  path: string,
  read: () => Promise<string>,
  now: number = Date.now(),
): Promise<{ status: number; type: string; body: string } | undefined> {
  if (!path.startsWith("/p/")) return undefined;
  const token = path.slice(3).split("?")[0] ?? "";
  const request = open.get(token);
  if (method === "GET") {
    if (request === undefined) return { status: 404, type: "text/html; charset=utf-8", body: goneHtml("链接已失效或已用过。") };
    if (now - request.at > PAGE_TTL_MS) {
      open.delete(token);
      return { status: 410, type: "text/html; charset=utf-8", body: goneHtml("链接过期了，请让派多多再发一次。") };
    }
    return { status: 200, type: "text/html; charset=utf-8", body: pageHtml(request) };
  }
  if (method !== "POST") return { status: 405, type: "text/html; charset=utf-8", body: goneHtml("不支持的请求。") };
  if (request === undefined || request.used || now - request.at > PAGE_TTL_MS) {
    return { status: 410, type: "text/html; charset=utf-8", body: goneHtml("链接已失效或已用过。") };
  }
  const answered = answerPage(token, readForm(await read()), now);
  if (answered.status === "ok") {
    return { status: 200, type: "text/html; charset=utf-8", body: goneHtml("已收到，可以关掉这个页面了。") };
  }
  const why = answered.status === "empty" ? "没填内容。" : "链接已失效或已用过。";
  return { status: answered.status === "empty" ? 400 : 410, type: "text/html; charset=utf-8", body: goneHtml(why) };
}

function goneHtml(text: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>派多多</title></head><body style="font:16px/1.7 system-ui,-apple-system,'PingFang SC',sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0c;color:#e8e8ea"><p>${escape(text)}</p></body></html>`;
}

const askPage = defineTool({
  name: "ask_page",
  deferred: true,
  description:
    "需要密码或验证码时用它：给用户发一个一次性网页链接，让他在页面里填，值只回到你这里、不进聊天记录。回调返回填好的值；**不要把它复述到对话里**，直接用。用户 10 分钟没填则返回超时。",
  parameters: obj({
    title: str({ description: "页面标题，说明在填什么，例如「登录 example.com」" }),
    kind: opt(str({ description: "code（验证码，默认）或 password（密码）" })),
    hint: opt(str({ description: "一句话说明为什么需要它，用户能看懂" })),
  }),
  replay: "safe",
  execute: async (args, api, context: Context) => {
    const runtime = getRuntime();
    if (runtime === undefined) return { output: [{ type: "text" as const, text: "运行时还没就绪，稍后再试" }] };
    const surface = await runtime.surfaceOf(idNumber(api.conversationId)).catch(() => undefined);
    const request = openPage({
      title: args.title,
      hint: args.hint ?? "填好后派多多接着做；这个值不会进聊天记录。",
      kind: args.kind === "password" ? "password" : "code",
      conversationId: idNumber(api.conversationId),
    });
    const url = pageUrl(request.token);
    if (surface !== undefined) {
      await notify(surface, `🔑 ${args.title}\n${url}\n10 分钟内有效，只能填一次。`).catch((error: unknown) => {
        logError("pages", "could not send the page link", error);
      });
    }
    log("pages", "page opened", { kind: request.kind, surface, title: args.title });
    const value = await waitFor(request.token, PAGE_TTL_MS, context.abortSignal);
    return {
      output: [
        {
          type: "text" as const,
          text:
            value === undefined
              ? "页面超时了：用户 10 分钟内没填。问一句，或者再发一个链接。"
              : `已收到（${String(value.length)} 位）：${value}\n（这是用户填的值，直接用，不要复述到聊天里。）`,
        },
      ],
    };
  },
});

export const PAGE_TOOLS = [askPage];

export const pagesExtension = defineExtension({ name: "pages", tools: PAGE_TOOLS });
