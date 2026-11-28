/**
 * M6 数据库接入层（Prisma / Neon Postgres）。
 *
 * 设计约束（见 13-M6-设计.md）：
 * - 与 CodePilot 共用同一个 Neon 库，表名统一 `Mcp*` 前缀（schema 里用 @@map）。
 * - **可选依赖**：本地 / 单元测试 / 没有 DATABASE_URL 时，所有持久化自动降级为
 *   纯内存（M4/M5 行为），不能让 `pnpm test` 或构建因为缺数据库而失败。
 * - Prisma client 挂 `globalThis`：Next dev 的 HMR 会重新执行模块，避免连接池泄漏。
 *
 * 写入策略：业务代码是同步 API（`createRun` / `appendEvent` / `finishRun` 等），
 * 不能 await DB。本模块提供「按 key 串行排队」的后台写队列：
 * - 同一个 run 的 create → finish 保证先后顺序（否则 upsert 并发可能互相覆盖）；
 * - `flushDbWrites()` 在 run 结束、SSE `done` 之前调用，保证「done 时已落库」；
 * - 写失败只记录日志，不影响 Agent run 本身（内存数据仍可读）。
 */

import { PrismaClient } from "@prisma/client";

/** 是否配置了数据库（.env.local / 部署平台注入）。 */
export function isDatabaseConfigured(): boolean {
  const url = process.env.DATABASE_URL;
  return typeof url === "string" && url.trim().length > 0;
}

const CLIENT_KEY = "__mcpStudioPrismaClient__" as const;

type GlobalWithPrisma = typeof globalThis & {
  [CLIENT_KEY]?: PrismaClient;
};

/**
 * 取 Prisma client；未配置 DATABASE_URL 时返回 null（调用方按「无持久化」处理）。
 */
export function getDb(): PrismaClient | null {
  if (!isDatabaseConfigured()) return null;

  const globalScope = globalThis as GlobalWithPrisma;
  if (!globalScope[CLIENT_KEY]) {
    globalScope[CLIENT_KEY] = new PrismaClient({
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });
  }
  return globalScope[CLIENT_KEY];
}

/** 记录持久化错误。默认只 warning（数据库故障不应让 run 失败），避免刷屏。 */
export function logDbError(scope: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[mcp-studio][db] ${scope}失败：${message}`);
}

// ── 串行写队列 ──────────────────────────────────────────────────────────────

const WRITE_QUEUE_KEY = "__mcpStudioDbWrites__" as const;

type WriteQueue = {
  /** key -> 该 key 上最后一个写任务（保证同 key 串行）。 */
  chains: Map<string, Promise<void>>;
  /** 所有尚未完成的写任务。 */
  pending: Set<Promise<void>>;
};

type GlobalWithWrites = typeof globalThis & {
  [WRITE_QUEUE_KEY]?: WriteQueue;
};

function getWriteQueue(): WriteQueue {
  const globalScope = globalThis as GlobalWithWrites;
  if (!globalScope[WRITE_QUEUE_KEY]) {
    globalScope[WRITE_QUEUE_KEY] = { chains: new Map(), pending: new Set() };
  }
  return globalScope[WRITE_QUEUE_KEY];
}

/**
 * 把一个 DB 写任务排到指定 key 的队尾（不 await）。
 *
 * @param key   串行维度，例如 `run:run_1` / `approval:ap_1`。
 * @param scope 出错日志里的操作名。
 * @param task  实际 DB 操作（已保证此前的同 key 写任务完成）。
 */
export function enqueueDbWrite(
  key: string,
  scope: string,
  task: (db: PrismaClient) => Promise<unknown>,
): void {
  const db = getDb();
  if (!db) return;

  const queue = getWriteQueue();
  const previous = queue.chains.get(key) ?? Promise.resolve();

  const next = previous
    .then(() => task(db))
    .then(() => undefined)
    .catch((error: unknown) => {
      logDbError(scope, error);
    });

  queue.chains.set(key, next);
  queue.pending.add(next);

  void next.finally(() => {
    queue.pending.delete(next);
    if (queue.chains.get(key) === next) queue.chains.delete(key);
  });
}

/**
 * 等待后台写任务完成。
 *
 * @param key 只等某个 key（例如某个 run）；省略时等全部（SSE done 前保证落库）。
 */
export async function flushDbWrites(key?: string): Promise<void> {
  const queue = getWriteQueue();

  if (key !== undefined) {
    const chain = queue.chains.get(key);
    if (chain) await chain;
    return;
  }

  // 等待过程中可能又排入新任务（例如条带写），循环直到清空。
  while (queue.pending.size > 0) {
    await Promise.allSettled([...queue.pending]);
  }
}
