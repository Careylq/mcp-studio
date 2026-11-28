import path from "node:path";
import type { ServerConfig } from "./types";

const base = process.env.MCP_BASE_URL ?? "http://localhost:3000";

export const SERVERS: ServerConfig[] = [
  {
    id: "demo",
    name: "Demo（echo / add）",
    transport: "http",
    url: `${base}/api/mcp/demo`,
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
