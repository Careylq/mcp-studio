import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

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
  return handle(req);
}

export async function GET(req: Request) {
  return handle(req);
}

export async function DELETE(req: Request) {
  return handle(req);
}
