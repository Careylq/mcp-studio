/**
 * M6 trace 存储：一次 Agent run 的全部事件（内存 + Postgres 持久化）。
 *
 * 契约见 `09-项目二-MCP-Studio/09-M4-设计.md`、`11-M5-设计.md`、`13-M6-设计.md`：
 * - Run / TraceEvent 类型
 * - 内存存储挂在 globalThis 上（Next dev 热更新不会丢），最多保留 50 条
 * - **M6 持久化**：live SSE 仍读内存（低延迟），同时把 run / events 写进 Postgres
 *   （表 `McpRun` / `McpTraceEvent`）：
 *   - `createRun` → 后台 upsert run 行（running）
 *   - `finishRun` → 后台事务：upsert run + 批量插入全部 events（幂等，skipDuplicates）
 *     + upsert 本次 run 的审批单快照
 *   - `listRunSummariesPersisted` / `getRunPersisted` → DB 优先，DB 不可用或未命中回退内存
 * - 没有配置 `DATABASE_URL` 时（单元测试 / 纯本地）自动退化为纯内存，行为同 M5。
 *
 * 说明：
 * - 存储挂 globalThis 而不是模块级变量，是因为 Next dev 的 HMR 会重新执行本模块；
 *   放在 globalThis 上才能保证不同 route handler / 热更新之间看到同一份数据。
 * - 对外返回的都是副本，避免调用方直接改坏内存里的 run（appendEvent / finishRun 除外，
 *   它们只能通过本模块的函数改）。
 * - 进程重启后内存清空，run id 自增序号从 DB 里已有的 `run_<n>` 最大值续上
 *   （`ensureTraceStoreSeeded`，由 POST /api/runs 在创建 run 前 await），避免新 run
 *   覆盖同 id 的历史行。
 * - M5 新增 `approval_request` / `approval_decision` 事件类型：
 *   - `approval_request`：`{ tool, args, approvalId, risk, reason }`
 *   - `approval_decision`：`{ approvalId, decision: "approve" | "deny", tool }`
 */

import { Prisma } from "@prisma/client";

import type { RiskLevel } from "@/lib/policy";
import { approvalDbData, listApprovals, type ApprovalDecision } from "@/lib/approvals";
import { enqueueDbWrite, flushDbWrites, getDb, logDbError } from "@/lib/db";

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
  /** M6：本次 run 关联的 Skill id（普通 run 为 undefined）。 */
  skillId?: string;
};

/** `GET /api/runs` 的列表项（不含 events，避免列表响应过大）。 */
export type RunSummary = {
  id: string;
  task: string;
  status: RunStatus;
  tokens: number;
  createdAt: string;
  eventCount: number;
  /** M6：关联的 Skill id（仅 skill run 才有该字段）。 */
  skillId?: string;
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

// ── DB 行 ↔ 内存对象的映射 ─────────────────────────────────────────────────

type DbRunRow = Prisma.RunGetPayload<Record<string, never>>;
type DbRunWithEvents = Prisma.RunGetPayload<{ include: { events: true } }>;
type DbEventRow = Prisma.TraceEventGetPayload<Record<string, never>>;

/** 任意 JSON 值转成 Prisma 可写的 JSON 输入（过滤 undefined / 不可序列化值）。 */
function toJsonInput(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    return parsed as Prisma.InputJsonValue;
  } catch {
    return String(value) as Prisma.InputJsonValue;
  }
}

function jsonOrDbNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const input = toJsonInput(value);
  return input === undefined ? Prisma.DbNull : input;
}

function runRowData(run: Run): Omit<Prisma.RunUncheckedCreateInput, "id"> {
  const data: Omit<Prisma.RunUncheckedCreateInput, "id"> = {
    skillId: run.skillId ?? null,
    task: run.task,
    serverIds: run.serverIds as Prisma.InputJsonValue,
    status: run.status,
    final: run.final ?? null,
    tokens: run.tokens,
    createdAt: new Date(run.createdAt),
    finishedAt: run.finishedAt ? new Date(run.finishedAt) : null,
  };
  return data;
}

function eventRowData(runId: string, event: TraceEvent) {
  const data: Prisma.TraceEventUncheckedCreateInput = {
    id: event.id,
    runId,
    seq: event.seq,
    type: event.type,
    tool: event.tool ?? null,
    args: jsonOrDbNull(event.args),
    result: jsonOrDbNull(event.result),
    text: event.text ?? null,
    latencyMs: event.latencyMs ?? null,
    tokens: event.tokens ?? null,
    error: event.error ?? null,
    approvalId: event.approvalId ?? null,
    risk: event.risk ?? null,
    reason: event.reason ?? null,
    decision: event.decision ?? null,
    createdAt: new Date(event.createdAt),
  };
  return data;
}

