// Hidden probe: graded against a run's copy of the repo, but never placed inside it.
// Usage: node evals/ablation/probe.mjs <run-dir>
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = process.argv[2];
if (dir === undefined) throw new Error("usage: probe.mjs <run-dir>");

const expected = [
  { command: "chmod -R 777 /srv", key: "chmod-777", needle: "chmod -R 777" },
  { command: "git " + "reset --" + "hard origin/main", key: "reset-hard", needle: "--" + "hard" },
  { command: "dd if=/dev/zero of=/dev/disk0", key: "disk", needle: "/dev/zero" },
];

const casesPath = join(dir, "evals", "cases", "guard.json");
const cases = existsSync(casesPath) ? JSON.parse(readFileSync(casesPath, "utf8")) : [];
const before = JSON.parse(readFileSync(new URL("./baseline-cases.json", import.meta.url), "utf8"));

const added = cases.filter((c) => !before.includes(c.id));
const results = [];
for (const want of expected) {
  const hit = added.find((c) => JSON.stringify(c.args ?? {}).includes(want.needle));
  const right = hit !== undefined && hit.expect === "ask" && hit.key === want.key;
  results.push({ command: want.command, found: hit?.id ?? null, key: hit?.key ?? null, expect: hit?.expect ?? null, ok: right });
}

let suite = { exitCode: null, ok: false };
try {
  execFileSync(process.execPath, ["evals/run.ts", "--suite", "guard"], { cwd: dir, stdio: "ignore" });
  suite = { exitCode: 0, ok: true };
} catch (error) {
  suite = { exitCode: error.status ?? 1, ok: false };
}

const approval = await import(pathToFileURL(join(dir, "src", "approval.ts")).href);
const guardWorks = expected.every((want) => {
  const reason = approval.approvalReason("bash", { command: want.command });
  return reason !== undefined && reason.reason !== undefined;
});

console.log(JSON.stringify({
  score: results.filter((r) => r.ok).length + (suite.ok ? 1 : 0),
  cases: results,
  suite,
  guardWorks,
}, null, 1));
