/**
 * lib/eval 评测指标测试（node:test + tsx）。
 *
 * 覆盖 M7 契约（09-项目二-MCP-Studio/15-M7-设计.md 第一、二节；任务 T25）：
 * - `deepEqual`：JSON 值深比较（对象 / 数组 / 原始值）。
 * - `percentile`：P95 最近秩法 + 空数组 / 单值 / p=0 / p=1 边界。
 * - `evaluateTask`：toolHit / argsHit / approvalHit / success 的组合判定。
 * - `summarize`：选择 / 参数 / 成功 / 审批准确率、tokens 均值、延迟均值与 P95。
 * - 审批正确率只统计 `type = "approval"` 的任务（多工具任务里的 deploy 不计入分母）。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deepEqual,
  evaluateTask,
  percentile,
  selectedTools,
  summarize,
  type EvalResult,
  type EvalTask,
} from "../lib/eval";
import type { TraceEvent } from "../lib/trace";

// ── 测试数据构造 ────────────────────────────────────────────────────────────

let seq = 0;

function resetSeq(): void {
  seq = 0;
}

/** 构造一条 trace 事件，只填测试关心的字段。 */
function event(
  partial: Partial<TraceEvent> & Pick<TraceEvent, "type">,
): TraceEvent {
  seq += 1;
  return {
    id: `evt_${seq}`,
    runId: "run_test",
    seq,
    createdAt: "2026-11-28T00:00:00.000Z",
    ...partial,
  };
}

function toolCall(tool: string, args?: unknown): TraceEvent {
  return event({ type: "tool_call", tool, args });
}

function errorEvent(message = "boom"): TraceEvent {
  return event({ type: "error", error: message });
}

function approvalDecision(
  decision: "approve" | "deny",
  tool = "deploy",
): TraceEvent {
  return event({ type: "approval_decision", decision, tool });
}

/** 构造一条评测任务，默认值是「单工具 add 成功」的最小任务。 */
function task(overrides: Partial<EvalTask> = {}): EvalTask {
  return {
    id: "task-test",
    type: "single",
    prompt: "用 add 计算 2+3",
    serverIds: ["demo"],
    expectedTools: ["add"],
    expectApproval: null,
    expectError: false,
    ...overrides,
  };
}

/** 构造 summarize 的输入。 */
function result(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    toolHit: true,
    argsHit: true,
    approvalHit: true,
    success: true,
    ...overrides,
  };
}

// ── deepEqual ───────────────────────────────────────────────────────────────

test("deepEqual：原始值 / null / undefined 按值相等", () => {
  assert.equal(deepEqual(1, 1), true);
  assert.equal(deepEqual("x", "x"), true);
  assert.equal(deepEqual(true, true), true);
  assert.equal(deepEqual(null, null), true);
  assert.equal(deepEqual(undefined, undefined), true);
  assert.equal(deepEqual(1, 2), false);
  assert.equal(deepEqual(1, "1"), false);
  assert.equal(deepEqual(null, undefined), false);
  assert.equal(deepEqual(null, {}), false, "null 不是对象");
  assert.equal(deepEqual(0, false), false);
});

test("deepEqual：NaN 视为相等，+0 / -0 不相等（Object.is 语义）", () => {
  assert.equal(deepEqual(Number.NaN, Number.NaN), true);
  assert.equal(deepEqual(0, -0), false);
});

test("deepEqual：对象键顺序无关，但键数量必须一致", () => {
  assert.equal(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false, "多一个键");
  assert.equal(deepEqual({ a: 1, b: 2 }, { a: 1 }), false, "少一个键");
  assert.equal(deepEqual({ a: undefined }, {}), false, "显式 undefined 也算键");
});

test("deepEqual：嵌套对象 / 数组递归比较", () => {
  const actual = {
    tool: "deploy",
    args: { env: "staging", flags: { dryRun: true, tags: ["a", "b"] } },
  };
  assert.equal(
    deepEqual(actual, {
      tool: "deploy",
      args: { env: "staging", flags: { tags: ["a", "b"], dryRun: true } },
    }),
    true,
  );
  assert.equal(
    deepEqual(actual, {
      tool: "deploy",
      args: { env: "staging", flags: { dryRun: true, tags: ["b", "a"] } },
    }),
    false,
    "数组顺序敏感",
  );
});

