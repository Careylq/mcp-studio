/**
 * M5 trace 存储：一次 Agent run 的全部事件（内存版）。
 *
 * 契约见 `09-项目二-MCP-Studio/09-M4-设计.md` 与 `11-M5-设计.md`：
 * - Run / TraceEvent 类型
 * - 内存存储挂在 globalThis 上（Next dev 热更新不会丢），最多保留 50 条
 * - 不持久化：重启进程即丢 trace（M6 再换 Postgres）
 *
 * 说明：
 * - 存储挂 globalThis 而不是模块级变量，是因为 Next dev 的 HMR 会重新执行本模块；
 *   放在 globalThis 上才能保证不同 route handler / 热更新之间看到同一份数据。
 * - 对外返回的都是副本，避免调用方直接改坏内存里的 run（appendEvent / finishRun 除外，
 *   它们只能通过本模块的函数改）。
 * - M5 新增 `approval_request` / `approval_decision` 事件类型：
 *   - `approval_request`：`{ tool, args, approvalId, risk, reason }`
 *   - `approval_decision`：`{ approvalId, decision: "approve" | "deny", tool }`
 */

import type { RiskLevel } from "@/lib/policy";
import type { ApprovalDecision } from "@/lib/approvals";

export type RunStatus = "running" | "done" | "error";

export type TraceEventType =
  | "plan"
  | "tool_call"
  | "tool_result"
  | "error"
  | "final"
  | "approval_request"
  | "approval_decision";

export type TraceEvent = {
  id: string;
  runId: string;
  seq: number;
  type: TraceEventType;
  tool?: string;
  args?: unknown;
  result?: unknown;
  text?: string;
  latencyMs?: number;
  tokens?: number;
  error?: string;
  /** approval_request / approval_decision：关联的审批单 id。 */
  approvalId?: string;
  /** approval_request：策略判定的风险等级。 */
  risk?: RiskLevel;
  /** approval_request：策略给出的理由（展示在审批弹窗）。 */
  reason?: string;
  /** approval_decision：人工决定结果。 */
  decision?: ApprovalDecision;
  createdAt: string;
};

export type Run = {
  id: string;
  task: string;
  serverIds: string[];
  status: RunStatus;
  events: TraceEvent[];
  final?: string;
  tokens: number;
  createdAt: string;
  finishedAt?: string;
};

/** `GET /api/runs` 的列表项（不含 events，避免列表响应过大）。 */
export type RunSummary = {
  id: string;
  task: string;
  status: RunStatus;
  tokens: number;
  createdAt: string;
  eventCount: number;
};

/** 追加事件时由 store 补齐的字段。 */
export type NewTraceEvent = Omit<
  TraceEvent,
  "id" | "runId" | "seq" | "createdAt"
>;

/** 内存里最多保留多少条 run；超出后删除最早创建的。 */
export const MAX_RUNS = 50;

const STORE_KEY = "__mcpStudioRuns__" as const;

type RunStore = {
  /** 按创建顺序保存（Map 的迭代顺序 = 插入顺序）。 */
  runs: Map<string, Run>;
  /** run id 自增序号，保证进程内唯一。 */
  runSeq: number;
  /** event id 自增序号。 */
  eventSeq: number;
};

type GlobalWithRuns = typeof globalThis & {
  [STORE_KEY]?: RunStore;
};

const globalScope = globalThis as GlobalWithRuns;

function getStore(): RunStore {
  let store = globalScope[STORE_KEY];
  if (!store) {
    store = { runs: new Map(), runSeq: 0, eventSeq: 0 };
    globalScope[STORE_KEY] = store;
  }
  return store;
}

function nowIso(): string {
  return new Date().toISOString();
}

function cloneEvent(event: TraceEvent): TraceEvent {
  return { ...event };
}

function cloneRun(run: Run): Run {
  return {
    ...run,
    serverIds: [...run.serverIds],
    events: run.events.map(cloneEvent),
  };
}

/**
 * 新建一条 running 状态的 run。
 * 超过 MAX_RUNS 时删除最早创建的 run（历史里最旧的那条）。
 */
export function createRun(input: {
  task: string;
  serverIds: string[];
}): Run {
  const store = getStore();
  const run: Run = {
    id: `run_${++store.runSeq}`,
    task: input.task,
    serverIds: [...input.serverIds],
    status: "running",
    events: [],
    tokens: 0,
    createdAt: nowIso(),
  };

  store.runs.set(run.id, run);

  while (store.runs.size > MAX_RUNS) {
    const oldest = store.runs.keys().next();
    if (oldest.done) break;
    store.runs.delete(oldest.value);
  }

  return cloneRun(run);
}

/**
 * 追加一个 trace 事件：seq 按 run 内顺序自增，event id 全局自增。
 * run 不存在（例如已被挤出 50 条）时返回 undefined，不抛错。
 */
export function appendEvent(
  runId: string,
  event: NewTraceEvent,
): TraceEvent | undefined {
  const run = getStore().runs.get(runId);
  if (!run) return undefined;

  const stored: TraceEvent = {
    ...event,
    id: `evt_${++getStore().eventSeq}`,
    runId,
    seq: run.events.length + 1,
    createdAt: nowIso(),
  };

  run.events.push(stored);
  run.tokens += event.tokens ?? 0;

  return cloneEvent(stored);
}

/** 读取完整 run（含 events）的副本；不存在返回 undefined。 */
export function getRun(runId: string): Run | undefined {
  const run = getStore().runs.get(runId);
  return run ? cloneRun(run) : undefined;
}

/** 列出全部 run（新的在前），只给读接口用；调用方通常再映射成 RunSummary。 */
export function listRuns(): Run[] {
  return [...getStore().runs.values()].reverse().map(cloneRun);
}

/** run 转列表摘要（不含 events）。 */
export function summarizeRun(run: Run): RunSummary {
  return {
    id: run.id,
    task: run.task,
    status: run.status,
    tokens: run.tokens,
    createdAt: run.createdAt,
    eventCount: run.events.length,
  };
}

/**
 * 结束 run：写入终态 / final / finishedAt。
 * 已经在 running 之外的终态时保持第一次的 status（避免重复覆盖）。
 */
export function finishRun(
  runId: string,
  patch: { status: Exclude<RunStatus, "running">; final?: string },
): Run | undefined {
  const run = getStore().runs.get(runId);
  if (!run) return undefined;

  if (run.status === "running") {
    run.status = patch.status;
    run.finishedAt = nowIso();
  }
  if (patch.final !== undefined) {
    run.final = patch.final;
  }

  return cloneRun(run);
}

/**
 * 清空全部 trace（测试 / 本地调试用，不暴露给 HTTP）。
 */
export function clearRuns(): void {
  const store = getStore();
  store.runs.clear();
  store.runSeq = 0;
  store.eventSeq = 0;
}
