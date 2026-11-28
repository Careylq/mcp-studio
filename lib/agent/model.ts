/**
 * 模型调用层：OpenAI 兼容的 `/chat/completions` + MCP 工具 schema 转换。
 *
 * M4 用 OpenAI function calling（DeepSeek 兼容）：
 * - 从 MCP `ToolInfo` 转成 `{ type: "function", function: { name, description, parameters } }`
 * - 模型返回文本和/或 tool_calls；本层只做协议转换，不执行工具
 *
 * 环境变量：
 * - `OPENAI_API_KEY`    必填
 * - `OPENAI_BASE_URL`   默认 https://api.deepseek.com/v1
 * - `MODEL`             默认 deepseek-chat
 */

import type { ToolInfo } from "@/lib/mcp/types";

export const DEFAULT_MODEL = "deepseek-chat";
export const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";

/** 单次模型请求超时（保守 60s，与 MCP 调用超时一致）。 */
export const MODEL_TIMEOUT_MS = 60_000;

/** OpenAI tools 格式里的一个 function tool。 */
export type ModelTool = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

/** OpenAI 返回的 tool_call（已被本层归一化）。 */
export type ModelToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

/** 实际发送给模型的 message 形态（OpenAI chat 格式的子集）。 */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ModelToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type ModelUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type ModelResponse = {
  content: string;
  toolCalls: ModelToolCall[];
  usage: ModelUsage;
  finishReason?: string;
};

type ModelConfig = {
  apiKey: string;
  baseURL: string;
  model: string;
};

/** 工具名需要满足 OpenAI 的 `^[a-zA-Z0-9_-]{1,64}$`，不合法则不入模型工具列表。 */
const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function readConfig(): ModelConfig {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const baseURL = (
    process.env.OPENAI_BASE_URL?.trim() || DEFAULT_BASE_URL
  ).replace(/\/+$/, "");
  const model = process.env.MODEL?.trim() || DEFAULT_MODEL;

  if (!apiKey) {
    throw new Error(
      "缺少 OPENAI_API_KEY：请在 .env.local 配置模型密钥（可参考 CodePilot 的 .env.local）",
    );
  }

  return { apiKey, baseURL, model };
}

/**
 * 拼出 chat completions 地址。
 * 兼容两种 base URL：`https://host/v1` 和已经写到 `/chat/completions` 的写法。
 */
function chatCompletionsUrl(baseURL: string): string {
  if (/\/chat\/completions$/.test(baseURL)) return baseURL;
  return `${baseURL}/chat/completions`;
}

/** 把参数 schema 归一成 OpenAI 能接受的 `{ type: "object", ... }`。 */
function normalizeParameters(
  inputSchema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!inputSchema || typeof inputSchema !== "object") {
    return { type: "object", properties: {} };
  }

  if (inputSchema.type === "object") {
    return { ...inputSchema };
  }

  // 少数 MCP server 会给出没有 type 的 schema，补一层对象外壳。
  return { type: "object", properties: { ...inputSchema } };
}

/**
 * MCP `ToolInfo[]` → OpenAI function tools。
 * 名字不合法或重复的会被跳过（重复时保留第一个，避免模型看到两个同名工具）。
 */
export function toModelTools(tools: ToolInfo[]): ModelTool[] {
  const seen = new Set<string>();
  const result: ModelTool[] = [];

  for (const tool of tools) {
    const name = tool.name?.trim() ?? "";
    if (!VALID_TOOL_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);

    result.push({
      type: "function",
      function: {
        name,
        description: tool.description?.trim() || `MCP 工具：${name}`,
        parameters: normalizeParameters(tool.inputSchema),
      },
    });
  }

  return result;
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 解析模型响应里的 tool_calls；缺 id / 名字时兜底，保证能回填 tool 消息。 */
function normalizeToolCalls(raw: unknown): ModelToolCall[] {
  if (!Array.isArray(raw)) return [];

  const calls: ModelToolCall[] = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const call = item as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const name = typeof call.function?.name === "string" ? call.function.name : "";
    if (!name) return;

    let args: string;
    if (typeof call.function?.arguments === "string") {
      args = call.function.arguments;
    } else if (call.function?.arguments !== undefined) {
      args = JSON.stringify(call.function.arguments);
    } else {
      args = "{}";
    }

    calls.push({
      id: typeof call.id === "string" && call.id ? call.id : `call_${index + 1}`,
      type: "function",
      function: { name, arguments: args },
    });
  });

  return calls;
}

/**
 * 调一次模型（非流式）。
 *
 * 失败时抛 Error，由 runtime 决定怎么记 trace（模型报错 → run error）。
 */
export async function callModel(
  messages: ChatMessage[],
  tools: ModelTool[] = [],
  options: { signal?: AbortSignal } = {},
): Promise<ModelResponse> {
  const config = readConfig();

  const body: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: 0.2,
    stream: false,
  };

  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;

  let response: Response;
  try {
    response = await fetch(chatCompletionsUrl(config.baseURL), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // 超时 / 网络错误：把底层原因带出来，方便 trace 里排查。
    const reason =
      err instanceof Error
        ? err.name === "TimeoutError"
          ? `超时（${MODEL_TIMEOUT_MS}ms）`
          : err.message
        : String(err);
    throw new Error(`模型请求失败：${reason}`);
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 500);
    throw new Error(
      `模型接口报错（HTTP ${response.status}）：${detail || "无响应体"}`,
    );
  }

  let data: {
    choices?: {
      message?: { content?: unknown; tool_calls?: unknown };
      finish_reason?: unknown;
    }[];
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
    };
  };

  try {
    data = (await response.json()) as typeof data;
  } catch {
    throw new Error("模型接口返回的不是合法 JSON");
  }

  const choice = data.choices?.[0];
  const message = choice?.message ?? {};
  const content =
    typeof message.content === "string" ? message.content : "";
  const toolCalls = normalizeToolCalls(message.tool_calls);

  if (!content.trim() && toolCalls.length === 0) {
    throw new Error("模型既没有返回文本，也没有返回工具调用");
  }

  return {
    content,
    toolCalls,
    usage: {
      promptTokens: toNumber(data.usage?.prompt_tokens),
      completionTokens: toNumber(data.usage?.completion_tokens),
      totalTokens: toNumber(data.usage?.total_tokens),
    },
    finishReason:
      typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
  };
}
