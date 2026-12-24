import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { collectSnapshot, evaluateGate, touchedFiles } from "../src/runtime/gate.ts";

/**
 * Subagents write into the configured workspace (`./workspace` by default), and this repository
 * ignores that directory. `git status` inside an ignored directory reports nothing — not the files
 * the stage just wrote — so a stage that did land its design document was failed by the gate with
 * "没有任何 .md 改动（改过：无）". These tests are that run, shrunk.
 */

const dirs: string[] = [];

async function repoIgnoringWorkspace(): Promise<{ root: string; cwd: string }> {
  const root = await mkdtemp(join(tmpdir(), "gate-ignored-"));
  dirs.push(root);
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, ".gitignore"), "workspace/\n");
  await writeFile(join(root, "README.md"), "hello\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  const cwd = join(root, "workspace");
  await mkdir(join(cwd, "docs"), { recursive: true });
  return { root, cwd };
}

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const longDoc = `# 方案\n\n## 目标\nx\n## 非目标\ny\n## 方案\nz\n## 风险\n${"细节。".repeat(200)}\n`;

test("a cwd git ignores is read from the filesystem, not from git status", async () => {
  const { cwd } = await repoIgnoringWorkspace();
  const snapshot = await collectSnapshot(cwd);
  assert.equal(snapshot.mode, "files");
  // True because the tree is a baseline: the gate can still answer "did this stage change anything".
  assert.equal(snapshot.repo, true);
});

test("a document written into the ignored workspace counts as a change", async () => {
  const { cwd } = await repoIgnoringWorkspace();
  const before = await collectSnapshot(cwd);
  await writeFile(join(cwd, "docs", "plan.md"), longDoc);
  const after = await collectSnapshot(cwd);
  const touched = await touchedFiles(cwd, before, after);
  assert.deepEqual(touched, ["docs/plan.md"]);

  const checks = await evaluateGate("feature-design", { cwd, touched, text: "文档在 docs/plan.md", repo: true });
  assert.equal(checks.find((check) => check.name === "设计文档落盘")?.ok, true);
});

test("a stage that writes nothing into the ignored workspace still fails", async () => {
  const { cwd } = await repoIgnoringWorkspace();
  const before = await collectSnapshot(cwd);
  const after = await collectSnapshot(cwd);
  const checks = await evaluateGate("feature-design", {
    cwd,
    touched: await touchedFiles(cwd, before, after),
    text: "设计文档已写好，路径 docs/plan.md",
    repo: true,
  });
  assert.equal(checks.find((check) => check.name === "设计文档落盘")?.ok, false);
  assert.equal(checks.find((check) => check.name === "设计文档落盘")?.hard, true);
});

test("deleting a file counts as a change when git cannot see the directory", async () => {
  const { cwd } = await repoIgnoringWorkspace();
  await writeFile(join(cwd, "notes.md"), "old\n");
  const before = await collectSnapshot(cwd);
  await rm(join(cwd, "notes.md"));
  const after = await collectSnapshot(cwd);
  assert.deepEqual(await touchedFiles(cwd, before, after), ["notes.md"]);
});

test("the walk skips directories no stage delivers into", async () => {
  const { cwd } = await repoIgnoringWorkspace();
  await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
  await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  const snapshot = await collectSnapshot(cwd);
  assert.equal(
    snapshot.dirty.some((file) => file.path.startsWith("node_modules/")),
    false,
  );
});

test("a normal repository keeps using git, so commits still count", async () => {
  const root = await mkdtemp(join(tmpdir(), "gate-plain-"));
  dirs.push(root);
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "README.md"), "hello\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  const snapshot = await collectSnapshot(root);
  assert.equal(snapshot.mode, "git");
  assert.equal(snapshot.head.length > 0, true);
});

test("a repository whose git status fails is read from the filesystem", async () => {
  // A concurrent stage holding `index.lock` makes `git status` fail while HEAD still reads fine.
  // That used to be indistinguishable from "nothing changed" — the message a stage got was that it
  // had changed nothing, which is exactly the wrong thing to tell a stage that had.
  const root = await mkdtemp(join(tmpdir(), "gate-index-"));
  dirs.push(root);
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "README.md"), "hello\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  await writeFile(join(root, ".git", "index"), "not an index\n");
  const before = await collectSnapshot(root);
  assert.equal(before.mode, "files");
  await writeFile(join(root, "docs-plan.md"), "# 方案\n");
  const after = await collectSnapshot(root);
  assert.deepEqual(await touchedFiles(root, before, after), ["docs-plan.md"]);
});

test("a design stage outside any repository steps back instead of failing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-nogit-design-"));
  dirs.push(dir);
  const snapshot = await collectSnapshot(dir);
  assert.equal(snapshot.mode, "none");
  const checks = await evaluateGate("feature-design", { cwd: dir, touched: [], text: "文档在 docs/plan.md", repo: false });
  const landing = checks.find((check) => check.name === "设计文档落盘");
  assert.equal(landing?.ok, true);
  assert.equal(landing?.hard, false);
  assert.match(landing?.detail ?? "", /无法核验/);
});
