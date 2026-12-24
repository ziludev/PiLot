import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectMcp, type OpenServer } from "../src/extensions/mcp.ts";

/**
 * Boot connects every MCP server at once (a hanging context7 used to add its 30s on top of
 * compass's 7s) and gives a failed server one more attempt: on 12-17 15:07 a transient
 * "fetch failed" on compass + a context7 timeout left the process with no compass tools for
 * 90 minutes because nothing was retried.
 */
function fakeOpen(tools: string[]): OpenServer {
  return {
    client: {
      callTool: async () => ({ content: [] }) as never,
      close: async () => {},
    },
    listedTools: tools.map((name) => ({
      name,
      description: `${name} tool`,
      inputSchema: { type: "object", properties: {} },
    })),
  };
}

async function writeConfig(servers: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mcp-test-"));
  const path = join(dir, "mcp.json");
  await writeFile(path, JSON.stringify({ servers }));
  return path;
}

test("servers connect in parallel and a failed one gets a second attempt", async () => {
  const configPath = await writeConfig({ compass: { url: "http://compass" }, context7: { command: "npx" } });
  const attempts: Record<string, number> = {};
  let inFlight = 0;
  let peakInFlight = 0;
  const sleeps: number[] = [];
  const mcp = await connectMcp(configPath, "/tmp/ws", {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    connect: async (server) => {
      attempts[server.name] = (attempts[server.name] ?? 0) + 1;
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      if (server.name === "compass" && attempts[server.name] === 1) return undefined;
      return fakeOpen([`${server.name}_tool`]);
    },
  });
  assert.equal(peakInFlight, 2, "both servers must be connecting at the same time");
  assert.deepEqual(attempts, { compass: 2, context7: 1 });
  assert.deepEqual(sleeps, [2000], "the retry waits 2s before the second attempt");
  assert.equal(mcp.serverCount, 2);
  assert.equal(mcp.toolCount, 2);
  await mcp.close();
});

test("a server that fails twice is left out while the other's tools are kept", async () => {
  const configPath = await writeConfig({ broken: { url: "http://broken" }, compass: { url: "http://compass" } });
  const attempts: Record<string, number> = {};
  const mcp = await connectMcp(configPath, "/tmp/ws", {
    sleep: async () => {},
    connect: async (server) => {
      attempts[server.name] = (attempts[server.name] ?? 0) + 1;
      return server.name === "broken" ? undefined : fakeOpen(["one", "two"]);
    },
  });
  assert.deepEqual(attempts, { broken: 2, compass: 1 });
  assert.equal(mcp.serverCount, 1);
  assert.equal(mcp.toolCount, 2);
  await mcp.close();
});
