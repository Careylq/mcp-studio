/**
 * M7 Tool-use 评测指标（纯函数，无 IO）。
 *
 * 契约见 `09-项目二-MCP-Studio/15-M7-设计.md`：
 * - `evaluateTask(task, events, final, tokens, latencyMs)`
 *   → `{ toolHit, argsHit, approvalHit, success }`
 * - `summarize(results)`
 *   → selectionAccuracy / paramAccuracy / successRate / approvalAccuracy /
 *     avgTokens / avgLatencyMs / p95
 *
 * 设计约束：
 * - 本模块只做计算，不读文件、不连数据库、不调模型，便于单测（T25）。
 * - 工具选择只要求「期望工具至少被调用一次」，不要求顺序 / 次数。
 * - 参数比对只比对 `expectedArgs` 里列出的 key（部分匹配），值用深比较。
 * - 模型非确定性：错误/审批期望按「是否要求」处理（expectError=true 时必须出现
 *   error 事件；false 时不要求，也不禁止可恢复的中间错误）。
 */

import type { TraceEvent } from "@/lib/trace";

/** 评测任务类型（与 eval/tool-use.json 的 `type` 一致）。 */
export const EVAL_TASK_TYPES = ["single", "multi", "error", "approval"] as const;

export type EvalTaskType = (typeof EVAL_TASK_TYPES)[number];

/** 审批期望：批准 / 拒绝；`null` 表示该任务不应触发审批。 */
export type EvalApproval = "approve" | "deny";

/** 一条评测任务（eval/tool-use.json 的元素）。 */
export type EvalTask = {
  id: string;
  type: EvalTaskType;
  prompt: string;
  serverIds: string[];
  /** 期望至少被调用一次的工具名（不要求顺序）。 */
  expectedTools: string[];
  /**
   * 可选的参数期望：`{ 工具名: { 关键参数: 期望值 } }`。
   * 只比对列出的 key，忽略模型额外传的参数。
   */
  expectedArgs?: Record<string, Record<string, unknown>>;
  /** final 必须包含的字符串（区分大小写）。 */
  expectedFinalIncludes?: string;
  /** 审批任务期望的人工决定；非审批任务为 null。 */
  expectApproval: EvalApproval | null;
  /** 是否要求出现 error 事件。 */
  expectError: boolean;
};

/** 单条任务的四项判定结果。 */
export type EvalMetrics = {
  /** expectedTools 全部被调用过。 */
  toolHit: boolean;
  /** expectedArgs 全部匹配（未配置时视为 true）。 */
  argsHit: boolean;
  /** 审批任务的决策符合 expectApproval（非审批任务为 true）。 */
  approvalHit: boolean;
  /** 工具 / 参数 / 审批 / final / error 期望全部满足。 */
  success: boolean;
};

/** summarize 的输入：evaluateTask 的四项 + 任务元数据 + 成本指标。 */
export type EvalResult = EvalMetrics & {
  id?: string;
  type?: EvalTaskType;
  /** 用于计算审批正确率的分母；null / undefined 不计入。 */
  expectApproval?: EvalApproval | null;
  tokens?: number;
  latencyMs?: number;
};

/** summarize 的返回值。 */
export type EvalSummary = {
  totalTasks: number;
  toolHitCount: number;
  argsHitCount: number;
  successCount: number;
  /** selectionAccuracy = toolHitCount / totalTasks */
  selectionAccuracy: number;
  /** paramAccuracy = argsHitCount / totalTasks */
  paramAccuracy: number;
  /** successRate = successCount / totalTasks */
  successRate: number;
  /** 审批任务数（type=approval 且 expectApproval 为 approve / deny 的结果数）。 */
  approvalTotal: number;
  approvalHitCount: number;
  /** approvalAccuracy = approvalHitCount / approvalTotal（无审批任务时为 0）。 */
  approvalAccuracy: number;
  totalTokens: number;
  /** 所有任务 tokens 的算术平均（无任务时为 0）。 */
  avgTokens: number;
  /** 所有任务耗时的算术平均（无任务时为 0）。 */
  avgLatencyMs: number;
  /** P95 延迟（最近秩法）；别名 p95LatencyMs 便于与 design 文档对应。 */
  p95: number;
  p95LatencyMs: number;
};

