import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnownSecrets, SECRET_MASK, secretsFromText } from "../src/runtime/secrets.ts";

test("secretsFromText ignores naming keys, comments, and short values", () => {
  const values = secretsFromText(`
    # comment
    API_KEY=sk-test-1234567890
    BOT_TOKEN="tok_abcdef123456"
    AGENT_NAME=PiLotAssistant
    DATABASE_URL=https://example.com/db
    SHORT=abc
    REPEATED=aaaaaaaaaaaa
  `);
  assert.deepEqual(values, ["sk-test-1234567890", "tok_abcdef123456"]);
});

test("KnownSecrets masks text, nested objects, and split streaming chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "secrets-test-"));
  try {
    const envPath = join(dir, ".env");
    writeFileSync(envPath, "FEISHU_APP_SECRET=sec_9876543210abcdef\n");

    const secrets = new KnownSecrets(() => [envPath]);
    assert.equal(
      secrets.maskText("token is sec_9876543210abcdef here"),
      `token is ${SECRET_MASK} here`,
    );

    const maskedObj = secrets.maskValue({
      output: [{ type: "text", text: "key=sec_9876543210abcdef" }],
      ok: true,
    });
    assert.equal(maskedObj.output[0]?.text, `key=${SECRET_MASK}`);
    assert.equal(maskedObj.ok, true);

    const chunks: string[] = [];
    const stream = secrets.createStream((c) => chunks.push(c));
    stream.write("prefix sec_9876");
    stream.write("543210abcdef suffix");
    stream.flush();
    assert.equal(chunks.join(""), `prefix ${SECRET_MASK} suffix`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
