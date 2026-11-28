/**
 * M7 Tool-use 评测 runner（脚本，不走 HTTP / SSE / 鉴权）。
 *
 * 用法（在仓库根目录）：
 *   pnpm eval:tool-use
 *   EVAL_LIMIT=3 pnpm eval:tool-use     # 只跑前 3 条（QA / 冒烟）
 *
 * 契约见 `09-项目二-MCP-Studio/15-M7-设计.md`：
 * - 读取 `eval/tool-use.json`（20 条：10 single / 5 multi / 3 error / 2 approval）
 * - 每条任务直接调用 `runAgent`，收集 trace
 * - 审批任务自动决定：`resolveApproval(approvalId, expectApproval ?? "deny")`
 * - 结果写 `eval/tool-use-results.json`，打印表格 + 汇总
 * - 退出码：工具选择准确率 < 80% 或任务成功率 < 70% → 非 0
 *
 * 运行前提：
 * - `.env.local`（自动加载）里有 OPENAI_API_KEY；MCP_TOKEN / DATABASE_URL 可选
 * - Studio 3000 与 CodePilot 3001 已启动（demo / ops / codepilot / filesystem）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { config as loadEnv } from "dotenv";

import type {
  EvalApproval,
  EvalResult,
  EvalSummary,
  EvalTask,
  EvalTaskType,
} from "../lib/eval";
import type { TraceEvent } from "../lib/trace";

const ROOT = process.cwd();
const TASKS_PATH = resolve(ROOT, "eval/tool-use.json");
const RESULTS_PATH = resolve(ROOT, "eval/tool-use-results.json");

const TASK_TYPES: readonly EvalTaskType[] = [
  "single",
  "multi",
  "error",
  "approval",
];

/** 与 Next.js 一致：.env.local 覆盖 .env；已存在的 shell 变量优先（override:false）。 */
function loadEnvFiles(): void {
  for (const file of [".env.local", ".env"]) {
    const path = resolve(ROOT, file);
    if (!existsSync(path)) continue;
    loadEnv({ path, override: false, quiet: true });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTask(raw: unknown, index: number): EvalTask {
  if (!isRecord(raw)) {
    throw new Error(`第 ${index + 1} 条评测任务不是对象`);
  }

  const id = raw.id;
  const type = raw.type;
  const prompt = raw.prompt;
  const serverIds = raw.serverIds;
  const expectedTools = raw.expectedTools;
  const expectApproval = raw.expectApproval;
  const expectError = raw.expectError;

  if (typeof id !== "string" || !id.trim()) {
    throw new Error(`第 ${index + 1} 条评测任务缺少 id`);
  }
  if (!TASK_TYPES.includes(type as EvalTaskType)) {
    throw new Error(`任务 ${id} 的 type 不合法：${String(type)}`);
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error(`任务 ${id} 缺少 prompt`);
  }
  if (
    !Array.isArray(serverIds) ||
    serverIds.length === 0 ||
    !serverIds.every((item) => typeof item === "string" && item)
  ) {
    throw new Error(`任务 ${id} 的 serverIds 必须是非空字符串数组`);
  }
  if (
    !Array.isArray(expectedTools) ||
    expectedTools.length === 0 ||
    !expectedTools.every((item) => typeof item === "string" && item)
  ) {
    throw new Error(`任务 ${id} 的 expectedTools 必须是非空字符串数组`);
  }
  if (expectApproval !== null && expectApproval !== "approve" && expectApproval !== "deny") {
    throw new Error(`任务 ${id} 的 expectApproval 必须是 "approve" | "deny" | null`);
  }
  if (typeof expectError !== "boolean") {
    throw new Error(`任务 ${id} 的 expectError 必须是布尔值`);
  }
  if (raw.expectedArgs !== undefined && !isRecord(raw.expectedArgs)) {
    throw new Error(`任务 ${id} 的 expectedArgs 必须是对象`);
  }
  if (
    raw.expectedFinalIncludes !== undefined &&
    typeof raw.expectedFinalIncludes !== "string"
  ) {
    throw new Error(`任务 ${id} 的 expectedFinalIncludes 必须是字符串`);
  }

  return {
    id,
    type: type as EvalTaskType,
    prompt,
    serverIds: serverIds as string[],
    expectedTools: expectedTools as string[],
    ...(isRecord(raw.expectedArgs)
      ? { expectedArgs: raw.expectedArgs as Record<string, Record<string, unknown>> }
      : {}),
    ...(typeof raw.expectedFinalIncludes === "string"
      ? { expectedFinalIncludes: raw.expectedFinalIncludes }
      : {}),
    expectApproval: expectApproval as EvalApproval | null,
    expectError,
  };
}

function loadTasks(): EvalTask[] {
  if (!existsSync(TASKS_PATH)) {
    throw new Error(`找不到评测集：${TASKS_PATH}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(TASKS_PATH, "utf8"));
  } catch (error) {
    throw new Error(`解析 ${TASKS_PATH} 失败：${errorMessage(error)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("eval/tool-use.json 的顶层必须是数组");
  }
  return parsed.map(parseTask);
}

function readLimit(total: number): number {
  const raw = process.env.EVAL_LIMIT?.trim();
  if (!raw) return total;

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`EVAL_LIMIT 必须是正整数（当前：${raw}）`);
  }
  return Math.min(value, total);
}

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function mark(value: boolean): string {
  return value ? "✓" : "✗";
}

/** 单条任务的结果（写入 JSON 的结构）。 */
type TaskResult = EvalResult & {
  id: string;
  type: EvalTaskType;
  prompt: string;
  serverIds: string[];
  expectedTools: string[];
  selectedTools: string[];
  expectedArgs?: Record<string, Record<string, unknown>>;
  expectedFinalIncludes?: string;
  expectApproval: EvalApproval | null;
  expectError: boolean;
  approval: EvalApproval | null;
  tokens: number;
  latencyMs: number;
  status: string;
  final: string;
  error?: string;
};

function printTable(results: readonly TaskResult[]): void {
  const header = [
    "#".padStart(2),
    "id".padEnd(28),
    "type".padEnd(8),
    "tools",
    "args",
    "appr",
    "succ",
    "tokens".padStart(8),
    "ms".padStart(7),
    "status".padEnd(6),
  ];
  console.log(header.join("  "));
  console.log("-".repeat(110));

  results.forEach((result, index) => {
    const toolColumn = truncate(result.selectedTools.join(",") || "-", 30);
    console.log(
      [
        String(index + 1).padStart(2),
        result.id.padEnd(28),
        result.type.padEnd(8),
        toolColumn.padEnd(30),
        mark(result.argsHit).padEnd(4),
        mark(result.approvalHit).padEnd(4),
        mark(result.success).padEnd(4),
        String(result.tokens).padStart(8),
        String(result.latencyMs).padStart(7),
        result.status.padEnd(6),
      ].join("  "),
    );
  });
}

function printSummary(summary: EvalSummary): void {
  console.log("\n== 汇总 ==");
  console.log(
    `工具选择准确率 : ${summary.toolHitCount}/${summary.totalTasks} (${formatPercent(
      summary.selectionAccuracy,
    )})  目标 ≥ 80%  ${summary.selectionAccuracy >= 0.8 ? "✓" : "✗"}`,
  );
  console.log(
    `参数正确率     : ${summary.argsHitCount}/${summary.totalTasks} (${formatPercent(
      summary.paramAccuracy,
    )})`,
  );
  console.log(
    `任务成功率     : ${summary.successCount}/${summary.totalTasks} (${formatPercent(
      summary.successRate,
    )})  目标 ≥ 70%  ${summary.successRate >= 0.7 ? "✓" : "✗"}`,
  );
  console.log(
    `审批正确率     : ${summary.approvalHitCount}/${summary.approvalTotal}${
      summary.approvalTotal > 0 ? ` (${formatPercent(summary.approvalAccuracy)})` : " (无审批任务)"
    }`,
  );
  console.log(
    `Tokens         : total=${formatNumber(summary.totalTokens)}  avg=${formatNumber(
      summary.avgTokens,
    )}`,
  );
  console.log(
    `延迟           : avg=${formatNumber(summary.avgLatencyMs)}ms  p95=${formatNumber(
      summary.p95,
    )}ms`,
  );
}

async function main(): Promise<void> {
  loadEnvFiles();

  // 依赖必须在 .env.local 加载后再 import（registry / session 在模块加载时读环境变量）。
  const { runAgent } = await import("../lib/agent/runtime");
  const { createRun, ensureTraceStoreSeeded, finishRun, getRun } = await import(
    "../lib/trace"
  );
  const { resolveApproval } = await import("../lib/approvals");
  const { flushDbWrites, getDb } = await import("../lib/db");
  const { closeAll } = await import("../lib/mcp/session");
  const {
    evaluateTask,
    lastApprovalDecision,
    selectedTools,
    summarize,
  } = await import("../lib/eval");

  const tasks = loadTasks();
  if (tasks.length === 0) throw new Error("评测集为空");

  const limit = readLimit(tasks.length);
  const selectedTasks = tasks.slice(0, limit);

  console.log("MCP Studio M7 tool-use eval");
  console.log(`  评测集: ${TASKS_PATH}（${tasks.length} 条）`);
  console.log(`  本次运行: 前 ${limit} 条${limit < tasks.length ? "（EVAL_LIMIT）" : ""}`);
  console.log(`  模型: ${process.env.MODEL ?? "(默认 deepseek-chat)"}`);
  console.log("");

  // 重启后 run / event 序号从 DB 续号，避免覆盖历史行（与 POST /api/runs 一致）。
  await ensureTraceStoreSeeded();

  const results: TaskResult[] = [];

  for (const [index, task] of selectedTasks.entries()) {
    const run = createRun({ task: task.prompt, serverIds: task.serverIds });
    const events: TraceEvent[] = [];
    const startedAt = performance.now();

    let status: string = "error";
    let final = "";
    let tokens = 0;
    let failure: string | undefined;

    try {
      const result = await runAgent({
        runId: run.id,
        task: task.prompt,
        serverIds: task.serverIds,
        onEvent: (event) => {
          events.push(event);
        },
        // 审批任务按 expectApproval 自动决定；非审批任务若意外触发审批，保守拒绝。
        onApprovalRequired: (approval) => {
          const decision = task.expectApproval ?? "deny";
          setTimeout(() => {
            try {
              resolveApproval(approval.approvalId, decision);
            } catch (error) {
              console.error(
                `  ! 自动审批失败（${approval.approvalId}）：${errorMessage(error)}`,
              );
            }
          }, 10);
        },
      });

      status = result.status;
      final = result.final;
      tokens = result.tokens;
      failure = result.error;
    } catch (error) {
      // runAgent 约定不抛错；这里兜底，保证单条任务失败不会中断整个评测。
      failure = `runtime 异常：${errorMessage(error)}`;
      finishRun(run.id, { status: "error" });
    }

    const latencyMs = Math.round(performance.now() - startedAt);
    const stored = getRun(run.id);
    if (!final && stored?.final) final = stored.final;
    if (!tokens && stored?.tokens) tokens = stored.tokens;

    const metrics = evaluateTask(task, events, final, tokens, latencyMs);
    const actualApproval = lastApprovalDecision(events);
    const selected = selectedTools(events);

    const result: TaskResult = {
      ...metrics,
      id: task.id,
      type: task.type,
      prompt: task.prompt,
      serverIds: task.serverIds,
      expectedTools: task.expectedTools,
      selectedTools: selected,
      ...(task.expectedArgs ? { expectedArgs: task.expectedArgs } : {}),
      ...(task.expectedFinalIncludes
        ? { expectedFinalIncludes: task.expectedFinalIncludes }
        : {}),
      expectApproval: task.expectApproval,
      expectError: task.expectError,
      approval: actualApproval,
      tokens,
      latencyMs,
      status,
      final,
      ...(failure ? { error: failure } : {}),
    };

    results.push(result);

    console.log(
      `[${index + 1}/${limit}] ${task.id} → ${
        metrics.success ? "✓ success" : "✗ fail"
      }（tools ${mark(metrics.toolHit)} / args ${mark(metrics.argsHit)} / approval ${mark(
        metrics.approvalHit,
      )}，tokens ${tokens}，${latencyMs}ms）`,
    );
  }

  const summary = summarize(results);

  const payload = {
    generatedAt: new Date().toISOString(),
    model: process.env.MODEL ?? "deepseek-chat",
    taskCount: tasks.length,
    limit,
    summary,
    results,
  };

  mkdirSync(dirname(RESULTS_PATH), { recursive: true });
  writeFileSync(RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  console.log("");
  printTable(results);
  printSummary(summary);
  console.log(`\n结果已写入: ${RESULTS_PATH}`);

  const selectionOk = summary.selectionAccuracy >= 0.8;
  const successOk = summary.successRate >= 0.7;
  if (!selectionOk || !successOk) {
    console.error(
      `\n✗ 未达验收阈值：工具选择 ${formatPercent(
        summary.selectionAccuracy,
      )}（需 ≥ 80%）、任务成功 ${formatPercent(summary.successRate)}（需 ≥ 70%）`,
    );
    process.exitCode = 1;
  } else {
    console.log("\n✓ 达到验收阈值（工具选择 ≥ 80%、任务成功 ≥ 70%）");
  }

  // 保证 trace / 审批写库完成，再关闭 MCP stdio 子进程与 Prisma 连接，让脚本正常退出。
  await flushDbWrites();
  await closeAll();
  const db = getDb();
  if (db) await db.$disconnect().catch(() => undefined);
}

main().catch((error) => {
  console.error(`eval 运行失败：${errorMessage(error)}`);
  process.exitCode = 1;
});