/** 是否是普通对象（排除 null / 数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 深比较两个 JSON 值。
 * 支持对象 / 数组 / 原始值；不处理 Date / Map 等非 JSON 类型（trace 里不会出现）。
 */
export function deepEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
    if (actual.length !== expected.length) return false;
    return actual.every((item, index) => deepEqual(item, expected[index]));
  }
  if (isRecord(actual) && isRecord(expected)) {
    const actualKeys = Object.keys(actual);
    const expectedKeys = Object.keys(expected);
    if (actualKeys.length !== expectedKeys.length) return false;
    return expectedKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(actual, key) &&
        deepEqual(actual[key], expected[key]),
    );
  }
  return false;
}

/** 模型实际调用过的工具名（去重，保留首次调用顺序）。 */
export function selectedTools(events: readonly TraceEvent[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const event of events) {
    if (event.type !== "tool_call") continue;
    if (typeof event.tool !== "string" || !event.tool) continue;
    if (seen.has(event.tool)) continue;
    seen.add(event.tool);
    names.push(event.tool);
  }

  return names;
}

/** 最后一次审批决定（没有审批决定时返回 null）。 */
export function lastApprovalDecision(
  events: readonly TraceEvent[],
): EvalApproval | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type !== "approval_decision") continue;
    if (event.decision === "approve" || event.decision === "deny") {
      return event.decision;
    }
  }
  return null;
}

/** 是否出现过任意 error 事件（含工具级错误 / 策略拒绝 / 审批拒绝）。 */
export function hasErrorEvent(events: readonly TraceEvent[]): boolean {
  return events.some((event) => event.type === "error");
}

/** `expectedTools` 是否全部至少被调用一次。 */
function toolSelectionHit(
  task: EvalTask,
  events: readonly TraceEvent[],
): boolean {
  const called = new Set(selectedTools(events));
  return task.expectedTools.every((tool) => called.has(tool));
}

/**
 * 参数判定：expectedArgs 里每个工具的每个期望 key 都必须出现在某一次
 * 同名工具调用中，且值深相等。没有 expectedArgs 时视为命中。
 */
function argsHit(task: EvalTask, events: readonly TraceEvent[]): boolean {
  const expectedByTool = task.expectedArgs;
  if (!expectedByTool) return true;

  const callsByTool = new Map<string, Record<string, unknown>[]>();

  for (const event of events) {
    if (event.type !== "tool_call") continue;
    if (typeof event.tool !== "string" || !event.tool) continue;
    if (!isRecord(event.args)) continue;
    const calls = callsByTool.get(event.tool) ?? [];
    calls.push(event.args);
    callsByTool.set(event.tool, calls);
  }

  for (const [tool, expectedArgs] of Object.entries(expectedByTool)) {
    const calls = callsByTool.get(tool) ?? [];
    if (calls.length === 0) return false;

    // 允许模型分多次调用同一工具：只要某一次满足全部期望 key 即可。
    const matched = calls.some((actualArgs) =>
      Object.entries(expectedArgs).every(
        ([key, expectedValue]) =>
          Object.prototype.hasOwnProperty.call(actualArgs, key) &&
          deepEqual(actualArgs[key], expectedValue),
      ),
    );

    if (!matched) return false;
  }

  return true;
}

/**
 * 审批判定：
 * - 非审批任务：不要求审批 → true（审批正确率只统计审批任务）。
 * - 审批任务：期望工具（未配置时任意工具）的 approval_decision 必须存在，
 *   且全部决定都等于 expectApproval（避免「先拒绝后批准」被误判为正确）。
 */
