/**
 * GET /api/observability：M7 观测聚合（run / token / latency / 工具 / 审批）。
 *
 * 契约见 `09-项目二-MCP-Studio/15-M7-设计.md`：
 *   {
 *     runs:      { total, done, error, running },
 *     tokens:    { total, avg },
 *     latency:   { avgMs, p95Ms },
 *     tools:     [{ tool, count }],
 *     approvals: [{ status, count }],
 *     recent:    [{ id, status, tokens, latencyMs?, createdAt, task }]  // 额外，给页面列表
 *   }
 *
 * 实现要点：
 * - 只聚合最近 200 条 run（`createdAt` 倒序），避免全表扫描。
 * - tool_call 计数只看这 200 条 run 的 trace；审批单按 runId 关联统计。
 * - DATABASE_URL 未配置 / 查询失败 → HTTP 503 + 空结构（前端显示提示，不白屏）。
 * - 认证 / 限流由 middleware 统一处理（未登录 → 401；GET 60 次/分钟）。
 */

import { connection } from "next/server";

import { getDb, isDatabaseConfigured, logDbError } from "@/lib/db";
import { percentile } from "@/lib/eval";

/** 最多聚合最近多少条 run。 */
const MAX_RUNS = 200;

/** 最近 run 列表返回条数。 */
const RECENT_RUNS = 10;

type RunStats = {
  total: number;
  done: number;
  error: number;
  running: number;
};

type TokenStats = { total: number; avg: number };

type LatencyStats = { avgMs: number; p95Ms: number };

type ToolCount = { tool: string; count: number };

type ApprovalCount = { status: string; count: number };

type RecentRun = {
  id: string;
  status: string;
  tokens: number;
  latencyMs?: number;
  createdAt: string;
  task: string;
};

type ObservabilityPayload = {
  runs: RunStats;
  tokens: TokenStats;
  latency: LatencyStats;
  tools: ToolCount[];
  approvals: ApprovalCount[];
  recent: RecentRun[];
};

/** 空结构：DB 未配置 / 查询失败时仍返回可渲染的形状。 */
function emptyPayload(): ObservabilityPayload {
  return {
    runs: { total: 0, done: 0, error: 0, running: 0 },
    tokens: { total: 0, avg: 0 },
    latency: { avgMs: 0, p95Ms: 0 },
    tools: [],
    approvals: [],
    recent: [],
  };
}

function unavailable(message: string): Response {
  return Response.json(
    { error: message, ...emptyPayload() },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export async function GET() {
  // trace / 审批在 DB 里，必须请求时执行（cacheComponents 下避免被预渲染）。
  await connection();

  if (!isDatabaseConfigured()) {
    return unavailable("数据库未配置，观测数据不可用");
  }

  const db = getDb();
  if (!db) {
    return unavailable("数据库未配置，观测数据不可用");
  }

  try {
    // 1) 最近 200 条 run（只要聚合需要的字段）。
    const rows = await db.run.findMany({
      orderBy: { createdAt: "desc" },
      take: MAX_RUNS,
      select: {
        id: true,
        task: true,
        status: true,
        tokens: true,
        createdAt: true,
        finishedAt: true,
      },
    });

    const runIds = rows.map((row) => row.id);
    const hasRuns = runIds.length > 0;

    // 2) 这 200 条 run 的工具调用 / 审批状态计数（并发查询）。
    const [toolGroups, approvalGroups] = hasRuns
      ? await Promise.all([
          db.traceEvent.groupBy({
            by: ["tool"],
            where: {
              runId: { in: runIds },
              type: "tool_call",
              tool: { not: null },
            },
            _count: { _all: true },
          }),
          db.approval.groupBy({
            by: ["status"],
            where: { runId: { in: runIds } },
            _count: { _all: true },
          }),
        ])
      : [[], []];

    // 3) run / token 汇总。
    const runs: RunStats = { total: rows.length, done: 0, error: 0, running: 0 };
    let totalTokens = 0;

    for (const row of rows) {
      totalTokens += row.tokens;
      if (row.status === "done") runs.done += 1;
      else if (row.status === "error") runs.error += 1;
      else if (row.status === "running") runs.running += 1;
    }

    // 4) 已完成 run 的耗时（毫秒），P95 用最近秩法。
    const latencies: number[] = [];
    for (const row of rows) {
      if (!row.finishedAt || row.status === "running") continue;
      const ms = row.finishedAt.getTime() - row.createdAt.getTime();
      if (Number.isFinite(ms) && ms >= 0) latencies.push(ms);
    }

    const tokens: TokenStats = {
      total: totalTokens,
      avg: rows.length === 0 ? 0 : Math.round(totalTokens / rows.length),
    };

    const latency: LatencyStats = {
      avgMs: Math.round(average(latencies)),
      p95Ms: Math.round(percentile(latencies, 0.95)),
    };

    const tools: ToolCount[] = toolGroups
      .flatMap((group) =>
        typeof group.tool === "string" && group.tool
          ? [{ tool: group.tool, count: group._count._all }]
          : [],
      )
      .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));

    const approvals: ApprovalCount[] = approvalGroups
      .map((group) => ({ status: group.status, count: group._count._all }))
      .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));

    // 5) 最近 run 摘要（前端可选渲染；不在核心契约里）。
    const recent: RecentRun[] = rows.slice(0, RECENT_RUNS).map((row) => {
      const item: RecentRun = {
        id: row.id,
        status: row.status,
        tokens: row.tokens,
        createdAt: row.createdAt.toISOString(),
        task: row.task,
      };
      if (row.finishedAt && row.status !== "running") {
        const ms = row.finishedAt.getTime() - row.createdAt.getTime();
        if (Number.isFinite(ms) && ms >= 0) item.latencyMs = ms;
      }
      return item;
    });

    const payload: ObservabilityPayload = {
      runs,
      tokens,
      latency,
      tools,
      approvals,
      recent,
    };

    return Response.json(payload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    logDbError("聚合观测数据", error);
    return unavailable("观测数据读取失败");
  }
}
