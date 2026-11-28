import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

/**
 * 常量时间风格的字符串比较，降低通过响应时间猜测 token 的风险。
 * 说明：JS 无法保证严格常量时间，这里避免提前返回，做到「近似」常量时间。
 */
function safeEqual(a: string, b: string): boolean {
  const maxLength = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;

  for (let i = 0; i < maxLength; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }

  return diff === 0;
}

/** MCP_TOKEN 未配置时只警告一次，避免每次请求刷日志。 */
let warnedMissingMcpToken = false;

/**
 * 校验 Bearer token。
 * - 未设置 MCP_TOKEN：放行（本地开发），打印一次警告。
 * - 已设置：要求 `Authorization: Bearer <MCP_TOKEN>`，否则拒绝。
 *
 * ops 暴露 deploy / rollback 等危险工具，不能只依赖 middleware 的
 * `/api/mcp/servers/*` matcher（本路由不在该 matcher 范围内）。
 */
function isAuthorized(req: Request): boolean {
  const token = process.env.MCP_TOKEN;

  if (!token) {
    if (!warnedMissingMcpToken) {
      warnedMissingMcpToken = true;
      console.warn(
        "[mcp-studio] MCP_TOKEN 未设置：/api/mcp/ops 未启用 Bearer 校验（仅限本地开发）。",
      );
    }
    return true;
  }

  const authorization = req.headers.get("authorization")?.trim() ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);

  if (!match) return false;

  return safeEqual(match[1].trim(), token);
}

function unauthorized(): Response {
  return Response.json({ error: "未授权" }, { status: 401 });
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function createServer() {
  const server = new McpServer({
    name: "ops",
    version: "0.1.0",
  });

  server.tool("status", "查看服务状态", {}, async () =>
    text("ok: api / web / db 三个服务运行中（mock）"),
  );

  server.tool(
    "deploy",
    "部署到指定环境（危险操作，生产需要审批）",
    { env: z.enum(["staging", "prod"]), version: z.string() },
    async ({ env, version }) =>
      text(`已部署 ${version} 到 ${env}（mock id: dep_${Date.now()}）`),
  );

  server.tool(
    "rollback",
    "回滚到指定版本（危险操作，生产需要审批）",
    { env: z.enum(["staging", "prod"]), version: z.string() },
    async ({ env, version }) =>
      text(`已将 ${env} 回滚到 ${version}（mock）`),
  );

  return server;
}

async function handle(req: Request) {
  const server = createServer();

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  return transport.handleRequest(req);
}

export async function POST(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  return handle(req);
}

export async function GET(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  return handle(req);
}

export async function DELETE(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  return handle(req);
}