function rowToTraceEvent(row: DbEventRow): TraceEvent {
  return {
    id: row.id,
    runId: row.runId,
    seq: row.seq,
    type: row.type as TraceEventType,
    tool: row.tool ?? undefined,
    args: row.args ?? undefined,
    result: row.result ?? undefined,
    text: row.text ?? undefined,
    latencyMs: row.latencyMs ?? undefined,
    tokens: row.tokens ?? undefined,
    error: row.error ?? undefined,
    approvalId: row.approvalId ?? undefined,
    risk: (row.risk ?? undefined) as RiskLevel | undefined,
    reason: row.reason ?? undefined,
    decision: (row.decision ?? undefined) as ApprovalDecision | undefined,
    createdAt: row.createdAt.toISOString(),
  };
}

function rowToRun(row: DbRunWithEvents): Run {
  const run: Run = {
    id: row.id,
    task: row.task,
    serverIds: Array.isArray(row.serverIds)
      ? row.serverIds.filter((item): item is string => typeof item === "string")
      : [],
    status: row.status as RunStatus,
    events: [...row.events]
      .sort((a, b) => a.seq - b.seq)
      .map(rowToTraceEvent),
    tokens: row.tokens,
    createdAt: row.createdAt.toISOString(),
  };
  if (row.final !== null) run.final = row.final;
  if (row.finishedAt !== null) run.finishedAt = row.finishedAt.toISOString();
  if (row.skillId !== null) run.skillId = row.skillId;
  return run;
}

function rowToRunSummary(row: DbRunRow & { _count: { events: number } }): RunSummary {
  const summary: RunSummary = {
    id: row.id,
    task: row.task,
    status: row.status as RunStatus,
    tokens: row.tokens,
    createdAt: row.createdAt.toISOString(),
    eventCount: row._count.events,
  };
  if (row.skillId !== null) summary.skillId = row.skillId;
  return summary;
}

function summarizeMemoryRun(run: Run): RunSummary {
  const summary: RunSummary = {
    id: run.id,
    task: run.task,
    status: run.status,
    tokens: run.tokens,
    createdAt: run.createdAt,
    eventCount: run.events.length,
  };
  if (run.skillId) summary.skillId = run.skillId;
  return summary;
}

/**
 * 进程启动后第一次创建 run 前，从 DB 里已有的 run / event 自增序号续号。
 *
 * 背景：内存序号重启后从 0 开始。若不续号：
 * - 新 run 用 `run_1` 会 upsert 覆盖上一进程的历史 run；
 * - 新 event 用 `evt_1` 会和历史行的主键冲突，`createMany({ skipDuplicates })`
 *   会把它们全部静默跳过（run 行有、events 为空的 bug）。
 *
 * 由 POST /api/runs 在 `createRun` 前 await；DB 未配置 / 查询失败时保持内存序号。
 */
const SEED_KEY = "__mcpStudioRunSeqSeed__" as const;

type GlobalWithSeed = typeof globalThis & {
  [SEED_KEY]?: Promise<void>;
};

async function fetchMaxSeq(
  db: NonNullable<ReturnType<typeof getDb>>,
  table: "McpRun" | "McpTraceEvent",
  prefix: "run_" | "evt_",
): Promise<number> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const rows = await db.$queryRawUnsafe<
        Array<{ maxSeq: number | bigint | null }>
      >(
        `SELECT COALESCE(MAX(CAST(SUBSTRING("id" FROM ${prefix.length + 1}) AS INTEGER)), 0) AS "maxSeq"
           FROM "${table}"
          WHERE "id" ~ '^${prefix}[0-9]+$'`,
      );
      const maxSeq = Number(rows[0]?.maxSeq ?? 0);
      return Number.isFinite(maxSeq) ? maxSeq : 0;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
      }
    }
  }

  throw lastError;
}

export function ensureTraceStoreSeeded(): Promise<void> {
  const db = getDb();
  if (!db) return Promise.resolve();

  const scope = globalThis as GlobalWithSeed;
  if (!scope[SEED_KEY]) {
    const seeding = (async () => {
      const store = getStore();

      try {
        const [maxRun, maxEvent] = await Promise.all([
          fetchMaxSeq(db, "McpRun", "run_"),
          fetchMaxSeq(db, "McpTraceEvent", "evt_"),
        ]);
        store.runSeq = Math.max(store.runSeq, maxRun);
        store.eventSeq = Math.max(store.eventSeq, maxEvent);
      } catch (error) {
        logDbError(
          "初始化 trace 序号失败（拒绝创建新 run，避免覆盖历史）",
          error,
        );
        throw error;
      }
    })();

    // 失败时清掉缓存让下一次请求重试；绝不带着 seq=0 继续覆盖历史。
    scope[SEED_KEY] = seeding.catch((error) => {
      delete scope[SEED_KEY];
      throw error;
    });
  }

  return scope[SEED_KEY];
}

// ── 内存 API（同步；runtime / 单元测试用）───────────────────────────────────

/**
 * 新建一条 running 状态的 run。
 * 超过 MAX_RUNS 时删除最早创建的 run（历史里最旧的那条）。
 */
