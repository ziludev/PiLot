import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const BLOCK_SIZE = 32;
const CIPHER_ALGORITHM = "aes-256-cbc";
const IV_LENGTH = 16;
const RANDOM_PREFIX_LENGTH = 16;
const MSG_LENGTH_BYTES = 4;

/** WeCom's EncodingAESKey is 43 base64 characters; adding "=" yields 32 key bytes. */
export function deriveWeComAesKey(encodingAesKey: string): Buffer {
  if (encodingAesKey.length !== 43) throw new Error("EncodingAESKey must be 43 characters");
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32) throw new Error("EncodingAESKey must decode to 32 bytes");
  return key;
}

/** PKCS#7 padding with a 32-byte block size (WeCom's variant, not AES's 16-byte block). */
export function pkcs7Pad32(data: Buffer): Buffer {
  const padding = BLOCK_SIZE - (data.length % BLOCK_SIZE);
  return Buffer.concat([data, Buffer.alloc(padding, padding)]);
}

export function pkcs7Unpad32(data: Buffer): Buffer {
  if (data.length === 0 || data.length % BLOCK_SIZE !== 0) {
    throw new Error("invalid PKCS#7-32 padded data length");
  }
  const padding = data[data.length - 1];
  if (padding === undefined || padding < 1 || padding > BLOCK_SIZE) {
    throw new Error("invalid PKCS#7-32 padding value");
  }
  for (let index = data.length - padding; index < data.length; index += 1) {
    if (data[index] !== padding) throw new Error("invalid PKCS#7-32 padding bytes");
  }
  return data.subarray(0, data.length - padding);
}

export function weComSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  const parts = [token, timestamp, nonce, encrypt].sort();
  return createHash("sha1").update(parts.join("")).digest("hex");
}

export function verifyWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
  signature: string,
): boolean {
  if (!/^[0-9a-fA-F]{40}$/.test(signature)) return false;
  const expected = Buffer.from(weComSignature(token, timestamp, nonce, encrypt), "utf8");
  const actual = Buffer.from(signature.toLowerCase(), "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function encryptWeComMessage(
  plain: string,
  aesKey: Buffer,
  corpId: string,
  random: Buffer = randomBytes(RANDOM_PREFIX_LENGTH),
): string {
  if (aesKey.length !== 32) throw new Error("AES key must be 32 bytes");
  if (random.length !== RANDOM_PREFIX_LENGTH) throw new Error("random prefix must be 16 bytes");
  const message = Buffer.from(plain, "utf8");
  const length = Buffer.alloc(MSG_LENGTH_BYTES);
  length.writeUInt32BE(message.length, 0);
  const payload = Buffer.concat([random, length, message, Buffer.from(corpId, "utf8")]);
  const padded = pkcs7Pad32(payload);
  const cipher = createCipheriv(CIPHER_ALGORITHM, aesKey, aesKey.subarray(0, IV_LENGTH));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

export function decryptWeComMessage(encrypted: string, aesKey: Buffer, corpId: string): string {
  if (aesKey.length !== 32) throw new Error("AES key must be 32 bytes");
  const ciphertext = Buffer.from(encrypted, "base64");
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error("invalid encrypted payload length");
  }
  const decipher = createDecipheriv(CIPHER_ALGORITHM, aesKey, aesKey.subarray(0, IV_LENGTH));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const payload = pkcs7Unpad32(padded);
  if (payload.length < RANDOM_PREFIX_LENGTH + MSG_LENGTH_BYTES) {
    throw new Error("decrypted payload is too short");
  }
  const messageLength = payload.readUInt32BE(RANDOM_PREFIX_LENGTH);
  const messageStart = RANDOM_PREFIX_LENGTH + MSG_LENGTH_BYTES;
  const messageEnd = messageStart + messageLength;
  if (messageEnd > payload.length) throw new Error("decrypted message length exceeds payload");
  const message = payload.subarray(messageStart, messageEnd).toString("utf8");
  const receiver = payload.subarray(messageEnd).toString("utf8");
  if (receiver !== corpId) throw new Error("decrypted CorpID does not match");
  return message;
}

export function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function xmlCdata(value: string): string {
  return `<![CDATA[${value.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

export function buildXmlTag(tag: string, value: string, cdata = false): string {
  return `<${tag}>${cdata ? xmlCdata(value) : xmlEscape(value)}</${tag}>`;
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export function extractXmlTag(xml: string, tag: string): string | undefined {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cdataMatch = new RegExp(`<${escapedTag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${escapedTag}>`).exec(xml);
  if (cdataMatch !== null) return cdataMatch[1];
  const plainMatch = new RegExp(`<${escapedTag}>\\s*([\\s\\S]*?)\\s*</${escapedTag}>`).exec(xml);
  return plainMatch === null ? undefined : decodeXmlEntities(plainMatch[1] ?? "");
}

export function buildEncryptedReplyXml(params: {
  encrypt: string;
  signature: string;
  timestamp: string;
  nonce: string;
}): string {
  return [
    "<xml>",
    buildXmlTag("Encrypt", params.encrypt, true),
    buildXmlTag("MsgSignature", params.signature, true),
    buildXmlTag("TimeStamp", params.timestamp),
    buildXmlTag("Nonce", params.nonce, true),
    "</xml>",
  ].join("");
}