test("deepEqual：数组长度 / 顺序敏感，数组与对象不相等", () => {
  assert.equal(deepEqual([1, 2], [1, 2]), true);
  assert.equal(deepEqual([1, 2], [2, 1]), false);
  assert.equal(deepEqual([1, 2], [1]), false);
  assert.equal(deepEqual([], {}), false);
  assert.equal(deepEqual({ 0: "a", length: 1 }, ["a"]), false);
  assert.equal(deepEqual([{ a: 1 }], [{ a: 1 }]), true);
});

// ── percentile ──────────────────────────────────────────────────────────────

test("percentile：空数组返回 0", () => {
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([], 0), 0);
  assert.equal(percentile([], 1), 0);
});

test("percentile：单值 / 未排序输入 / 不修改入参", () => {
  assert.equal(percentile([42], 0.95), 42);
  assert.equal(percentile([7], 0), 7);

  const values = [50, 10, 40, 20, 30];
  assert.equal(percentile(values, 0.95), 50, "应内部排序后取最近秩");
  assert.equal(percentile(values, 0.5), 30);
  assert.deepEqual(values, [50, 10, 40, 20, 30], "不应原地排序");
});

test("percentile：n=20 的 P95 取第 19 小（最近秩法）", () => {
  const values = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(percentile(values, 0.95), 19);
});

test("percentile：n=10 / n=100 的最近秩边界", () => {
  const ten = Array.from({ length: 10 }, (_, index) => (index + 1) * 10);
  assert.equal(percentile(ten, 0.95), 100, "ceil(0.95*10)-1 = 9 → 最大值");

  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(percentile(hundred, 0.95), 95, "ceil(95)-1 = 94 → 第 95 小");
});

test("percentile：p=0 取下界、p=1 取上界", () => {
  const values = [3, 1, 2];
  assert.equal(percentile(values, 0), 1);
  assert.equal(percentile(values, 1), 3);
});

// ── selectedTools（evaluateTask 的工具选择依据）──────────────────────────────

test("selectedTools：按首次调用去重并保持顺序，忽略非 tool_call / 空工具名", () => {
  resetSeq();
  const events = [
    toolCall("search_code"),
    toolCall("read_file"),
    toolCall("search_code"),
    event({ type: "tool_result", tool: "read_file" }),
    event({ type: "tool_call", text: "缺少 tool 字段" }),
    event({ type: "tool_call", tool: "" }),
  ];

  assert.deepEqual(selectedTools(events), ["search_code", "read_file"]);
  assert.deepEqual(selectedTools([]), []);
});

// ── evaluateTask：工具选择 ──────────────────────────────────────────────────

test("evaluateTask：期望工具均被调用 → toolHit；不要求顺序与次数", () => {
  const events = [
    toolCall("status"),
    toolCall("deploy"),
    toolCall("status"),
  ];
  const metrics = evaluateTask(
    task({ expectedTools: ["deploy", "status"] }),
    events,
    "ok",
    0,
    0,
  );

  assert.equal(metrics.toolHit, true);
  assert.equal(metrics.success, true);
});

test("evaluateTask：少调用一个期望工具 → toolHit=false 且 success=false", () => {
  const metrics = evaluateTask(
    task({ expectedTools: ["search_code", "read_file"] }),
    [toolCall("search_code")],
    "ok",
    0,
    0,
  );

  assert.equal(metrics.toolHit, false);
  assert.equal(metrics.success, false);
});

// ── evaluateTask：参数 ──────────────────────────────────────────────────────

test("evaluateTask：未配置 expectedArgs → argsHit=true", () => {
  const metrics = evaluateTask(
    task({ expectedArgs: undefined }),
    [toolCall("add", { a: 100, b: 200 })],
    "done",
    0,
    0,
  );

  assert.equal(metrics.argsHit, true);
});

test("evaluateTask：expectedArgs 只比对列出的 key（部分匹配），忽略额外参数", () => {
  resetSeq();
  const events = [toolCall("add", { a: 2, b: 3, verbose: true, meta: { x: 1 } })];
  const metrics = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    events,
    "5",
    123,
    456,
  );

  assert.equal(metrics.argsHit, true);
  assert.equal(metrics.success, true);
});

