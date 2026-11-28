/**
 * M5 审批单存储（进程内存版）。
 *
 * 契约见 `09-项目二-MCP-Studio/11-M5-设计.md`：
 * - `createApproval({ runId, tool, args, risk, reason })` → `{ id, promise }`
 * - runtime `await approval.promise`：`true` = 批准执行，`false` = 拒绝执行
 * - `resolveApproval(id, "approve" | "deny")`：人工决定；重复决定返回 false
 * - 5 分钟未决定 → 自动 deny（超时后 `timedOut` 标记在审批单上）
 * - `getApproval` / `listApprovals`：给 `GET /api/approvals/[id]` 与调试用
 *
 * 实现要点：
 * - 状态挂 `globalThis`：Next dev 的 HMR 会重新执行本模块，挂全局才能让不同
 *   route handler 看到同一份审批单（与 `lib/trace.ts` 同一策略）。
 * - promise 的 resolver 与 5 分钟定时器保存在内部 Map，不随 `getApproval` 暴露。
 * - 已处理的审批单保留一段时间（30 分钟 / 最多 200 条），供前端刷新恢复状态。
 *
 * M6 持久化（13-M6-设计.md）：
 * - createApproval → 后台 insert `McpApproval`（pending）；
 * - resolveApproval（人工决定 / 超时）→ 后台 update（approved / denied + timedOut）；
 *   写任务串行排队，按 run 结束时 `flushDbWrites()` 可保证 SSE done 前落库。
 * - 进程重启后内存里的 pending 无法恢复：模块首次加载时把 DB 里遗留的 pending
 *   标记为 `expired`（只做一次，避免误伤本进程新创建的审批）。
 * - 审批自增 id（`ap_<n>`）在首次创建前从 DB 续号（`ensureApprovalStoreSeeded`），
 *   防止重启后 `ap_1` 覆盖历史行。
 */

import { Prisma } from "@prisma/client";

import type { RiskLevel } from "@/lib/policy";
import { enqueueDbWrite, getDb, logDbError } from "@/lib/db";

/** 人工决定：批准 / 拒绝。 */
export type ApprovalDecision = "approve" | "deny";

/** 审批单状态。`expired` 只出现在 DB：进程重启后遗留的 pending 会被标记为过期。 */
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

/** 审批单（对外返回的纯数据副本，不含 promise / timer）。 */
export type Approval = {
  /** 审批单 id，`ap_<自增>`，进程内唯一。 */
  id: string;
  /** 发起审批的 run。 */
  runId: string;
  /** 待执行的工具名。 */
  tool: string;
  /** 工具参数（模型给出的原始 JSON 对象）。 */
  args: unknown;
  /** 策略判定的风险等级。 */
  risk: RiskLevel;
  /** 策略给出的理由，展示在审批弹窗里。 */
  reason: string;
  status: ApprovalStatus;
  /** 已决定时的决定；pending 时为 undefined。 */
  decision?: ApprovalDecision;
  createdAt: string;
  /** 超时时间点（createdAt + 5 分钟）。 */
  expiresAt: string;
  /** 已决定时间。 */
  decidedAt?: string;
  /** 是否因 5 分钟超时被自动拒绝。 */
  timedOut?: boolean;
};

/** `createApproval` 的入参。 */
export type CreateApprovalInput = {
  runId: string;
  tool: string;
  args?: unknown;
  risk: RiskLevel;
  reason: string;
};

/** `createApproval` 的返回值：id + 等待人工决定的 promise。 */
export type PendingApproval = {
  id: string;
  /** resolve 为 true（批准执行）/ false（拒绝或超时）。 */
  promise: Promise<boolean>;
  /** 审批单快照（给 runtime 记 trace / 推 SSE 用）。 */
  approval: Approval;
};

/** 审批超时：5 分钟未决定 → 自动 deny。 */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

/** 已处理的审批单保留时长：30 分钟（前端刷新还能查到状态）。 */
const RETENTION_MS = 30 * 60_000;

/** 内存里最多保留多少条审批单；超出后删除最早的。 */
export const MAX_APPROVALS = 200;

const STORE_KEY = "__mcpStudioApprovals__" as const;

type ApprovalEntry = {
  approval: Approval;
  /** promise 的 resolver：true = approve，false = deny。 */
  resolve: (approved: boolean) => void;
  /** 5 分钟超时定时器；已决定时清除。 */
  timer?: ReturnType<typeof setTimeout>;
};

type ApprovalStore = {
  approvals: Map<string, ApprovalEntry>;
  /** 审批单 id 自增序号。 */
  seq: number;
};

type GlobalWithApprovals = typeof globalThis & {
  [STORE_KEY]?: ApprovalStore;
};

