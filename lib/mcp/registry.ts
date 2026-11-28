import path from "node:path";
import type { ServerConfig } from "./types";

const base = process.env.MCP_BASE_URL ?? "http://localhost:3000";
const codepilotUrl =
  process.env.CODEPILOT_MCP_URL ?? "http://localhost:3001/api/mcp";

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
  {
    id: "filesystem",
    name: "Filesystem（sandbox）",
    transport: "stdio",
    command: "npx",
    args: [
      "-y",
      "@modelcontextprotocol/server-filesystem",
      path.join(process.cwd(), "sandbox"),
    ],
  },
];

export function getServer(id: string): ServerConfig | undefined {
  return SERVERS.find((s) => s.id === id);
}
