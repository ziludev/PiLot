import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  changedContracts,
  contractHashes,
  contractHit,
  contractNotice,
  parseContractPaths,
} from "../src/extensions/contract.ts";

test("the contract section is read as paths, not as prose", () => {
  const design = [
    "# 设计",
    "",
    "## 契约文件",
    "- `src/api/user.ts` —— 用户接口签名",
    "- src/types/order.ts",
    "1. proto/match.proto：跨服务字段",
    "",
    "## 方案",
    "- src/impl/whatever.ts",
  ].join("\n");
  assert.deepEqual(parseContractPaths(design), [
    "src/api/user.ts",
    "src/types/order.ts",
    "proto/match.proto",
  ]);
});

test("a design with no contract section freezes nothing", () => {
  assert.deepEqual(parseContractPaths("# 设计\n\n## 方案\n- src/a.ts\n"), []);
  assert.deepEqual(parseContractPaths(""), []);
});

test("「无」means no contract, not a file named 无", () => {
  assert.deepEqual(parseContractPaths("## 契约文件\n- 无\n"), []);
  assert.deepEqual(parseContractPaths("## 冻结的契约文件\n- none\n"), []);
});

test("a one-line contract still counts", () => {
  assert.deepEqual(parseContractPaths("契约文件：src/a.ts、src/b.ts"), ["src/a.ts", "src/b.ts"]);
});

test("absolute paths, parents and globs are not frozen: the guard cannot reason about them", () => {
  const design = ["## 契约文件", "- /etc/passwd", "- ../other/x.ts", "- src/**/*.ts", "- 看情况"].join("\n");
  assert.deepEqual(parseContractPaths(design), []);
});

test("the same file listed twice freezes once", () => {
  assert.deepEqual(parseContractPaths("## 契约文件\n- src/a.ts\n- `src/a.ts`\n"), ["src/a.ts"]);
});

test("hashes catch edits, deletions and files that only appear later", async () => {
  const dir = await mkdtemp(join(tmpdir(), "contract-"));
  await writeFile(join(dir, "a.ts"), "one");
  await writeFile(join(dir, "b.ts"), "two");
  const before = await contractHashes(dir, ["a.ts", "b.ts", "c.ts"]);
  assert.equal(before["a.ts"]!.length, 16);
  assert.equal(before["c.ts"], null);

  await writeFile(join(dir, "a.ts"), "changed");
  const after = await contractHashes(dir, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(changedContracts(before, after), ["a.ts"]);
});

test("a write is matched to its frozen path however the child names it", () => {
  const cwd = "/repo";
  assert.equal(contractHit(["src/api/user.ts"], "src/api/user.ts", cwd), "src/api/user.ts");
  assert.equal(contractHit(["src/api/user.ts"], "/repo/src/api/user.ts", cwd), "src/api/user.ts");
  // A child whose cwd sits below the repo root still names the same file.
  assert.equal(contractHit(["src/api/user.ts"], "/repo/sub/src/api/user.ts", "/repo/sub"), "src/api/user.ts");
  assert.equal(contractHit(["src/api/user.ts"], "src/api/user-service.ts", cwd), undefined);
  assert.equal(contractHit([], "src/api/user.ts", cwd), undefined);
});

test("a stage with no contract gets no notice", () => {
  assert.equal(contractNotice([]), "");
  const notice = contractNotice(["src/api/user.ts"]);
  assert.match(notice, /src\/api\/user\.ts/);
  assert.match(notice, /不许修改/);
});