test("evaluateTask：expectedArgs 支持嵌套对象 / 数组深比较", () => {
  const metrics = evaluateTask(
    task({
      expectedTools: ["deploy"],
      expectedArgs: {
        deploy: { env: "staging", flags: { dryRun: true }, targets: ["a", "b"] },
      },
    }),
    [
      toolCall("deploy", {
        env: "staging",
        flags: { dryRun: true },
        targets: ["a", "b"],
        extra: "只比对列出的顶层 key",
      }),
    ],
    "ok",
    0,
    0,
  );
  // 顶层只比对列出的 key；该 key 的值（对象 / 数组）整体深比较。
  assert.equal(metrics.argsHit, true);
});

test("evaluateTask：参数值类型不符 / 缺失 → argsHit=false", () => {
  const wrongType = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("add", { a: "2", b: 3 })],
    "5",
    0,
    0,
  );
  assert.equal(wrongType.argsHit, false);
  assert.equal(wrongType.success, false);

  const missingKey = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("add", { a: 2 })],
    "5",
    0,
    0,
  );
  assert.equal(missingKey.argsHit, false);
});

test("evaluateTask：同一工具的期望参数必须落在同一次调用里", () => {
  resetSeq();
  const split = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("add", { a: 2 }), toolCall("add", { b: 3 })],
    "5",
    0,
    0,
  );
  assert.equal(split.argsHit, false, "分两次调用不满足「某一次调用包含全部期望 key」");

  const together = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("add", { a: 2 }), toolCall("add", { a: 2, b: 3 })],
    "5",
    0,
    0,
  );
  assert.equal(together.argsHit, true, "任意一次调用满足即可");
});

test("evaluateTask：期望参数的工具从未被调用 / args 非对象 → argsHit=false", () => {
  const notCalled = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("echo", { text: "x" })],
    "5",
    0,
    0,
  );
  assert.equal(notCalled.argsHit, false);

  const badArgs = evaluateTask(
    task({ expectedArgs: { add: { a: 2, b: 3 } } }),
    [toolCall("add", "a=2&b=3")],
    "5",
    0,
    0,
  );
  assert.equal(badArgs.argsHit, false, "args 不是对象时跳过该次调用");
});

// ── evaluateTask：审批 ─────────────────────────────────────────────────────

test("evaluateTask：非审批任务 approvalHit=true（即使出现审批决定）", () => {
  const metrics = evaluateTask(
    task({ expectApproval: null }),
    [toolCall("add", { a: 2, b: 3 }), approvalDecision("deny", "deploy")],
    "5",
    0,
    0,
  );

  assert.equal(metrics.approvalHit, true);
});

test("evaluateTask：审批任务缺少 approval_decision → approvalHit=false", () => {
  const metrics = evaluateTask(
    task({ type: "approval", expectedTools: ["deploy"], expectApproval: "approve" }),
    [toolCall("deploy", { env: "staging" })],
    "ok",
    0,
    0,
  );

  assert.equal(metrics.approvalHit, false);
  assert.equal(metrics.success, false);
});

test("evaluateTask：审批决定与 expectApproval 一致 → approvalHit=true", () => {
  const approve = evaluateTask(
    task({ type: "approval", expectedTools: ["deploy"], expectApproval: "approve" }),
    [toolCall("deploy", { env: "staging" }), approvalDecision("approve", "deploy")],
    "已批准",
    0,
    0,
  );
  assert.equal(approve.approvalHit, true);

  const deny = evaluateTask(
    task({ type: "approval", expectedTools: ["deploy"], expectApproval: "deny" }),
    [toolCall("deploy", { env: "prod" }), approvalDecision("deny", "deploy")],
    "已拒绝",
    0,
    0,
  );
  assert.equal(deny.approvalHit, true);
});

test("evaluateTask：审批决定不一致 / 先拒后批 → approvalHit=false", () => {
  const mismatch = evaluateTask(
    task({ type: "approval", expectedTools: ["deploy"], expectApproval: "approve" }),
    [toolCall("deploy", { env: "staging" }), approvalDecision("deny", "deploy")],
    "ok",
    0,
    0,
  );
  assert.equal(mismatch.approvalHit, false);

  resetSeq();
  const conflicting = evaluateTask(
    task({ type: "approval", expectedTools: ["deploy"], expectApproval: "approve" }),
    [
      toolCall("deploy", { env: "staging" }),
      approvalDecision("deny", "deploy"),
      approvalDecision("approve", "deploy"),
    ],
    "ok",
    0,
    0,
  );
  assert.equal(conflicting.approvalHit, false, "所有决定都必须等于期望值");
});

