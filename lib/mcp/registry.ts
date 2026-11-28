import path from "node:path";
import type { ServerConfig } from "./types";

const base =
  process.env.MCP_BASE_URL ??
  (process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : "http://localhost:3000");

const codepilotUrl =
  process.env.CODEPILOT_MCP_URL ?? "http://localhost:3001/api/mcp";

// Vercel 没有子进程，stdio server 只能在本地使用。
const stdioEnabled = !process.env.VERCEL || process.env.ENABLE_STDIO === "1";

export const SERVERS: ServerConfig[] = [
  {
    id: "demo",
    name: "Demo（echo / add）",
    transport: "http",
    url: `${base}/api/mcp/demo`,
  },
  {
    id: "ops",
    name: "Ops（危险工具）",
    transport: "http",
    url: `${base}/api/mcp/ops`,
  },
  {
    id: "codepilot",
    name: "CodePilot（代码检索）",
    transport: "http",
    url: codepilotUrl,
  },
  ...(stdioEnabled
    ? [
        {
          id: "filesystem",
          name: "Filesystem（sandbox）",
          transport: "stdio" as const,
          command: "npx",
          args: [
            "-y",
            "@modelcontextprotocol/server-filesystem",
            path.join(process.cwd(), "sandbox"),
          ],
        },
      ]
    : []),
];

export function getServer(id: string): ServerConfig | undefined {
  return SERVERS.find((s) => s.id === id);
}
