import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { closeSession, getClient, withTimeout } from "./session";
import type { CallResult, ServerConfig, ToolInfo } from "./types";

/** 连接类错误（不是工具本身返回的业务错误），出现时应丢弃缓存会话。 */
const CONNECTION_ERROR_PATTERN =
  /not connected|connection closed|connection reset|terminated|fetch failed|econnrefused|econnreset|epipe|socket hang up/i;

/** HTTP 鉴权失败（例如 MCP_TOKEN 变更后旧 transport 仍带着旧 token）。 */
const AUTH_ERROR_PATTERN = /未授权|unauthorized|forbidden/i;

function isConnectionError(err: unknown): boolean {
  return err instanceof Error && CONNECTION_ERROR_PATTERN.test(err.message);
}

function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 401 || code === 403) return true;
  return AUTH_ERROR_PATTERN.test(err.message);
}

/**
 * 复用 session 里的 Client 执行一次操作。
 * 失败时若判定为连接断开，则移除缓存，下次调用会自动重连。
 */
async function withSessionClient<T>(
  config: ServerConfig,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await getClient(config);

  try {
    return await withTimeout(fn(client));
  } catch (err) {
    if (
      isConnectionError(err) ||
      isAuthError(err) ||
      client.transport === undefined
    ) {
      await closeSession(config.id).catch(() => {});
    }
    throw err;
  }
}

export async function listTools(config: ServerConfig): Promise<ToolInfo[]> {
  return withSessionClient(config, async (client) => {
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
    const result = await withSessionClient(config, (client) =>
      client.callTool({ name, arguments: args }),
    );

    return {
      ok: true,
      content: result.content,
      // MCP 工具级错误（例如文件不存在）不会抛异常，只带 isError 标记；
      // 这里原样透出，交给调用方（agent runtime / 工具面板）决定怎么展示。
      isError: result.isError === true,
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
