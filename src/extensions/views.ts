import { randomBytes } from "node:crypto";

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";

import { config, publicBaseUrl } from "../config.ts";
import { idNumber } from "../ids.ts";
import { log } from "../log.ts";

/**
 * Short-lived read-only web views (`/v/:token`) for content too dense for a Feishu card:
 * long markdown reports, multi-file git diffs, and full check/build logs.
 *
 * Mirrors `pages.ts` (`/p/:token`) in security model: a 24-byte random token in the path is the
 * capability credential, so opening the link from Feishu or a phone needs no API bearer token.
 * Stored in a bounded in-memory LRU map rather than Chord docs so large diffs and logs never bloat
 * durable snapshots.
 */

export const VIEW_TTL_MS = 24 * 60 * 60_000;
export const MAX_VIEW_BYTES = 256 * 1024;
export const MAX_VIEW_ENTRIES = 40;

export type ViewKind = "markdown" | "diff" | "log";

export type ViewMeta = {
  repo?: string;
  branch?: string;
  conversationId?: number;
};

export type ViewEntry = {
  token: string;
  title: string;
  kind: ViewKind;
  content: string;
  truncated: boolean;
  meta?: ViewMeta;
  createdAt: number;
  expiresAt: number;
};

const views = new Map<string, ViewEntry>();

export function newViewToken(): string {
  return randomBytes(24).toString("hex");
}

export function viewUrl(token: string): string {
  return `${publicBaseUrl()}/v/${token}`;
}

