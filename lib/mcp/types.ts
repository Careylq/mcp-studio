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
  /**
   * MCP 协议层的工具级错误标记（`CallToolResult.isError`）。
   * 注意：ok 为 true 时也可能 isError 为 true —— 调用本身成功，但工具业务上失败
   * （例如 read_file 读不到文件）。runtime 会把它记成 trace 的 error 事件。
   */
  isError?: boolean;
  latencyMs: number;
};