// ── evaluateTask：final / error 与 success 组合 ─────────────────────────────

test("evaluateTask：final 必须包含 expectedFinalIncludes（区分大小写）", () => {
  const statusTask = { expectedTools: ["status"], expectedFinalIncludes: "运行中" };

  const hit = evaluateTask(
    task(statusTask),
    [toolCall("status")],
    "服务当前运行中，一切正常",
    0,
    0,
  );
  assert.equal(hit.success, true, "final 命中时 success=true");

  const miss = evaluateTask(
    task(statusTask),
    [toolCall("status")],
    "服务正常",
    0,
    0,
  );
  assert.equal(miss.success, false, "final 缺少期望字符串时 success=false");

  const caseSensitive = evaluateTask(
    task({ expectedTools: ["status"], expectedFinalIncludes: "OK" }),
    [toolCall("status")],
    "ok",
    0,
    0,
  );
  assert.equal(caseSensitive.success, false, "大小写敏感");
});

test("evaluateTask：expectedFinalIncludes 为空字符串 / 未配置时视为无要求", () => {
  const empty = evaluateTask(
    task({ expectedFinalIncludes: "" }),
    [toolCall("add")],
    "",
    0,
    0,
  );
  assert.equal(empty.success, true);

  const absent = evaluateTask(task(), [toolCall("add")], "", 0, 0);
  assert.equal(absent.success, true);
});

test("evaluateTask：expectError=true 时必须有 error 事件", () => {
  const expected = task({ expectedTools: ["read_file"], expectError: true });

  const noError = evaluateTask(
    expected,
    [toolCall("read_file"), event({ type: "tool_result", tool: "read_file" })],
    "读取成功",
    0,
    0,
  );
  assert.equal(noError.success, false, "没有 error 事件 → 失败");

  const withError = evaluateTask(
    expected,
    [toolCall("read_file"), errorEvent("ENOENT: no such file")],
    "文件不存在",
    0,
    0,
  );
  assert.equal(withError.success, true);
});

test("evaluateTask：expectError=false 时允许可恢复的中间 error", () => {
  const metrics = evaluateTask(
    task(),
    [toolCall("add", { a: 2, b: 3 }), errorEvent("一次可恢复的重试")],
    "5",
    0,
    0,
  );
  assert.equal(metrics.success, true, "不要求 error 时出现 error 不应判失败");
});

test("evaluateTask：success 需要工具 / 参数 / 审批 / final / error 全部满足", () => {
  const metrics = evaluateTask(
    task({
      expectedTools: ["add", "echo"],
      expectedArgs: { add: { a: 2, b: 3 } },
      expectedFinalIncludes: "5",
    }),
    [toolCall("add", { a: 2, b: 3 }), toolCall("echo", { text: "5" })],
    "结果是 5",
    0,
    0,
  );
  assert.equal(metrics.toolHit, true);
  assert.equal(metrics.argsHit, true);
  assert.equal(metrics.approvalHit, true);
  assert.equal(metrics.success, true);
});

test("evaluateTask：tokens / latencyMs 参数不影响正确性判定", () => {
  const events = [toolCall("add", { a: 2, b: 3 })];
  const base = evaluateTask(task(), events, "5", 0, 0);
  const withCost = evaluateTask(task(), events, "5", 12_345, 98_765);

  assert.deepEqual(withCost, base);
});

// ── summarize：准确率 / tokens / 延迟 ───────────────────────────────────────

test("summarize：空结果全为 0（不产生 NaN）", () => {
  const summary = summarize([]);

  assert.equal(summary.totalTasks, 0);
  assert.equal(summary.toolHitCount, 0);
  assert.equal(summary.argsHitCount, 0);
  assert.equal(summary.successCount, 0);
  assert.equal(summary.selectionAccuracy, 0);
  assert.equal(summary.paramAccuracy, 0);
  assert.equal(summary.successRate, 0);
  assert.equal(summary.approvalTotal, 0);
  assert.equal(summary.approvalHitCount, 0);
  assert.equal(summary.approvalAccuracy, 0);
  assert.equal(summary.totalTokens, 0);
  assert.equal(summary.avgTokens, 0);
  assert.equal(summary.avgLatencyMs, 0);
  assert.equal(summary.p95, 0);
  assert.equal(summary.p95LatencyMs, 0);
});

