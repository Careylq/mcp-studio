import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";


function createServer() {
  const server = new McpServer({
    name: "mcp-studio-demo",
    version: "1.0.0",
  });

  server.tool(
    "echo",
    "原样返回输入的文本",
    { text: z.string() },
    async ({ text }) => ({
      content: [{ type: "text" as const, text }],
    }),
  );

  server.tool(
    "add",
    "计算两个数字之和",
    { a: z.number(), b: z.number() },
    async ({ a, b }) => ({
      content: [{ type: "text" as const, text: String(a + b) }],
    }),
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
