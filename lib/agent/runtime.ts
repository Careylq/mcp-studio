/**
 * M5 Agent Runtime：plan → policy → execute（或审批挂起）→ observe → retry。
 *
 * 循环（最多 6 步）：
 *   messages = [system, user(task)]
 *   tools    = 选中 server 的工具 → OpenAI function schema
 *   for step in 1..6:
 *     resp = callModel(messages, tools)
 *     if resp.tool_calls: 逐个执行 → trace tool_call / tool_result|error → 回填 tool 消息
 *     else: trace final → 结束
 *   超过 6 步：trace error → run error
 *
 * M5 在「执行工具前」统一过策略（`lib/policy.ts`）：
 * - allow            → 直接执行
 * - deny             → trace error（“策略拒绝…”），回填错误给模型，继续下一步
 * - require_approval → trace approval_request → SSE approval_required → await promise
 *                      → trace approval_decision → approve 则执行 / deny 则 trace error 后继续
 *
 * 设计约束（见 09-M4-设计.md、11-M5-设计.md）：
 * - 工具执行复用 `lib/mcp/client.ts` 的会话缓存（不重复建连）
 * - M4 的 BLOCKED_TOOL_NAMES 硬黑名单已删除；ops 的 deploy / rollback 改为策略审批
 * - 默认 server：codepilot + demo
 * - 工具失败以 `{ ok:false, error }` 回填，模型可重试
 */

import type { ServerConfig, ToolInfo } from "@/lib/mcp/types";
import { callTool, listTools } from "@/lib/mcp/client";
import { getServer, SERVERS } from "@/lib/mcp/registry";
import { createApproval, ensureApprovalStoreSeeded } from "@/lib/approvals";
import {
  getSkill,
  skillAllowsTool,
  skillServerIds,
  type Skill,
} from "@/lib/skills";
import {
  decide,
  type PolicyDecision,
  type RiskLevel,
} from "@/lib/policy";
import {
  appendEvent,
  finishRun,
  getRun,
  type NewTraceEvent,
  type TraceEvent,
} from "@/lib/trace";
import {
  callModel,
  toModelTools,
  type ChatMessage,
  type ModelTool,
  type ModelToolCall,
} from "./model";

/** 最多 6 步（一次「模型调用 + 工具执行」算一步）。 */
export const MAX_STEPS = 6;

/** 默认 server：codepilot（代码检索）+ demo（安全工具）。 */
export const DEFAULT_SERVER_IDS = ["codepilot", "demo"] as const;

/**
 * @deprecated M5 起工具是否可以执行由 `lib/policy.ts` 决定，运行时不再维护硬黑名单。
 * 这里保留一个空数组只为兼容 M4 的测试文件（`tests/runtime.test.ts` 由 T15 更新），
 * 运行时不读取它；T15 更新测试后应随本常量一起删除。
 */

/** 回填给模型的单次工具结果上限（防止上下文爆炸）。 */
export const TOOL_RESULT_MAX_CHARS = 12_000;

/** trace 里保存的工具结果上限（回放够用，同时控制内存）。 */
export const TRACE_RESULT_MAX_CHARS = 8_000;

const SYSTEM_PROMPT = `你是 MCP Studio 的代码助手 Agent。你可以调用 MCP 工具来完成任务。

工作方式：
1. 需要查代码时优先调用工具，不要凭记忆编造文件内容、行号或符号。
2. 不确定某个符号（函数/变量/组件）在哪定义时，先调用 search_code 搜索。
3. 搜索结果指向文件后，如果任务需要确认实现细节，再调用 read_file 读取该文件的完整内容，不要只凭搜索片段下结论。
4. 工具返回错误（例如超时、未索引）时，阅读错误信息，换参数或换工具再试一次；仍然失败就如实告诉用户。
5. 最多 6 步，请高效使用工具，不要无意义地重复同样的调用。
6. 写文件工具（write_file / edit_file 等）会被策略直接拒绝；deploy / rollback 属于高危操作，调用时会挂起等待人工审批，审批拒绝后不要重复调用同一个工具，应向用户说明被拒绝。
7. 最终回答用中文，必须写明依据：涉及文件时给出文件路径（例如 lib/tools.ts）以及行号/符号；不要编造未验证的内容。`;

