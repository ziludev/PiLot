import assert from "node:assert/strict";
import { test } from "node:test";
import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";

// The agent answers Feishu, writes the card and writes its heartbeat from the same event loop the
// script would run on. A script that computes without ever awaiting a tool must not stop any of it:
// the deadline has to fire and the process has to stay alive afterwards.
test("a spinning script is stopped without blocking the main thread", async () => {
	const sandbox = new CodemodeSandbox({ wasm: loadQuickJSWasm() });
	let ticks = 0;
	const timer = setInterval(() => {
		ticks += 1;
	}, 20);
	let result;
	try {
		result = await sandbox.execute("while (true) {}", { timeoutMs: 300 });
	} finally {
		clearInterval(timer);
		await sandbox.close();
	}
	assert.equal(result.ok, false);
	assert.equal(result.ok === false && result.error.kind, "timeout");
	assert.ok(ticks >= 3, `the main loop must keep running, saw ${ticks} ticks`);
});

test("the sandbox still runs a script normally", async () => {
	const sandbox = new CodemodeSandbox({ wasm: loadQuickJSWasm() });
	try {
		const result = await sandbox.execute("return 1 + 1", { timeoutMs: 5_000 });
		assert.equal(result.ok, true);
		assert.equal(result.ok === true && result.value, 2);
	} finally {
		await sandbox.close();
	}
});
