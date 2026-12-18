import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

/**
 * `/api/tools/active` feeds the workbench footer's "活跃工具" badge and
 * `durable active`. The wire shape is `{ tools: [...] }` — the frontend reads
 * `tools`, and a mismatch once crashed the whole React tree into a black
 * screen, so the key and the "always an array" promise are pinned here.
 */

/** A port nothing else is holding: config is fixed at import, so it has to be picked first. */
async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
	const { port } = probe.address() as AddressInfo;
	await new Promise<void>((done) => probe.close(() => done()));
	return port;
}

const port = await freePort();
const token = "tools-active-route-test-token";
// Set before the import below: config reads the environment once, at load time.
process.env["AGENT_HTTP_PORT"] = String(port);
process.env["AGENT_HTTP_TOKEN"] = token;

const { startAgentServer } = await import("../src/server/index.ts");

let server: { port: number; close(): Promise<void> };

before(async () => {
	server = await startAgentServer({} as never);
});

after(async () => {
	await server.close();
});

test("the route answers { tools: [] }, never { calls } or a bare list", async () => {
	const res = await fetch(`http://127.0.0.1:${port}/api/tools/active`, {
		headers: { authorization: `Bearer ${token}` },
	});
	assert.equal(res.status, 200);
	const body = (await res.json()) as Record<string, unknown>;

	assert.ok(Array.isArray(body["tools"]), `tools is not an array: ${JSON.stringify(body)}`);
	assert.equal("calls" in body, false, `route leaks a calls key: ${JSON.stringify(body)}`);
});
