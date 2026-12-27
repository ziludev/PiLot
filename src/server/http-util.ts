export type Json = Record<string, unknown>;

import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { config } from "../config.ts";

export function bearer(req: IncomingMessage): string {
  const header = req.headers["authorization"];
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7);
  const alt = req.headers["x-agent-token"];
  return typeof alt === "string" ? alt : "";
}


export function tokenMatches(given: string): boolean {
  const expected = config.http.token;
  if (expected.length === 0) return true;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const reply = (res: ServerResponse, status: number, body: unknown): true => {
  send(res, status, body);
  return true;
};

export const MAX_JSON_BYTES = 8 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "PayloadTooLargeError";
  }
}

/** Allow CORS only for local loopback / file WebView origins, never arbitrary websites. */
export function allowedCorsOrigin(origin: string | undefined): string | undefined {
  if (origin === undefined || origin === "") return undefined;
  if (origin === "null") return "null";
  // The packaged desktop client is a mygo WebView: its page comes from mygo's own scheme, so
  // every call to the loopback bridge is cross-origin. Only a bundled app can claim this origin.
  if (/^mygo:\/\/localhost(:\d+)?$/i.test(origin)) return origin;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return origin;
  return undefined;
}

/** Extracts lowercase hostname from a Host header (handles IPv6 brackets and optional port). */
function hostNameOf(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/@\\]/.test(trimmed)) return undefined;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return undefined;
    const rest = trimmed.slice(end + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) return undefined;
    return trimmed.slice(0, end + 1);
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) return trimmed;
  if (!/^\d+$/.test(trimmed.slice(colon + 1))) return undefined;
  return trimmed.slice(0, colon);
}

/** Extra hostnames explicitly allowed by local server configuration (`AGENT_HTTP_HOST`, `AGENT_PUBLIC_URL`). */
export function configuredExtraHosts(): string[] {
  const extra = [config.http.host];
  if (config.http.publicUrl.length > 0) {
    try {
      extra.push(new URL(config.http.publicUrl).hostname);
    } catch {
      // Ignore malformed optional public URL.
    }
  }
  return extra;
}

/**
 * Prevents DNS rebinding against the local bridge: only loopback hosts (plus an explicitly
 * configured `AGENT_HTTP_HOST` or `AGENT_PUBLIC_URL` hostname) are accepted.
 */
export function isAllowedHost(
  hostHeader: string | undefined,
  extraHosts: readonly string[] = [],
): boolean {
  if (hostHeader === undefined || hostHeader.trim().length === 0) return false;
  const host = hostNameOf(hostHeader);
  if (host === undefined) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1") return true;
  for (const extra of extraHosts) {
    const normalized = hostNameOf(extra);
    if (normalized !== undefined && normalized === host) return true;
  }
  return false;
}

/**
 * Blocks cross-site browser requests (`Sec-Fetch-Site: cross-site`) from web pages opened in a
 * user's browser. Non-browser clients (Go desktop client, curl, feishu-gw) omit `Sec-Fetch-Site`
 * and are unaffected. One-time share pages (`/p/*`, `/v/*`) may opt into allowing top-level GET
 * navigation (`sec-fetch-mode: navigate`) while still blocking cross-site XHR/fetch.
 */
export function isBlockedCrossSite(
  headers: Record<string, string | string[] | undefined>,
  method: string | undefined,
  options: { allowTopLevelNavigate?: boolean } = {},
): boolean {
  const rawSite = headers["sec-fetch-site"];
  const site = (Array.isArray(rawSite) ? rawSite[0] : rawSite)?.trim().toLowerCase();
  if (site !== "cross-site") return false;
  if (options.allowTopLevelNavigate === true) {
    const rawMode = headers["sec-fetch-mode"];
    const mode = (Array.isArray(rawMode) ? rawMode[0] : rawMode)?.trim().toLowerCase();
    const verb = (method ?? "GET").toUpperCase();
    if ((verb === "GET" || verb === "HEAD") && mode === "navigate") return false;
  }
  return true;
}

/**
 * WebSocket upgrade origin guard: native clients omit `Origin` and pass; browsers always send
 * `Origin`, so any non-loopback / non-mygo origin is rejected before upgrade.
 */
export function isAllowedWsOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin === "") return true;
  return allowedCorsOrigin(origin) !== undefined;
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Resolves a requested file inside `root`, rejecting both lexical traversal (`..`) and
 * symlink escapes (`realpath` pointing outside `realpath(root)`).
 */
export async function resolveWorkspaceFile(
  root: string,
  requested: string,
): Promise<{ ok: true; absolute: string; rel: string; size: number } | { ok: false; status: 400 | 404; error: string }> {
  const absolute = isAbsolute(requested) ? requested : resolve(root, requested);
  const rel = relative(root, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, status: 400, error: "path outside workspace" };
  }
  try {
    const info = await stat(absolute);
    if (!info.isFile()) return { ok: false, status: 404, error: "not a file" };
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(absolute)]);
    const realRel = relative(realRoot, realTarget);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return { ok: false, status: 400, error: "path outside workspace" };
    }
    return { ok: true, absolute: realTarget, rel, size: info.size };
  } catch {
    return { ok: false, status: 404, error: "not a file" };
  }
}


/** Plain text of one entry's messages, for search snippets. */
export function entryText(model: unknown): string {
  const messages = Array.isArray(model) ? (model as Array<Record<string, unknown>>) : [];
  const parts: string[] = [];
  for (const message of messages) {
    const content = message["content"];
    if (typeof content === "string") parts.push(content);
    else if (Array.isArray(content)) {
      for (const part of content as Array<Record<string, unknown>>) {
        if (part["type"] === "text" && typeof part["text"] === "string") parts.push(part["text"]);
        else if (part["type"] === "thinking" && typeof part["thinking"] === "string") parts.push(part["thinking"]);
        else if (part["type"] === "toolCall") parts.push(`[${String(part["name"] ?? "tool")}]`);
      }
    }
    if (typeof message["toolName"] === "string") parts.push(`[${message["toolName"]}]`);
  }
  return parts.join("\n");
}

export async function execGit(dir: string, args: string[]): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)("git", ["-C", dir, ...args]);
  return stdout;
}

export async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer);
    total += buf.byteLength;
    if (total > MAX_JSON_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as Json;
  } catch {
    return {};
  }
}

export function conversationIdOf(value: Json): number | undefined {
  const raw = value["conversationId"];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) return Number(raw);
  return undefined;
}