/**
 * `approval_required` SSE 事件的 payload（M5 契约）：
 * runtime 在策略判定 require_approval 后通过 `onApprovalRequired` 回调交给 route，
 * route 原样推入 SSE。
 */
export type ApprovalRequiredPayload = {
  approvalId: string;
  runId: string;
  tool: string;
  args: unknown;
  risk: RiskLevel;
  reason: string;
};

/** 一次 run 的输入。 */
export type RunAgentInput = {
  runId: string;
  task: string;
  serverIds: string[];
  /**
   * M6：可选 Skill。传入 id 时 runtime 从 DB 载入；建议 route 预先载入并直接传
   * `skill`（省一次查询，同时提前返回 400）。两者都给时以 `skill` 为准。
   */
  skillId?: string;
  skill?: Skill | null;
  /** 每个新 trace 事件都会回调一次（route 用它写 SSE）。 */
  onEvent?: (event: TraceEvent) => void;
  /**
   * 策略判定为 require_approval 时回调（route 用它推 SSE `approval_required`）。
   * 回调只负责通知，不参与 await；approval 本身由 runtime 等待。
   */
  onApprovalRequired?: (payload: ApprovalRequiredPayload) => void;
};

export type RunAgentResult = {
  status: "done" | "error";
  final: string;
  tokens: number;
  steps: number;
  error?: string;
};

export type NormalizedServerIds = {
  serverIds: string[];
  /** 未注册 / 类型不对的 server id（route 用来返回 400）。 */
  unknown: string[];
  /** 显式传了非数组时的错误信息。 */
  error?: string;
};

/**
 * 校验 `serverIds` 请求参数。
 * - 未传 / null：默认 codepilot + demo
 * - 数组：只保留已注册的 server；出现未注册的 id 时通过 `unknown` 让调用方报 400
 * - 其它类型：返回 error
 */
export function normalizeServerIds(input: unknown): NormalizedServerIds {
  if (input === undefined || input === null) {
    return { serverIds: [...DEFAULT_SERVER_IDS], unknown: [] };
  }

  if (!Array.isArray(input)) {
    return {
      serverIds: [...DEFAULT_SERVER_IDS],
      unknown: [],
      error: "serverIds 必须是字符串数组",
    };
  }

  const unknown: string[] = [];
  const serverIds: string[] = [];

  for (const item of input) {
    if (typeof item !== "string" || !item.trim()) {
      unknown.push(String(item));
      continue;
    }
    const id = item.trim();
    if (!getServer(id)) {
      unknown.push(id);
      continue;
    }
    if (!serverIds.includes(id)) serverIds.push(id);
  }

  if (serverIds.length === 0) {
    return { serverIds: [...DEFAULT_SERVER_IDS], unknown };
  }

  return { serverIds, unknown };
}

/** 已注册 server 的 id 列表（给前端 / 调试用）。 */
export function availableServerIds(): string[] {
  return SERVERS.map((server) => server.id);
}

type ToolEntry = {
  tool: ToolInfo;
  server: ServerConfig;
};