const globalScope = globalThis as GlobalWithApprovals;

function getStore(): ApprovalStore {
  let store = globalScope[STORE_KEY];
  if (!store) {
    store = { approvals: new Map(), seq: 0 };
    globalScope[STORE_KEY] = store;
  }
  return store;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 审批超时时长。
 *
 * 默认 5 分钟；允许用 `APPROVAL_TIMEOUT_MS` 环境变量覆盖，仅用于 QA / 单元测试
 * （等 5 分钟太慢），生产不要设置。
 */
function timeoutMs(): number {
  const raw = Number(process.env.APPROVAL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : APPROVAL_TIMEOUT_MS;
}

/** Node 下的 timer 支持 unref：不因为一个待审批的 5 分钟定时器拖住进程退出。 */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

/** 对外返回的审批单副本。 */
function cloneApproval(approval: Approval): Approval {
  return { ...approval };
}

// ── DB 持久化 ───────────────────────────────────────────────────────────────

/**
 * 审批单 → `McpApproval` 行数据。
 * 导出给 `lib/trace.ts` 在 run 结束时 upsert 审批快照（兜底）。
 */
export function approvalDbData(
  approval: Approval,
): Omit<Prisma.ApprovalUncheckedCreateInput, "id"> {
  return {
    runId: approval.runId,
    tool: approval.tool,
    args: toJsonInput(approval.args),
    risk: approval.risk,
    reason: approval.reason ?? null,
    status: approval.status,
    decision: approval.decision ?? null,
    timedOut: approval.timedOut ?? false,
    createdAt: new Date(approval.createdAt),
    decidedAt: approval.decidedAt ? new Date(approval.decidedAt) : null,
  };
}

/** 任意 JSON 值转成 Prisma 可写的 JSON 输入。 */
function toJsonInput(value: unknown): Prisma.InputJsonValue {
  try {
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
  } catch {
    return String(value) as Prisma.InputJsonValue;
  }
}

/** 后台写一行审批单（insert / update 都用 upsert，天然幂等）。 */
function persistApproval(approval: Approval): void {
  const snapshot = cloneApproval(approval);
  enqueueDbWrite(`approval:${approval.id}`, `写入审批单 ${approval.id}`, async (db) => {
    const data = approvalDbData(snapshot);
    await db.approval.upsert({
      where: { id: snapshot.id },
      create: { id: snapshot.id, ...data },
      update: data,
    });
  });
}

/**
 * 进程启动时一次性清理：DB 里遗留的 pending 审批单标记为 expired。
 *
 * 只在本模块首次加载（≈ 进程启动 / dev 首次编译）执行一次；挂 globalThis 防止
 * Next dev HMR 重复执行。查询失败只记日志，不影响审批功能。
 */
const HOUSEKEEPING_KEY = "__mcpStudioApprovalHousekeeping__" as const;

type GlobalWithHousekeeping = typeof globalThis & {
  [HOUSEKEEPING_KEY]?: boolean;
};

function markStalePendingApprovalsExpiredOnce(): void {
  const db = getDb();
  if (!db) return;

  const scope = globalThis as GlobalWithHousekeeping;
  if (scope[HOUSEKEEPING_KEY]) return;
  scope[HOUSEKEEPING_KEY] = true;

  void db.approval
    .updateMany({
      where: { status: "pending" },
      data: { status: "expired" },
    })
    .catch((error: unknown) => {
      logDbError("清理遗留 pending 审批", error);
    });
}

markStalePendingApprovalsExpiredOnce();

/**
 * 从 DB 里已有的 `ap_<n>` 续上自增序号（进程重启后防止 id 冲突）。
 * 由 POST /api/runs 在 runAgent 前 await（runtime 内部也会 await 一次，promise 缓存）。
 */
const SEED_KEY = "__mcpStudioApprovalSeqSeed__" as const;

type GlobalWithSeed = typeof globalThis & {
  [SEED_KEY]?: Promise<void>;
};

export function ensureApprovalStoreSeeded(): Promise<void> {
  const db = getDb();
  if (!db) return Promise.resolve();

  const scope = globalThis as GlobalWithSeed;
  if (!scope[SEED_KEY]) {
    scope[SEED_KEY] = (async () => {
      try {
        const rows = await db.$queryRawUnsafe<
          Array<{ maxSeq: number | bigint | null }>
        >(
          `SELECT COALESCE(MAX(CAST(SUBSTRING("id" FROM 4) AS INTEGER)), 0) AS "maxSeq"
             FROM "McpApproval"
            WHERE "id" ~ '^ap_[0-9]+$'`,
        );
        const maxSeq = Number(rows[0]?.maxSeq ?? 0);
        const store = getStore();
        if (Number.isFinite(maxSeq) && store.seq < maxSeq) {
          store.seq = maxSeq;
        }
      } catch (error) {
        logDbError("初始化审批单序号", error);
      }
    })();
  }
  return scope[SEED_KEY];
}

/**
 * 清理不再需要的审批单：已处理超过 RETENTION_MS 的删除；
 * 总量超过 MAX_APPROVALS 时从最早的开始删（pending 的尽量保留）。
 */
function prune(store: ApprovalStore): void {
  const now = Date.now();

  for (const [id, entry] of store.approvals) {
    const { status, decidedAt } = entry.approval;
    if (status === "pending" || !decidedAt) continue;
    if (now - Date.parse(decidedAt) > RETENTION_MS) {
      store.approvals.delete(id);
    }
  }

  while (store.approvals.size > MAX_APPROVALS) {
    const oldest = store.approvals.keys().next();
    if (oldest.done) break;
    store.approvals.delete(oldest.value);
  }
}

/**
 * 创建一条待审批记录。
 *
 * 返回值里的 `promise` 在以下三种情况 settle：
 * - `resolveApproval(id, "approve")` → true
 * - `resolveApproval(id, "deny")`    → false
 * - 5 分钟超时                        → false（审批单标记 timedOut）
 */
export function createApproval(input: CreateApprovalInput): PendingApproval {
  const store = getStore();
  prune(store);

  const id = `ap_${++store.seq}`;
  const createdAt = nowIso();
  const timeout = timeoutMs();

  const approval: Approval = {
    id,
    runId: input.runId,
    tool: input.tool,
    args: input.args ?? {},
    risk: input.risk,
    reason: input.reason,
    status: "pending",
    createdAt,
    expiresAt: new Date(Date.now() + timeout).toISOString(),
  };

  let settle!: (approved: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    settle = resolve;
  });

  const timer = setTimeout(() => {
    // 超时自动拒绝：状态记为 denied + timedOut，runtime 会拿到 false。
    resolveApproval(id, "deny", { timedOut: true });
  }, timeout);
  unrefTimer(timer);

  store.approvals.set(id, { approval, resolve: settle, timer });

  // M6：pending 审批单落库（后台写；run 结束时 flushDbWrites 会等到完成）。
  // 注意必须在 set 之后：审批快照/超时逻辑都从内存 store 读。
  persistApproval(approval);

  return { id, promise, approval: cloneApproval(approval) };
}

/**
 * 对审批单作出决定。
 *
 * @returns true = 本次调用完成了决定；false = 未知 id 或已处理过（重复决定）。
 */
export function resolveApproval(
  id: string,
  decision: ApprovalDecision,
  options?: { timedOut?: boolean },
): boolean {
  const entry = getStore().approvals.get(id);
  if (!entry) return false;
  if (entry.approval.status !== "pending") return false;

  if (entry.timer) clearTimeout(entry.timer);

  entry.approval.status = decision === "approve" ? "approved" : "denied";
  entry.approval.decision = decision;
  entry.approval.decidedAt = nowIso();
  if (options?.timedOut) entry.approval.timedOut = true;

  // M6：决定的最终状态落库（后台写，串行排队）。
  persistApproval(entry.approval);

  entry.resolve(decision === "approve");
  return true;
}

/** 读取审批单副本；不存在返回 undefined。 */
export function getApproval(id: string): Approval | undefined {
  const entry = getStore().approvals.get(id);
  return entry ? cloneApproval(entry.approval) : undefined;
}

/**
 * 列出审批单副本（新的在前）。
 * 可选按 runId / status 过滤，方便前端按 run 恢复审批状态。
 */
export function listApprovals(filter?: {
  runId?: string;
  status?: ApprovalStatus;
}): Approval[] {
  const all = [...getStore().approvals.values()].map((entry) =>
    cloneApproval(entry.approval),
  );
  const filtered = filter
    ? all.filter(
        (approval) =>
          (filter.runId === undefined || approval.runId === filter.runId) &&
          (filter.status === undefined || approval.status === filter.status),
      )
    : all;
  return filtered.reverse();
}

/** 校验请求体里的 decision 是否是合法值。 */
export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === "approve" || value === "deny";
}

/** 清空全部审批单（测试 / 本地调试用）：pending 的一律按 deny 收尾。 */
export function clearApprovals(): void {
  const store = getStore();
  for (const entry of store.approvals.values()) {
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.approval.status === "pending") {
      entry.approval.status = "denied";
      entry.approval.decision = "deny";
      entry.approval.decidedAt = nowIso();
      entry.resolve(false);
    }
  }
  store.approvals.clear();
  store.seq = 0;
}
