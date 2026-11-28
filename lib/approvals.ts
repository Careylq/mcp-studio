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
 * - 已处理的审批单保留一段时间（30 分钟 / 最多 200 条），供前端刷新恢复状态；
 *   M6 改用持久化存储。
 */

import type { RiskLevel } from "@/lib/policy";

/** 人工决定：批准 / 拒绝。 */
export type ApprovalDecision = "approve" | "deny";

/** 审批单状态。 */
export type ApprovalStatus = "pending" | "approved" | "denied";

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
