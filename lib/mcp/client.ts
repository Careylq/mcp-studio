import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallResult, ServerConfig, ToolInfo } from "./types";

const TIMEOUT_MS = 15000;

function withTimeout<T>(promise: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`超时（${ms}ms）`)), ms),
    ),
  ]);
}

async function withClient<T>(
  config: ServerConfig,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "mcp-studio", version: "0.1.0" });

  const transport =
    config.transport === "http"
      ? new StreamableHTTPClientTransport(new URL(config.url))
      : new StdioClientTransport({
          command: config.command,
          args: config.args,
          cwd: config.cwd,
        });

  await withTimeout(client.connect(transport));

  try {
    return await withTimeout(fn(client));
  } finally {
    await client.close().catch(() => {});
  }
}

export async function listTools(config: ServerConfig): Promise<ToolInfo[]> {
  return withClient(config, async (client) => {
    const result = await client.listTools();
    return result.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }));
  });
}

export async function callTool(
  config: ServerConfig,
  name: string,
  args: Record<string, unknown>,
): Promise<CallResult> {
  const start = Date.now();

  try {
    const result = await withClient(config, (client) =>
      client.callTool({ name, arguments: args }),
    );

    return {
      ok: true,
      content: result.content,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - start,
    };
  }
}
