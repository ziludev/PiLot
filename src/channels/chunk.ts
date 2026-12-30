/** Split text into chunks that fit a channel's per-message character limit. */
export function chunkTextByChars(text: string, maxChars: number): string[] {
  if (!Number.isInteger(maxChars) || maxChars <= 0) throw new Error("maxChars must be positive");
  if (text.length === 0) return [""];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    // Never split a UTF-16 surrogate pair in half.
    if (end < text.length && end > start + 1) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/** Split text on UTF-8 byte boundaries (WeCom's 2048-byte UTF-8 limit, not Telegram's 4096-char limit). */
export function chunkTextByBytes(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new Error("maxBytes must be positive");
  if (text.length === 0) return [""];
  const chunks: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (size > maxBytes) throw new Error("a single character exceeds maxBytes");
    if (bytes + size > maxBytes) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** One-line label for card titles and callbacks: collapse whitespace and truncate with an ellipsis. */
export function truncateLabel(text: string, maxChars = 120): string {
  if (!Number.isInteger(maxChars) || maxChars <= 0) throw new Error("maxChars must be positive");
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  if (maxChars === 1) return "…";
  return `${flat.slice(0, maxChars - 1)}…`;
}