function approvalHit(task: EvalTask, events: readonly TraceEvent[]): boolean {
  if (task.expectApproval === null) return true;

  const decisions = events.filter(
    (event) =>
      event.type === "approval_decision" &&
      (event.decision === "approve" || event.decision === "deny"),
  );
  if (decisions.length === 0) return false;

  const relevant =
    task.expectedTools.length === 0
      ? decisions
      : decisions.filter(
          (event) =>
            typeof event.tool === "string" &&
            task.expectedTools.includes(event.tool),
        );

  const considered = relevant.length > 0 ? relevant : decisions;

  return considered.every((event) => event.decision === task.expectApproval);
}

/**
 * 评测一条任务。
 *
 * @param task      评测任务
 * @param events    runAgent 产生的 trace 事件（onEvent 收集）
 * @param final     最终回答
 * @param tokens    run 消耗的 token（保留参数：本函数只算正确性指标）
 * @param latencyMs run 耗时（保留参数：本函数只算正确性指标）
 */
export function evaluateTask(
  task: EvalTask,
  events: readonly TraceEvent[],
  final: string,
  tokens: number,
  latencyMs: number,
): EvalMetrics {
  // 保留签名参数与设计一致；成本指标由 summarize 聚合，不参与单条正确性判定。
  void tokens;
  void latencyMs;

  const toolHit = toolSelectionHit(task, events);
  const paramHit = argsHit(task, events);
  const approvalMatched = approvalHit(task, events);

  const text = typeof final === "string" ? final : "";
  const finalHit =
    task.expectedFinalIncludes === undefined ||
    task.expectedFinalIncludes === "" ||
    text.includes(task.expectedFinalIncludes);

  const errorMatched = !task.expectError || hasErrorEvent(events);

  return {
    toolHit,
    argsHit: paramHit,
    approvalHit: approvalMatched,
    success: toolHit && paramHit && approvalMatched && finalHit && errorMatched,
  };
}

/** 算术平均；空数组返回 0。 */
function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * P95（最近秩法）：升序排序后取 ceil(0.95 * n) 名，索引至少为 0。
 * 例：n=20 → 第 19 个（索引 18）；n=10 → 第 10 个。
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length) - 1;
  const index = Math.min(Math.max(rank, 0), sorted.length - 1);
  return sorted[index];
}

/** 汇总多条评测结果。比率保留原始精度（0..1），格式化交给脚本 / 页面。 */
export function summarize(results: readonly EvalResult[]): EvalSummary {
  const totalTasks = results.length;
  const toolHitCount = results.filter((result) => result.toolHit).length;
  const argsHitCount = results.filter((result) => result.argsHit).length;
  const successCount = results.filter((result) => result.success).length;

  /**
   * 审批正确率只统计 `type = "approval"` 的任务（设计里固定 2 条）；
   * 多工具任务里的 deploy 也会触发审批，但它的决策已计入该任务的 success，
   * 不再重复计入审批准确率。若调用方没有提供 type（单测简化输入），
   * 退回为「所有 expectApproval 非 null 的结果」。
   */
  const resultsHaveType = results.some((result) => result.type !== undefined);
  const approvalResults = results.filter(
    (result) =>
      result.expectApproval === "approve" || result.expectApproval === "deny",
  ).filter((result) => !resultsHaveType || result.type === "approval");
  const approvalHitCount = approvalResults.filter(
    (result) => result.approvalHit,
  ).length;

  const tokens = results.map((result) => result.tokens ?? 0);
  const latencies = results.map((result) => result.latencyMs ?? 0);
  const totalTokens = tokens.reduce((sum, value) => sum + value, 0);
  const p95 = percentile(latencies, 0.95);

  return {
    totalTasks,
    toolHitCount,
    argsHitCount,
    successCount,
    selectionAccuracy: totalTasks === 0 ? 0 : toolHitCount / totalTasks,
    paramAccuracy: totalTasks === 0 ? 0 : argsHitCount / totalTasks,
    successRate: totalTasks === 0 ? 0 : successCount / totalTasks,
    approvalTotal: approvalResults.length,
    approvalHitCount,
    approvalAccuracy:
      approvalResults.length === 0
        ? 0
        : approvalHitCount / approvalResults.length,
    totalTokens,
    avgTokens: average(tokens),
    avgLatencyMs: average(latencies),
    p95,
    p95LatencyMs: p95,
  };
}
