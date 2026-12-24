import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvalReason, destructiveCommand } from "../src/extensions/approval.ts";

const asks = (command: string): boolean => approvalReason("bash", { command }) !== undefined;

test("deleting scratch files needs no card", () => {
  assert.equal(asks("rm -f /tmp/zz_shot.png"), false);
  assert.equal(asks(`rm -rf ${join(tmpdir(), "agent-test-1234")}`), false);
  // The real path of os.tmpdir() on macOS: /var/folders/… is a symlink to /private/var/folders/….
  assert.equal(asks(`rm -rf /private${tmpdir()}/agent-test-1234`), false);
  assert.equal(asks("cd /tmp && rm -rf stx && mkdir stx"), false);
  assert.equal(asks("mkdir -p /tmp/u86 && cd /tmp/u86 && rm -f *.jpg ids.txt"), false);
});

test("the cleanup line of a mktemp credential never reaches the owner", () => {
  const line =
    'cfg=$(mktemp); chmod 600 "$cfg"; printf \'user = "x"\\n\' > "$cfg"; curl -sS -K "$cfg" https://x; rm -f "$cfg"';
  assert.equal(asks(line), false);
  assert.equal(asks('cfg=$(mktemp)\nrm -f "${cfg}"'), false);
});

test("deleting something the owner could miss still asks", () => {
  for (const command of [
    "rm -rf /etc/nginx",
    "rm -rf ~/Documents",
    "rm -rf $HOME",
    "rm -rf *",
    "cd repo && rm -rf ./*",
    "rm -rf ./dist/*",
    "rm -rf ../sibling",
    "rm -rf /",
    "rm -rf --no-preserve-root /",
    'cfg=$(mktemp); rm -rf /Users/alexwang/work; rm -f "$cfg"',
  ]) {
    assert.equal(asks(command), true, command);
    assert.equal(approvalReason("bash", { command })?.key, "rm", command);
  }
});

test("find -delete is judged by the paths it starts from", () => {
  assert.equal(asks("find . -name '*.log' -delete"), false);
  assert.equal(asks("find /tmp/zz-build -name '*.o' -delete"), false);
  assert.equal(asks("find / -name '*.log' -delete"), true);
  assert.equal(asks("find ~ -name '*.log' -delete"), true);
});

test("one safe deletion does not excuse an unsafe one on the same line", () => {
  assert.equal(asks("rm -f /tmp/a.txt && rm -rf /Users/alexwang/work"), true);
  assert.equal(destructiveCommand("rm -f /tmp/a.txt"), undefined);
});

test("scratch space is writable without a card, the rest of the disk is not", () => {
  assert.equal(approvalReason("write", { path: "/tmp/zz_report.md" }), undefined);
  assert.equal(approvalReason("edit", { path: `${tmpdir()}/notes/a.txt` }), undefined);
  assert.equal(approvalReason("edit", { path: "/etc/hosts" })?.key, "write-outside");
  assert.equal(approvalReason("write", { path: "/Users/alexwang/work/sitin-server/a.ts" })?.key, "write-outside");
});
