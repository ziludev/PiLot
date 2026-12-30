import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildEncryptedReplyXml,
  buildXmlTag,
  decryptWeComMessage,
  deriveWeComAesKey,
  encryptWeComMessage,
  extractXmlTag,
  pkcs7Pad32,
  pkcs7Unpad32,
  verifyWeComSignature,
  weComSignature,
  xmlEscape,
} from "../src/channels/wecom-crypto.ts";

const ENCODING_KEY = Buffer.alloc(32, 7).toString("base64").slice(0, 43);
const AES_KEY = deriveWeComAesKey(ENCODING_KEY);
const CORP_ID = "wxcorp-test";

test("wecom crypto round-trips messages with random prefix and CorpID", () => {
  const plain = "hello 企业微信 <xml> & data";
  const random = Buffer.alloc(16, 3);
  const encrypted = encryptWeComMessage(plain, AES_KEY, CORP_ID, random);
  assert.equal(decryptWeComMessage(encrypted, AES_KEY, CORP_ID), plain);
  assert.notEqual(encryptWeComMessage(plain, AES_KEY, CORP_ID, random), plain);
});

test("wecom PKCS#7-32 padding handles block boundaries", () => {
  for (const length of [0, 1, 31, 32, 33, 63, 64, 65]) {
    const data = Buffer.alloc(length, 1);
    const padded = pkcs7Pad32(data);
    const expectedBlocks = Math.floor(length / 32) + 1;
    assert.equal(padded.length, expectedBlocks * 32);
    assert.equal(padded[padded.length - 1], padded.length - length);
    const unpadded = pkcs7Unpad32(padded);
    assert.deepEqual(unpadded, data);
  }
  assert.throws(() => pkcs7Unpad32(Buffer.alloc(16, 16)), /padded data length/);
  const bad = Buffer.alloc(32, 1);
  bad[31] = 2;
  bad[30] = 1;
  assert.throws(() => pkcs7Unpad32(bad), /padding/);
});

test("wecom encrypt/decrypt remains correct around padding boundaries", () => {
  for (const length of [0, 1, 31, 32, 33, 64, 65]) {
    const plain = "x".repeat(length);
    const encrypted = encryptWeComMessage(plain, AES_KEY, CORP_ID);
    assert.equal(decryptWeComMessage(encrypted, AES_KEY, CORP_ID), plain);
  }
});

test("wecom signature verification rejects tampering and wrong tokens", () => {
  const timestamp = "1700000000";
  const nonce = "nonce-1";
  const encrypt = encryptWeComMessage("echo", AES_KEY, CORP_ID);
  const signature = weComSignature("token-a", timestamp, nonce, encrypt);
  assert.equal(verifyWeComSignature("token-a", timestamp, nonce, encrypt, signature), true);
  assert.equal(verifyWeComSignature("token-a", timestamp, nonce, encrypt, signature.toUpperCase()), true);
  assert.equal(verifyWeComSignature("token-b", timestamp, nonce, encrypt, signature), false);
  assert.equal(verifyWeComSignature("token-a", timestamp, nonce, `${encrypt}AA`, signature), false);
  assert.equal(verifyWeComSignature("token-a", timestamp, nonce, encrypt, "not-a-signature"), false);
  const tampered = signature.endsWith("0") ? `${signature.slice(0, -1)}1` : `${signature.slice(0, -1)}0`;
  assert.equal(verifyWeComSignature("token-a", timestamp, nonce, encrypt, tampered), false);
});

test("wecom decrypt rejects a mismatched CorpID", () => {
  const encrypted = encryptWeComMessage("secret", AES_KEY, "wxcorp-a");
  assert.throws(() => decryptWeComMessage(encrypted, AES_KEY, "wxcorp-b"), /CorpID/);
});

test("wecom XML helpers extract CDATA and plain tags, escape, and build replies", () => {
  const xml = "<xml><FromUserName><![CDATA[alice]]></FromUserName><Content>a &amp; b</Content><TimeStamp>1700000000</TimeStamp></xml>";
  assert.equal(extractXmlTag(xml, "FromUserName"), "alice");
  assert.equal(extractXmlTag(xml, "Content"), "a & b");
  assert.equal(extractXmlTag(xml, "TimeStamp"), "1700000000");
  assert.equal(extractXmlTag(xml, "Missing"), undefined);

  assert.equal(xmlEscape(`<a & "b" 'c'>`), "&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;");
  assert.equal(buildXmlTag("Content", "a & <b>"), "<Content>a &amp; &lt;b&gt;</Content>");
  assert.equal(buildXmlTag("Encrypt", "abc", true), "<Encrypt><![CDATA[abc]]></Encrypt>");

  const reply = buildEncryptedReplyXml({
    encrypt: "cipher-text",
    signature: "sig-123",
    timestamp: "1700000000",
    nonce: "nonce-1",
  });
  assert.equal(extractXmlTag(reply, "Encrypt"), "cipher-text");
  assert.equal(extractXmlTag(reply, "MsgSignature"), "sig-123");
  assert.equal(extractXmlTag(reply, "TimeStamp"), "1700000000");
  assert.equal(extractXmlTag(reply, "Nonce"), "nonce-1");
  assert.match(reply, /^<xml>.*<\/xml>$/);
});