function normalizeKind(raw: string | undefined): ViewKind {
  if (raw === "diff" || raw === "log") return raw;
  return "markdown";
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function pruneExpired(now: number): void {
  for (const [token, entry] of views) {
    if (now >= entry.expiresAt) views.delete(token);
  }
}

export function openView(
  input: { title: string; kind?: ViewKind; content: string; ttlMs?: number; meta?: ViewMeta },
  now: number = Date.now(),
): ViewEntry {
  pruneExpired(now);
  while (views.size >= MAX_VIEW_ENTRIES) {
    const oldest = views.keys().next().value;
    if (oldest === undefined) break;
    views.delete(oldest);
  }
  const { text, truncated } = truncateUtf8(input.content, MAX_VIEW_BYTES);
  const ttl = input.ttlMs !== undefined && input.ttlMs > 0 ? input.ttlMs : VIEW_TTL_MS;
  const entry: ViewEntry = {
    token: newViewToken(),
    title: input.title.trim() || "详情视图",
    kind: normalizeKind(input.kind),
    content: text,
    truncated,
    ...(input.meta === undefined ? {} : { meta: input.meta }),
    createdAt: now,
    expiresAt: now + ttl,
  };
  views.set(entry.token, entry);
  return entry;
}

export function getView(
  token: string,
  now: number = Date.now(),
): { status: "ok"; entry: ViewEntry } | { status: "gone" } | { status: "expired" } {
  const entry = views.get(token);
  if (entry === undefined) return { status: "gone" };
  if (now >= entry.expiresAt) {
    views.delete(token);
    return { status: "expired" };
  }
  // Touch LRU order.
  views.delete(token);
  views.set(token, entry);
  return { status: "ok", entry };
}

export function clearViews(): void {
  views.clear();
}

/**
 * Publishes a full-text web view when a Feishu reply had to be split across multiple cards,
 * returning the updated card meta line. Skips silently when the HTTP bridge is disabled.
 */
export function attachFullViewMeta(meta: string, title: string, content: string): string {
  if (config.http.port <= 0) return meta;
  const entry = openView({ title, kind: "markdown", content });
  const link = `[📄 网页查看完整内容](${viewUrl(entry.token)})`;
  return meta.trim().length > 0 ? `${meta} · ${link}` : link;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdown(escapedLine: string): string {
  return escapedLine
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function renderMarkdown(src: string): string {
  const lines = src.split("\n");
  const out: string[] = [];
  let inCode = false;
  let inList = false;
  const closeList = (): void => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("```")) {
      closeList();
      if (!inCode) {
        inCode = true;
        out.push("<pre><code>");
      } else {
        inCode = false;
        out.push("</code></pre>");
      }
      continue;
    }
    if (inCode) {
      out.push(`${escapeHtml(rawLine)}\n`);
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      closeList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading !== null) {
      closeList();
      const level = heading[1]!.length;
      out.push(`<h${level}>${renderInlineMarkdown(escapeHtml(heading[2]!))}</h${level}>`);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet !== null) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdown(escapeHtml(bullet[1]!))}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${renderInlineMarkdown(escapeHtml(rawLine))}</p>`);
  }
  closeList();
  if (inCode) out.push("</code></pre>");
  return out.join("\n");
}

function renderDiff(src: string): string {
  const lines = src.split("\n");
  const sections: { header: string; lines: string[] }[] = [];
  let current: { header: string; lines: string[] } | undefined;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      current = { header: line.slice("diff --git ".length), lines: [line] };
      sections.push(current);
      continue;
    }
    if (current === undefined) {
      current = { header: "Diff", lines: [] };
      sections.push(current);
    }
    current.lines.push(line);
  }
  return sections
    .map((section) => {
      const rendered = section.lines
        .map((line) => {
          const esc = escapeHtml(line);
          if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc}</span>`;
          if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc}</span>`;
          if (line.startsWith("@@")) return `<span class="diff-hunk">${esc}</span>`;
          return `<span>${esc}</span>`;
        })
        .join("\n");
      return `<details class="diff-file" open><summary>${escapeHtml(section.header)}</summary><pre class="diff-body">${rendered}</pre></details>`;
    })
    .join("\n");
}

function renderLog(src: string): string {
  const lines = src.split("\n");
  const numbered = lines
    .map((line, i) => `<span class="ln">${String(i + 1).padStart(4, " ")}</span> ${escapeHtml(line)}`)
    .join("\n");
  return `<pre class="log-body">${numbered}</pre>`;
}

export function viewHtml(entry: ViewEntry): string {
  const kindLabel = entry.kind === "diff" ? "Diff" : entry.kind === "log" ? "Log" : "Markdown";
  const metaPills: string[] = [`<span class="pill">${kindLabel}</span>`];
  if (entry.meta?.repo) metaPills.push(`<span class="pill">${escapeHtml(entry.meta.repo)}</span>`);
  if (entry.meta?.branch) metaPills.push(`<span class="pill">${escapeHtml(entry.meta.branch)}</span>`);
  const body =
    entry.kind === "diff"
      ? renderDiff(entry.content)
      : entry.kind === "log"
        ? renderLog(entry.content)
        : renderMarkdown(entry.content);
  const truncBanner = entry.truncated
    ? `<div class="notice">内容超过 ${Math.round(MAX_VIEW_BYTES / 1024)} KB 上限，已截断显示。</div>`
    : "";
  const bottomBtn = entry.kind === "log" ? `<button type="button" id="bottom-btn">跳到底部</button>` : "";
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(entry.title)} · 派多多</title>
<style>
:root{color-scheme:light dark;--bg:#0f1115;--card:#171a21;--border:#272c36;--fg:#e6e8ee;--muted:#9aa3b2;--code:#12151b;--accent:#f28a55;--add-bg:rgba(46,160,67,.18);--add-fg:#7ee787;--del-bg:rgba(248,81,73,.18);--del-fg:#ffa198;--hunk-fg:#79c0ff}
@media (prefers-color-scheme:light){:root{--bg:#f6f7f9;--card:#fff;--border:#e2e6ee;--fg:#1c212b;--muted:#606b7d;--code:#f1f3f7;--accent:#d96c34;--add-bg:#dafbe1;--add-fg:#116329;--del-bg:#ffebe9;--del-fg:#a40e26;--hunk-fg:#0550ae}}
*{box-sizing:border-box}
body{margin:0;padding:20px 16px 48px;background:var(--bg);color:var(--fg);font:15px/1.65 ui-sans-serif,system-ui,-apple-system,"PingFang SC",sans-serif}
.wrap{max-width:960px;margin:0 auto}
header{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:16px}
h1{margin:0;font-size:20px;line-height:1.35}
.meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.pill{font-size:12px;padding:2px 8px;border-radius:999px;background:var(--card);border:1px solid var(--border);color:var(--muted)}
.actions{display:flex;gap:8px}
button{padding:7px 12px;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--fg);font-size:13px;cursor:pointer}
button:hover{border-color:var(--accent)}
main{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px;overflow-x:auto}
main h1,main h2,main h3{margin:18px 0 8px}
main p{margin:0 0 12px}
main ul{margin:0 0 12px;padding-left:22px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:var(--code);padding:2px 5px;border-radius:5px}
pre{margin:0 0 14px;padding:14px;background:var(--code);border-radius:8px;overflow-x:auto;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace}
pre code{background:none;padding:0}
.diff-file{margin-bottom:12px;border:1px solid var(--border);border-radius:8px;overflow:hidden}
.diff-file summary{padding:8px 12px;background:var(--code);font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer}
.diff-body{margin:0;border-radius:0}
.diff-add{display:block;background:var(--add-bg);color:var(--add-fg)}
.diff-del{display:block;background:var(--del-bg);color:var(--del-fg)}
.diff-hunk{display:block;color:var(--hunk-fg)}
.log-body{margin:0}
.ln{color:var(--muted);user-select:none}
.notice{margin-bottom:14px;padding:10px 12px;border-radius:8px;border:1px solid var(--accent);color:var(--accent);font-size:13px}
footer{margin-top:14px;font-size:12px;color:var(--muted)}
</style></head>
<body><div class="wrap">
<header>
  <div><h1>${escapeHtml(entry.title)}</h1><div class="meta">${metaPills.join("")}</div></div>
  <div class="actions">${bottomBtn}<button type="button" id="copy-btn">复制原文</button></div>
</header>
${truncBanner}
<main>${body}</main>
<footer>链接 24 小时内有效 · 仅限当前服务实例访问</footer>
<textarea id="raw" hidden>${escapeHtml(entry.content)}</textarea>
</div>
<script>
const copyBtn = document.getElementById("copy-btn");
if (copyBtn) copyBtn.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(document.getElementById("raw").value); copyBtn.textContent = "已复制"; setTimeout(() => { copyBtn.textContent = "复制原文"; }, 1500); } catch {}
});
const bottomBtn = document.getElementById("bottom-btn");
if (bottomBtn) bottomBtn.addEventListener("click", () => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
</script>
</body></html>`;
}