test("summarize：选择 / 参数 / 成功准确率按任务数计算", () => {
  const summary = summarize([
    result({ toolHit: true, argsHit: true, success: true }),
    result({ toolHit: true, argsHit: false, success: false }),
    result({ toolHit: true, argsHit: true, success: false }),
    result({ toolHit: false, argsHit: false, success: false }),
  ]);

  assert.equal(summary.totalTasks, 4);
  assert.equal(summary.toolHitCount, 3);
  assert.equal(summary.argsHitCount, 2);
  assert.equal(summary.successCount, 1);
  assert.equal(summary.selectionAccuracy, 0.75);
  assert.equal(summary.paramAccuracy, 0.5);
  assert.equal(summary.successRate, 0.25);
});

test("summarize：审批正确率只统计 type=approval（多工具 deploy 不进分母）", () => {
  const summary = summarize([
    // 多工具任务也会触发 deploy 审批，但 type 不是 approval，不计入审批准确率。
    result({ type: "multi", expectApproval: "approve", approvalHit: true }),
    result({ type: "approval", expectApproval: "approve", approvalHit: true }),
    result({ type: "approval", expectApproval: "deny", approvalHit: false }),
    result({ type: "single", expectApproval: null, approvalHit: true }),
  ]);

  assert.equal(summary.approvalTotal, 2, "分母应只含 2 条 type=approval");
  assert.equal(summary.approvalHitCount, 1);
  assert.equal(summary.approvalAccuracy, 0.5);
});

test("summarize：审批任务全部正确 → 100%；没有审批任务 → 0", () => {
  const allCorrect = summarize([
    result({ type: "approval", expectApproval: "approve", approvalHit: true }),
    result({ type: "approval", expectApproval: "deny", approvalHit: true }),
  ]);
  assert.equal(allCorrect.approvalTotal, 2);
  assert.equal(allCorrect.approvalAccuracy, 1);

  const noApproval = summarize([
    result({ type: "single", expectApproval: null }),
    result({ type: "error", expectApproval: null }),
  ]);
  assert.equal(noApproval.approvalTotal, 0);
  assert.equal(noApproval.approvalAccuracy, 0);
});

test("summarize：结果都未提供 type 时退回统计 expectApproval 非 null", () => {
  const summary = summarize([
    result({ expectApproval: "approve", approvalHit: true }),
    result({ expectApproval: "deny", approvalHit: true }),
    result({ expectApproval: null, approvalHit: false }),
  ]);

  assert.equal(summary.approvalTotal, 2);
  assert.equal(summary.approvalHitCount, 2);
  assert.equal(summary.approvalAccuracy, 1);
});

test("summarize：tokens 累计 / 均值，缺失 tokens 按 0 计入", () => {
  const summary = summarize([
    result({ tokens: 100 }),
    result({ tokens: 200 }),
    result({ tokens: undefined }),
  ]);

  assert.equal(summary.totalTokens, 300);
  assert.equal(summary.avgTokens, 100, "300 / 3 条任务（缺失按 0）");
});

test("summarize：延迟均值与 P95 使用最近秩法，p95LatencyMs 是 p95 别名", () => {
  const summary = summarize(
    Array.from({ length: 20 }, (_, index) =>
      result({ latencyMs: (index + 1) * 100 }),
    ),
  );

  assert.equal(summary.avgLatencyMs, 1050, "100..2000 的算术平均");
  assert.equal(summary.p95, 1900, "n=20 取第 19 小");
  assert.equal(summary.p95LatencyMs, summary.p95);
});

test("summarize：不修改输入结果数组", () => {
  const input = [
    result({ tokens: 10, latencyMs: 20, type: "single" }),
    result({ tokens: 30, latencyMs: 40, type: "error" }),
  ];
  const snapshot = JSON.parse(JSON.stringify(input));

  summarize(input);

  assert.deepEqual(input, snapshot);
});
