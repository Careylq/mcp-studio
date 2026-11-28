export type McpTransport = "http" | "stdio";

export type ServerConfig =
  | {
      id: string;
      name: string;
      transport: "http";
      url: string;
    }
  | {
      id: string;
      name: string;
      transport: "stdio";
      command: string;
      args: string[];
      cwd?: string;
    };

export type ToolInfo = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

export type CallResult = {
  ok: boolean;
  content?: unknown;
  error?: string;
  latencyMs: number;
};
