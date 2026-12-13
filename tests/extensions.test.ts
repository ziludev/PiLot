import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { Extension } from "@earendil-works/pi-durable";
import { validateCatalog, type CatalogItem } from "../src/extensions.ts";

function item(file: string, name: string, tools: string[] = []): CatalogItem {
  return { file, extension: { name, tools: tools.map((tool) => ({ name: tool })) } as unknown as Extension };
}

test("a catalog with one name per extension is accepted", () => {
  assert.deepEqual(validateCatalog([item("a.ts", "alpha", ["read"]), item("b.ts", "beta", ["write"])]), []);
});

test("two extensions with the same name are reported with both files", () => {
  const problems = validateCatalog([item("a.ts", "alpha"), item("b.ts", "alpha")]);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "duplicate-name");
  assert.deepEqual(problems[0]?.files, ["a.ts", "b.ts"]);
});

test("one tool claimed by two extensions is reported, because the model and the guard would see different ones", () => {
  const problems = validateCatalog([item("a.ts", "alpha", ["bash"]), item("b.ts", "beta", ["bash"])]);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "duplicate-tool");
  assert.equal(problems[0]?.value, "bash");
});

test("the manifest in extensions.ts is the only place the boot order is written", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/extensions.ts", import.meta.url)), "utf8");
  const entries = source.match(/\{ file: "/g) ?? [];
  assert.ok(entries.length >= 30, `目录只有 ${entries.length} 项，扩展没有被搬进清单？`);
  const harness = readFileSync(fileURLToPath(new URL("../src/harness.ts", import.meta.url)), "utf8");
  const installs = harness.match(/registry\.install\(/g) ?? [];
  assert.deepEqual(installs, [], "harness.ts 还在自己装扩展，清单就不是唯一来源了");
});