export function createRun(input: {
  task: string;
  serverIds: string[];
  skillId?: string;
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
  if (input.skillId) run.skillId = input.skillId;

  store.runs.set(run.id, run);

  while (store.runs.size > MAX_RUNS) {
    const oldest = store.runs.keys().next();
    if (oldest.done) break;
    store.runs.delete(oldest.value);
  }

  persistRunCreate(run);

  return cloneRun(run);
}

/** 后台写 run 行（running）。失败只记日志，run 仍可只在内存里跑完。 */
function persistRunCreate(run: Run): void {
  const snapshot = cloneRun(run);
  enqueueDbWrite(`run:${run.id}`, `写入 run ${run.id}`, async (db) => {
    const data = runRowData(snapshot);
    await db.run.upsert({
      where: { id: snapshot.id },
      create: { id: snapshot.id, ...data },
      update: data,
    });
  });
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
  return summarizeMemoryRun(run);
}

/**
 * 结束 run：写入终态 / final / finishedAt，并把 run + 全部 events + 审批快照落库。
 * 已经在 running 之外的终态时保持第一次的 status（避免重复覆盖）。
 *
 * 持久化是后台任务；HTTP 层在 SSE `done` 之前调用 `flushDbWrites()` 保证落库完成。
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

  persistRunFinish(run);

  return cloneRun(run);
}

/** 后台事务：run + 全部 events + 审批单快照。 */
function persistRunFinish(run: Run): void {
  const snapshot = cloneRun(run);
  enqueueDbWrite(`run:${run.id}`, `持久化 run ${run.id} 的 trace`, async (db) => {
    const data = runRowData(snapshot);
    await db.$transaction(async (tx) => {
      await tx.run.upsert({
        where: { id: snapshot.id },
        create: { id: snapshot.id, ...data },
        update: data,
      });

      if (snapshot.events.length > 0) {
        await tx.traceEvent.createMany({
          data: snapshot.events.map((event) => eventRowData(snapshot.id, event)),
          skipDuplicates: true,
        });
      }

      // 审批单在 decide / timeout 时已各自写库；这里再 upsert 一次快照兜底。
      for (const approval of listApprovals({ runId: snapshot.id })) {
        const approvalData = approvalDbData(approval);
        await tx.approval.upsert({
          where: { id: approval.id },
          create: { id: approval.id, ...approvalData },
          update: approvalData,
        });
      }
    });
  });
}

// ── DB 优先读 API（HTTP 层用）──────────────────────────────────────────────

/**
 * 列表：DB 优先（重启后仍有历史），DB 不可用 / 失败时回退内存；
 * 内存里刚创建但还没落库的 run 合并到最前面。
 */
export async function listRunSummariesPersisted(): Promise<RunSummary[]> {
  const memorySummaries = listRuns().map(summarizeMemoryRun);
  const db = getDb();
  if (!db) return memorySummaries;

  // 先等后台写队列清空，避免刚结束的 run 还没进 DB。
  await flushDbWrites();

  try {
    const rows = await db.run.findMany({
      orderBy: { createdAt: "desc" },
      take: MAX_RUNS,
      include: { _count: { select: { events: true } } },
    });
    const known = new Set(memorySummaries.map((summary) => summary.id));
    const dbSummaries = rows
      .filter((row) => !known.has(row.id))
      .map(rowToRunSummary);
    return [...memorySummaries, ...dbSummaries];
  } catch (error) {
    logDbError("读取 run 列表", error);
    return memorySummaries;
  }
}

/**
 * 单条 run：DB 优先（含 events），DB 未命中回退内存（刚创建 / 尚未落库）。
 */
export async function getRunPersisted(runId: string): Promise<Run | undefined> {
  const db = getDb();
  if (db) {
    await flushDbWrites(`run:${runId}`);
    try {
      const row = await db.run.findUnique({
        where: { id: runId },
        include: { events: { orderBy: { seq: "asc" } } },
      });
      if (row) {
        const fromDb = rowToRun(row);
        const fromMemory = getRun(runId);

        // write-behind 失败时 DB 可能残留 running/0 events 的陈旧行；
        // 内存里有更新的终态或更多事件时，以内存为准（重启后再以 DB 为准）。
        if (fromMemory) {
          const dbStale =
            fromDb.status === "running" && fromMemory.status !== "running";
          const memoryHasMore = fromMemory.events.length > fromDb.events.length;
          if (dbStale || memoryHasMore) return fromMemory;
        }

        return fromDb;
      }
    } catch (error) {
      logDbError(`读取 run ${runId}`, error);
    }
  }
  return getRun(runId);
}

/**
 * 清空全部 trace（测试 / 本地调试用，不暴露给 HTTP）。
 * 注意：只清内存，不删 DB 历史。
 */
export function clearRuns(): void {
  const store = getStore();
  store.runs.clear();
  store.runSeq = 0;
  store.eventSeq = 0;
}
