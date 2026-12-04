import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Replacement string written in place of any known secret in tool output and logs. */
export const SECRET_MASK = "[secret]";

/** Minimum length for a value to be masked; shorter strings risk colliding with ordinary prose. */
export const MIN_SECRET_LENGTH = 8;

const MAX_FILE_BYTES = 1_000_000;
const CHECK_INTERVAL_MS = 1_000;

/** Env keys whose values describe or identify resources rather than authenticate. */
const NAMING_KEY =
  /(?:^|_)(?:NAME|USER|USERNAME|LOGIN|EMAIL|URL|URI|HOST|PORT|REGION|DOMAIN|ENDPOINT|DIR|PATH|FILE|(?:CLIENT|APP|ACCOUNT|TENANT|PROJECT|ORG|USER)?_?ID)$/i;

function addCandidate(values: Set<string>, raw: string): void {
  const value = raw.trim();
  if (value.length >= MIN_SECRET_LENGTH && new Set(value).size >= 4) {
    values.add(value);
  }
}

/** Extracts secret-like values from `.env` or plain secret file text. */
export function secretsFromText(text: string): string[] {
  const values = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    const isPaddedBase64 = /^[A-Za-z0-9+/]+={1,2}$/.test(trimmed) && /[a-z]/.test(trimmed) && !trimmed.includes("_");
    if (!match || isPaddedBase64) {
      addCandidate(values, trimmed);
    } else if (!NAMING_KEY.test(match[1]!)) {
      addCandidate(values, match[2]!.replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  return [...values];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandFiles(sources: readonly string[]): string[] {
  const files: string[] = [];
  for (const source of sources) {
    const abs = resolve(source);
    try {
      const st = statSync(abs);
      if (st.isDirectory()) {
        for (const entry of readdirSync(abs, { withFileTypes: true })) {
          if (entry.isFile()) files.push(join(abs, entry.name));
        }
      } else if (st.isFile()) {
        files.push(abs);
      }
    } catch {
      // Missing source file/dir is normal (e.g. optional .secrets folder).
    }
  }
  return files;
}

export interface MaskedStream {
  write(chunk: string): void;
  flush(): void;
}

/**
 * Tracks known secrets from local config/secret files and masks them in text,
 * structured tool outputs, and chunked streams.
 */
export class KnownSecrets {
  readonly #sources: () => readonly string[];
  #lastCheck = -Infinity;
  #cache = new Map<string, { sig: string; values: readonly string[] }>();
  #values: readonly string[] = [];
  #pattern: RegExp | undefined;
  #longest = 0;

  constructor(sources: () => readonly string[]) {
    this.#sources = sources;
  }

  #refresh(now = Date.now()): void {
    if (now - this.#lastCheck < CHECK_INTERVAL_MS) return;
    this.#lastCheck = now;

    const files = expandFiles(this.#sources());
    const nextCache = new Map<string, { sig: string; values: readonly string[] }>();
    let changed = files.length !== this.#cache.size;

    for (const file of files) {
      try {
        const st = statSync(file);
        if (st.size > MAX_FILE_BYTES) continue;
        const sig = `${st.mtimeMs}:${st.size}`;
        const prev = this.#cache.get(file);
        if (prev && prev.sig === sig) {
          nextCache.set(file, prev);
          continue;
        }
        changed = true;
        const content = readFileSync(file, "utf8");
        nextCache.set(file, { sig, values: secretsFromText(content) });
      } catch {
        changed = true;
      }
    }

    if (!changed) return;
    this.#cache = nextCache;

    const merged = new Set<string>();
    for (const entry of nextCache.values()) {
      for (const v of entry.values) merged.add(v);
    }
    const sorted = [...merged].sort((a, b) => b.length - a.length);
    this.#values = sorted;
    this.#longest = sorted[0]?.length ?? 0;
    this.#pattern = sorted.length > 0 ? new RegExp(sorted.map(escapeRegex).join("|"), "g") : undefined;
  }

  /** Masks all known secrets in `text`. */
  maskText(text: string): string {
    this.#refresh();
    if (!this.#pattern || text === "") return text;
    return text.replace(this.#pattern, SECRET_MASK);
  }

  /** Recursively masks strings inside structured tool outputs or log objects. */
  maskValue<T>(value: T): T {
    this.#refresh();
    if (!this.#pattern) return value;
    if (typeof value === "string") return this.maskText(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.maskValue(item)) as T;
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.maskValue(v);
      }
      return out as T;
    }
    return value;
  }

  /**
   * Creates a streaming masker that holds back at most `longest - 1` trailing
   * characters so a secret split across chunk boundaries is still masked.
   */
  createStream(emit: (chunk: string) => void): MaskedStream {
    this.#refresh();
    let pending = "";
    return {
      write: (chunk: string) => {
        if (chunk === "") return;
        this.#refresh();
        if (!this.#pattern || this.#longest <= 1) {
          emit(this.maskText(pending + chunk));
          pending = "";
          return;
        }
        const combined = pending + chunk;
        const safeEnd = Math.max(0, combined.length - (this.#longest - 1));
        if (safeEnd === 0) {
          pending = combined;
          return;
        }
        const masked = this.maskText(combined);
        const hold = Math.min(this.#longest - 1, masked.length);
        const emitEnd = masked.length - hold;
        if (emitEnd > 0) emit(masked.slice(0, emitEnd));
        pending = masked.slice(emitEnd);
      },
      flush: () => {
        if (pending !== "") {
          emit(this.maskText(pending));
          pending = "";
        }
      },
    };
  }
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const knownSecrets = new KnownSecrets(() => [
  resolve(repoRoot, ".env"),
  resolve(repoRoot, ".secrets"),
]);