/** 把 MCP 工具结果（content 数组 / 字符串 / 任意 JSON）转成给模型看的文本。 */
function toolContentToText(content: unknown): string {
  if (typeof content === "string") return content;

  if (Array.isArray(content)) {
    const parts = content.flatMap((item) => {
      if (typeof item === "string") return [item];
      if (item && typeof item === "object") {
        const record = item as { type?: unknown; text?: unknown };
        if (record.type === "text" && typeof record.text === "string") {
          return [record.text];
        }
      }
      try {
        return [JSON.stringify(item)];
      } catch {
        return [String(item)];
      }
    });
    return parts.join("\n");
  }

  if (content === undefined || content === null) return "";

  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n（已截断，原始长度 ${text.length} 字符）`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 解析模型给的 arguments 字符串；失败返回 undefined 交给调用处记 error。 */
function parseArguments(raw: string): Record<string, unknown> | undefined {
  const text = raw?.trim() || "{}";
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 合成 plan 文本：模型在调用工具时通常 content 为空，这里给出可读的计划。 */
function planText(step: number, content: string, toolCalls: ModelToolCall[]): string {
  const text = content.trim();
  if (text) return text;

  const names = toolCalls.map((call) => call.function.name).join("、");
  return `第 ${step} 步：调用工具 ${names} 收集信息`;
}

/**
 * M6：拼 system prompt。
 * 普通 run 直接用 SYSTEM_PROMPT；带 Skill 时把 `skill.prompt` 放在最前面作为前缀，
 * 再拼上示例（若有）和默认系统提示（保证工具使用 / 最终回答格式等基础约束仍在）。
 */
function buildSystemPrompt(skill: Skill | null): string {
  if (!skill) return SYSTEM_PROMPT;

  const sections: string[] = [
    `【Skill：${skill.name}】${skill.description ? `\n${skill.description}` : ""}`,
    skill.prompt.trim(),
  ];

  if (skill.examples.length > 0) {
    sections.push(
      [
        "参考示例（输入 → 期望输出）：",
        ...skill.examples.map(
          (example, index) =>
            `${index + 1}. 输入：${example.input}\n   输出：${example.output}`,
        ),
      ].join("\n"),
    );
  }

  sections.push(SYSTEM_PROMPT);
  return sections.join("\n\n");
}

/**
 * M6：在默认策略之上叠加 Skill policy。
 *
 * 优先级：Skill deny > 默认 deny > Skill requireApproval > 默认规则。
 * 即 Skill 只能让工具「更严格」（拒绝 / 加审批），不能降低默认策略。
 */
function decideToolWithSkill(
  toolName: string,
  skill: Skill | null,
): PolicyDecision {
  const base = decide(toolName);
  if (!skill) return base;

  if (skill.policy.deny.includes(toolName)) {
    return {
      action: "deny",
      risk: base.risk === "low" ? "high" : base.risk,
      reason: `Skill「${skill.name}」的 policy.deny 拒绝该工具`,
    };
  }

  if (base.action === "deny") return base;

  if (skill.policy.requireApproval.includes(toolName)) {
    return {
      action: "require_approval",
      risk: "high",
      reason: `Skill「${skill.name}」的 policy.requireApproval 要求人工审批`,
    };
  }

  return base;
}

/**
 * 执行一次完整 run。所有事件实时 append 到 trace 并通过 `onEvent` 推送。
 *
 * 约定：本函数不抛错（除非编程错误）；所有失败都转成 trace error + run error。
 */
export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
  const { runId, task } = input;
  // M6：Skill 可以引用不在 serverIds 里的 server，这里补进本次 run 的 server 列表。
  const serverIds = [...input.serverIds];

  const emit = (event: NewTraceEvent): void => {
    const stored = appendEvent(runId, event);
    if (stored && input.onEvent) {
      try {
        input.onEvent(stored);
      } catch {
        // SSE 端已断开：trace 仍要继续写，忽略推送失败。
      }
    }
  };

  const finishError = (message: string, steps: number): RunAgentResult => {
    const tokens = getRun(runId)?.tokens ?? 0;
    return { status: "error", final: "", tokens, steps, error: message };
  };

  // 0) M6：载入 Skill（route 通常已载入并直接传入，避免重复查库 / 提前 400）。
  let skill: Skill | null = input.skill ?? null;
  if (!skill && input.skillId) {
    try {
      skill = await getSkill(input.skillId);
    } catch (err) {
      const message = `载入 Skill 失败：${errorMessage(err)}`;
      emit({ type: "error", error: message });
      finishRun(runId, { status: "error" });
      return finishError(message, 0);
    }
    if (!skill) {
      const message = `Skill 不存在：${input.skillId}`;
      emit({ type: "error", error: message });
      finishRun(runId, { status: "error" });
      return finishError(message, 0);
    }
  }

  if (skill) {
    for (const serverId of skillServerIds(skill)) {
      if (!serverIds.includes(serverId)) serverIds.push(serverId);
    }
    emit({
      type: "plan",
      text: `已加载 Skill「${skill.name}」：限定 ${skill.tools.length} 个工具，策略 deny=${skill.policy.deny.length} / requireApproval=${skill.policy.requireApproval.length}`,
    });
  }

  // 审批单 id 在进程重启后要从 DB 续号（DB 未配置时立即 resolve）。
  await ensureApprovalStoreSeeded();

  // 1) 收集工具：任一 server 失败只记 error，不影响其它 server。
  const allEntries: ToolEntry[] = [];
  const seenToolNames = new Set<string>();

  for (const serverId of serverIds) {
    const server = getServer(serverId);
    if (!server) {
      emit({ type: "error", error: `server 未注册：${serverId}` });
      continue;
    }

    let tools: ToolInfo[];
    try {
      tools = await listTools(server);
    } catch (err) {
      emit({
        type: "error",
        error: `连接 server ${serverId} 失败：${errorMessage(err)}`,
      });
      continue;
    }

    for (const tool of tools) {
      // M5：不再按硬黑名单过滤工具。ops 的 deploy / rollback 也交给模型，
      // 执行前由 `lib/policy.ts` 判定（require_approval → 人工审批）。
      if (seenToolNames.has(tool.name)) continue;
      seenToolNames.add(tool.name);
      allEntries.push({ tool, server });
    }
  }

  // M6：Skill.tools 限定可用工具；没列出的工具不会出现在 function schema 里，
  // 模型即使硬编造工具名也会在 toolByName 查不到（按「工具未注册」拒绝）。
  // 约定：skill.tools 为空 = 不做工具限制（只靠 prompt / policy 约束）。
  const entries = skill
    ? allEntries.filter((entry) =>
        skillAllowsTool(skill, entry.server.id, entry.tool.name),
      )
    : allEntries;

  if (entries.length === 0) {
    const message =
      skill && allEntries.length > 0
        ? `Skill「${skill.name}」指定的工具当前都不可用：${skill.tools
            .map((tool) => `${tool.server}.${tool.name}`)
            .join("、")}`
        : "没有可用工具：请检查所选 server 是否在线";
    emit({ type: "error", error: message });
    finishRun(runId, { status: "error" });
    return finishError(message, 0);
  }

  const toolByName = new Map<string, ToolEntry>();
  for (const entry of entries) toolByName.set(entry.tool.name, entry);

  const modelTools: ModelTool[] = toModelTools(entries.map((e) => e.tool));

  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(skill) },
    { role: "user", content: task },
  ];

  /**
   * 请求人工审批：创建审批单 → trace approval_request → 回调 route 推 SSE
   * `approval_required` → 挂起等 promise（5 分钟超时自动 deny）→ trace approval_decision。
   *
   * @returns true = 批准执行；false = 拒绝 / 超时。
   */
  const requestApproval = async (
    toolName: string,
    toolArgs: Record<string, unknown>,
    policy: PolicyDecision,
  ): Promise<boolean> => {
    const pending = createApproval({
      runId,
      tool: toolName,
      args: toolArgs,
      risk: policy.risk,
      reason: policy.reason,
    });

    emit({
      type: "approval_request",
      tool: toolName,
      args: toolArgs,
      approvalId: pending.id,
      risk: policy.risk,
      reason: policy.reason,
    });

    if (input.onApprovalRequired) {
      try {
        input.onApprovalRequired({
          approvalId: pending.id,
          runId,
          tool: toolName,
          args: toolArgs,
          risk: policy.risk,
          reason: policy.reason,
        });
      } catch {
        // SSE 端已断开：审批仍可通过 POST /api/approvals/[id] 完成，继续等 promise。
      }
    }

    // 挂起等待人工决定；客户端断开 / 5 分钟超时都会在这里 settle 成 false。
    const approved = await pending.promise;

    emit({
      type: "approval_decision",
      tool: toolName,
      approvalId: pending.id,
      decision: approved ? "approve" : "deny",
    });

    return approved;
  };

  // 2) 主循环：模型 → 策略 → 工具（或审批）→ 观察 → 下一轮。
  for (let step = 1; step <= MAX_STEPS; step += 1) {
    let response;
    try {
      response = await callModel(messages, modelTools);
    } catch (err) {
      const message = `模型调用失败：${errorMessage(err)}`;
      emit({ type: "error", error: message });
      finishRun(runId, { status: "error" });
      return finishError(message, step);
    }

    // 没有工具调用 → 这就是最终答案。
    if (response.toolCalls.length === 0) {
      const final = response.content.trim();
      if (!final) {
        const message = "模型没有返回最终答案";
        emit({ type: "error", error: message });
        finishRun(runId, { status: "error" });
        return finishError(message, step);
      }

      emit({ type: "final", text: final, tokens: response.usage.totalTokens });
      finishRun(runId, { status: "done", final });

      const run = getRun(runId);
      return {
        status: "done",
        final,
        tokens: run?.tokens ?? response.usage.totalTokens,
        steps: step,
      };
    }

    // 记 plan（模型这一步的思考 / 计划），并把 assistant 消息放回上下文。
    emit({
      type: "plan",
      text: planText(step, response.content, response.toolCalls),
      tokens: response.usage.totalTokens,
    });

    messages.push({
      role: "assistant",
      content: response.content.trim() ? response.content : null,
      tool_calls: response.toolCalls,
    });

    for (const call of response.toolCalls) {
      const name = call.function.name;
      const entry = toolByName.get(name);
      const args = parseArguments(call.function.arguments);

      // tool_call 事件的 args 尽量记录模型原意：解析失败时记原始字符串。
      emit({
        type: "tool_call",
        tool: name,
        args: args ?? call.function.arguments,
      });

      let resultText = "";
      let ok = false;
      let latencyMs: number | undefined;
      /** MCP 工具级错误（isError:true）返回的文本；与传输层 failure 分开处理。 */
      let toolErrorText: string | undefined;
      let failure: string | undefined;

      if (!entry) {
        failure = `工具未注册：${name}`;
      } else if (!args) {
        failure = `工具参数不是合法 JSON 对象：${call.function.arguments.slice(0, 200)}`;
      } else {
        // M5：执行前统一过策略 —— allow 直接执行；deny 记 error 后继续；
        // require_approval 挂起等人工决定，批准后才真正调用工具。
        // M6：Skill policy 在默认策略之上叠加（只能更严格）。
        const policy = decideToolWithSkill(name, skill);

        let approved = true;
        if (policy.action === "deny") {
          approved = false;
          failure = `策略拒绝：${policy.reason}`;
        } else if (policy.action === "require_approval") {
          approved = await requestApproval(name, args, policy);
          if (!approved) failure = `已拒绝执行 ${name}`;
        }

        if (approved) {
          try {
            const result = await callTool(entry.server, name, args);
            latencyMs = result.latencyMs;
            if (result.ok) {
              const text = toolContentToText(result.content);
              if (result.isError) {
                // 工具业务失败（例如 read_file 文件不存在）：调用成功但结果标了 isError。
                // 记成 trace error，并把服务端错误文本原样回填给模型，让它换方式重试。
                toolErrorText = text.trim() || `工具 ${name} 返回错误`;
              } else {
                ok = true;
                resultText = text;
              }
            } else {
              failure = result.error ?? "工具调用失败";
            }
          } catch (err) {
            failure = errorMessage(err);
          }
        }
      }

      if (ok) {
        emit({
          type: "tool_result",
          tool: name,
          result: truncate(resultText, TRACE_RESULT_MAX_CHARS),
          latencyMs,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: truncate(resultText, TOOL_RESULT_MAX_CHARS),
        });
      } else if (toolErrorText) {
        // MCP 工具级错误：trace 记 error（带工具名 + 服务端错误文本），
        // 回填 tool 消息时用错误原文（不是 JSON），模型能读懂并继续。
        emit({
          type: "error",
          tool: name,
          error: truncate(toolErrorText, TRACE_RESULT_MAX_CHARS),
          latencyMs,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: truncate(toolErrorText, TOOL_RESULT_MAX_CHARS),
        });
      } else {
        const message = failure ?? "工具调用失败";
        emit({ type: "error", tool: name, error: message, latencyMs });
        // 回填结构化错误，模型可以读错误后换一种方式重试。
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ ok: false, error: message }),
        });
      }
    }
  }

  // 3) 超过 6 步仍未给出 final。
  const message = `超过最大步数（${MAX_STEPS}），未能得出结论`;
  emit({ type: "error", error: message });
  finishRun(runId, { status: "error" });
  return finishError(message, MAX_STEPS);
}