function goneViewHtml(text: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>派多多</title></head><body style="font:16px/1.7 system-ui,-apple-system,'PingFang SC',sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e6e8ee"><p>${escapeHtml(text)}</p></body></html>`;
}

export function routeView(
  method: string,
  path: string,
  now: number = Date.now(),
): { status: number; type: string; body: string } | undefined {
  if (!path.startsWith("/v/")) return undefined;
  if (method !== "GET" && method !== "HEAD") {
    return { status: 405, type: "text/html; charset=utf-8", body: goneViewHtml("不支持的请求。") };
  }
  const token = path.slice(3).split("?")[0] ?? "";
  const result = getView(token, now);
  if (result.status === "ok") {
    return { status: 200, type: "text/html; charset=utf-8", body: viewHtml(result.entry) };
  }
  if (result.status === "expired") {
    return { status: 410, type: "text/html; charset=utf-8", body: goneViewHtml("链接已过期（24 小时），请让派多多重新生成。") };
  }
  return { status: 404, type: "text/html; charset=utf-8", body: goneViewHtml("视图不存在或已清理。") };
}

const publishView = defineTool({
  name: "publish_view",
  deferred: true,
  description:
    "生成只读网页详情链接（24 小时有效），适合放进飞书回复里的超长报告、多文件 git diff 或完整构建/测试日志。返回 URL，直接贴在回复里给用户点开看。",
  parameters: obj({
    title: str({ description: "页面标题，例如「本次重构 Diff」或「check.sh 失败日志」" }),
    content: str({ description: "要展示的完整正文（Markdown / unified diff / 纯文本日志）" }),
    kind: opt(str({ description: "渲染类型：markdown（默认）、diff 或 log" })),
    repo: opt(str({ description: "可选：所属仓库名" })),
    branch: opt(str({ description: "可选：所属分支名" })),
  }),
  replay: "safe",
  execute: async (args, api) => {
    if (config.http.port <= 0) {
      return { output: [{ type: "text" as const, text: "本地 HTTP 桥已关闭（AGENT_HTTP_PORT=0），无法生成网页链接。" }] };
    }
    const meta: ViewMeta = {
      conversationId: idNumber(api.conversationId),
      ...(args.repo === undefined || args.repo.trim() === "" ? {} : { repo: args.repo.trim() }),
      ...(args.branch === undefined || args.branch.trim() === "" ? {} : { branch: args.branch.trim() }),
    };
    const entry = openView({
      title: args.title,
      kind: normalizeKind(args.kind),
      content: args.content,
      meta,
    });
    const url = viewUrl(entry.token);
    log("views", "view published", { kind: entry.kind, title: entry.title, bytes: Buffer.byteLength(entry.content, "utf8") });
    return {
      output: [
        {
          type: "text" as const,
          text: `已生成只读页面（24 小时有效）：${url}${entry.truncated ? "（内容超过 256KB 已截断）" : ""}`,
        },
      ],
    };
  },
});

export const VIEW_TOOLS = [publishView];

export const viewsExtension = defineExtension({ name: "views", tools: VIEW_TOOLS });
