import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { McpClient, StdioTransport, StreamableHttpTransport, toLlmContent } from "@earendil-works/pi-mcp";
import { log, logError } from "../log.ts";

type McpServerConfig = {
  /** Prepended to every tool name as `mcp__<name>__<tool>`. */
  name: string;
  /** stdio server. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Streamable HTTP server; takes precedence over command. */
  url?: string;
  headers?: Record<string, string>;
  /**
   * Only these tools are exposed, by the names the server reports. Unset exposes all of them.
   * Every exposed tool costs its schema in the request on every turn: playwright ships 25 and
   * ~18KB of JSON, most of it drag-and-drop and file uploads nobody asks for.
   */
  only?: string[];
};

export type McpRuntime = {
  extension: Extension | undefined;
  serverCount: number;
  toolCount: number;
  close(): Promise<void>;
};

type ListedTool = { name: string; description?: string; inputSchema?: object };

/** What a connected server hands back: the live client and the tools it listed. */
export type OpenServer = {
  client: Pick<McpClient, "callTool" | "close">;
  listedTools: ListedTool[];
};

/** Test seam: replaces the real transport + client with a scripted one. */
export type McpConnector = (server: McpServerConfig, workspace: string) => Promise<OpenServer | undefined>;

export type McpConnectDeps = {
  connect?: McpConnector;
  sleep?: (ms: number) => Promise<void>;
};

const MCP_CONNECT_ATTEMPTS = 2;
const MCP_RETRY_MS = 2_000;
/** Initialise/discover bound. The default 30s times out often enough that a retry would double the
 *  boot wait; 15s × 2 attempts keeps the worst case about what one attempt used to cost. */
const MCP_CONNECT_TIMEOUT_MS = 15_000;

async function openServer(server: McpServerConfig, workspace: string): Promise<OpenServer | undefined> {
  const client = new McpClient({
    name: "pilot",
    version: "0.1.0",
    roots: [{ uri: `file://${workspace}`, name: "workspace" }],
    connectTimeoutMs: MCP_CONNECT_TIMEOUT_MS,
  });
  try {
    await client.connect(connectTransport(server, workspace));
    const listed = (await client.listTools()) as unknown as ListedTool[] | { tools?: ListedTool[] };
    // pi-mcp returns the tool array itself; tolerate the spec's { tools } shape too.
    return { client, listedTools: Array.isArray(listed) ? listed : (listed.tools ?? []) };
  } catch (error) {
    logError("mcp", `could not connect ${server.name}`, error);
    await client.close().catch((error: unknown) => { logError("mcp", "could not close client", error); });
    return undefined;
  }
}

function connectTransport(server: McpServerConfig, workspace: string) {
  if (server.url !== undefined) {
    return new StreamableHttpTransport({ url: server.url, headers: server.headers });
  }
  if (server.command === undefined) {
    throw new Error(`mcp server "${server.name}" needs either url or command`);
  }
  return new StdioTransport({
    command: server.command,
    args: server.args ?? [],
    env: { ...process.env, ...server.env } as Record<string, string>,
    cwd: workspace,
  });
}

function toolName(server: string, tool: string): string {
  const safe = `${server}__${tool}`.replace(/[^a-zA-Z0-9_]/g, "_");
  return `mcp__${safe}`.slice(0, 64);
}

/**
 * Connects the configured MCP servers and exposes their tools as durable tool tasks.
 * Tools default to `replay: "unsafe"`: an interrupted call is reported to the model
 * instead of being silently repeated against some external system.
 */
export async function connectMcp(
  configPath: string,
  workspace: string,
  deps: McpConnectDeps = {},
): Promise<McpRuntime> {
  if (!existsSync(configPath)) {
    return { extension: undefined, serverCount: 0, toolCount: 0, close: async () => {} };
  }

  let servers: McpServerConfig[] = [];
  try {
    const parsed = JSON.parse(await readFile(configPath, "utf8")) as
      | { servers?: Record<string, Omit<McpServerConfig, "name">> }
      | McpServerConfig[];
    servers = Array.isArray(parsed)
      ? parsed
      : Object.entries(parsed.servers ?? {}).map(([name, config]) => ({ name, ...config }));
  } catch (error) {
    logError("mcp", `could not read ${configPath}`, error);
    return { extension: undefined, serverCount: 0, toolCount: 0, close: async () => {} };
  }

  const connect = deps.connect ?? ((server: McpServerConfig, ws: string) => openServer(server, ws));
  const wait = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  // All servers connect at once: one slow or hanging server used to hold up the next (boot waited
  // for the sum: a 30s context7 timeout on top of compass's 7s). A failed server gets one more try
  // — a transient "fetch failed" on 12-17 left the process with no compass tools for 90 minutes.
  const opened = await Promise.all(
    servers.map(async (server) => {
      for (let attempt = 1; attempt <= MCP_CONNECT_ATTEMPTS; attempt++) {
        const open = await connect(server, workspace);
        if (open !== undefined) return { server, ...open };
        if (attempt < MCP_CONNECT_ATTEMPTS) {
          log("mcp", `retrying ${server.name}`, { attempt: attempt + 1 });
          await wait(MCP_RETRY_MS);
        }
      }
      return undefined;
    }),
  );

  const clients: Array<{ client: Pick<McpClient, "callTool" | "close">; name: string }> = [];
  const tools: ToolRegistration[] = [];

  // Tool order is part of the prompt: keep the order the config listed the servers in.
  for (const entry of opened) {
    if (entry === undefined) continue;
    const { server, client, listedTools: all } = entry;
    const toolList = server.only === undefined ? all : all.filter((tool) => server.only?.includes(tool.name) === true);
    if (toolList.length < all.length) log("mcp", `skipped ${all.length - toolList.length} tools from ${server.name}`);
    for (const tool of toolList) {
      const name = toolName(server.name, tool.name);
      tools.push(
        defineTool({
          name,
          description: `[${server.name}] ${tool.description ?? tool.name}`,
          // MCP schemas are plain JSON Schema; the harness validates against them as-is.
          parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as object,
          execute: async (args) => {
            try {
              const result = await client.callTool(tool.name, args as Record<string, unknown>);
              return {
                output: toLlmContent(result) as never,
                isError: result.isError === true ? true : undefined,
                details: { server: server.name, tool: tool.name } as never,
              };
            } catch (error) {
              return {
                output: [{ type: "text" as const, text: `MCP 调用失败：${(error as Error).message}` }],
                isError: true,
              };
            }
          },
        }),
      );
    }
    clients.push({ client, name: server.name });
    log("mcp", `connected ${server.name}`, { tools: toolList.length });
  }

  if (tools.length === 0) {
    return { extension: undefined, serverCount: clients.length, toolCount: 0, close: async () => {
      for (const { client } of clients) await client.close().catch((error: unknown) => { logError("mcp", "could not close client", error); });
    } };
  }

  return {
    extension: defineExtension({ name: "mcp", tools }),
    serverCount: clients.length,
    toolCount: tools.length,
    close: async () => {
      for (const { client } of clients) await client.close().catch((error: unknown) => { logError("mcp", "could not close client", error); });
    },
  };
}
