/**
 * lib/approvals 审批单存储单元测试（node:test + tsx）。
 *
 * 覆盖 M5 契约（11-M5-设计.md 第二节、12-M5-验收.md 第二节「审批」）：
 * - createApproval → { id: ap_<n>, promise, approval(pending 快照) }
 * - resolveApproval("approve" | "deny") → promise 结算 true / false；重复决定返回 false
 * - 超时自动 deny（用 APPROVAL_TIMEOUT_MS=120 加速；production 默认 5 分钟）
 * - getApproval / listApprovals（新的在前、按 runId / status 过滤、返回副本）
 * - clearApprovals 清空并让 pending 的 promise 结算为 false
 *
 * 存储挂在 globalThis 上（与 lib/trace 同一策略），用例之间用 clearApprovals 重置；
 * beforeEach 同时清掉 APPROVAL_TIMEOUT_MS，避免上一条用例的超时设置泄漏到下一条。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  APPROVAL_TIMEOUT_MS,
  MAX_APPROVALS,
  clearApprovals,
  createApproval,
  getApproval,
  isApprovalDecision,
  listApprovals,
  resolveApproval,
} from "../lib/approvals";

beforeEach(() => {
  delete process.env.APPROVAL_TIMEOUT_MS;
  clearApprovals();
});

/** 等待 ms 毫秒（用于验证「即时决定后超时定时器已被清除」）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isIsoString(value: string): boolean {
  return typeof value === "string" && new Date(value).toISOString() === value;
}

/** 创建一个默认的待审批单，参数可按需覆盖。 */
function create(overrides: Partial<Parameters<typeof createApproval>[0]> = {}) {
  return createApproval({
    runId: "run_1",
    tool: "deploy",
    args: { env: "staging", version: "v1.2.3" },
    risk: "high",
    reason: "属于上线/回滚类高危操作，需要人工审批",
    ...overrides,
  });
}

// ── 常量 ────────────────────────────────────────────────────────────────────

test("APPROVAL_TIMEOUT_MS 为 5 分钟（契约默认值）", () => {
  assert.equal(APPROVAL_TIMEOUT_MS, 5 * 60_000);
});

test("MAX_APPROVALS 上限为 200 条", () => {
  assert.equal(MAX_APPROVALS, 200);
});

// ── createApproval ──────────────────────────────────────────────────────────

test("createApproval：返回 ap_<n> id、pending 快照与未结算的 promise", async () => {
  const pending = create();

  assert.match(pending.id, /^ap_\d+$/);
  assert.equal(pending.approval.id, pending.id);
  assert.equal(pending.approval.runId, "run_1");
  assert.equal(pending.approval.tool, "deploy");
  assert.deepEqual(pending.approval.args, { env: "staging", version: "v1.2.3" });
  assert.equal(pending.approval.risk, "high");
  assert.ok(pending.approval.reason.length > 0);
  assert.equal(pending.approval.status, "pending");
  assert.equal(pending.approval.decision, undefined, "pending 时不应有决定");
  assert.equal(pending.approval.decidedAt, undefined);
  assert.ok(isIsoString(pending.approval.createdAt), "createdAt 应为 ISO 字符串");
  assert.ok(isIsoString(pending.approval.expiresAt), "expiresAt 应为 ISO 字符串");
  assert.ok(
    Date.parse(pending.approval.expiresAt) > Date.parse(pending.approval.createdAt),
    "expiresAt 应晚于 createdAt",
  );

  // promise 未结算：用 microtask 竞争确认，避免真的等 5 分钟。
  const settled = await Promise.race([
    pending.promise.then(() => "settled"),
    Promise.resolve("pending"),
  ]);
  assert.equal(settled, "pending");

  // 起来但不结算的 promise 不应拖住进程：清空会 resolve(false)。
  clearApprovals();
  assert.equal(await pending.promise, false);
});

test("createApproval：args 省略时回退空对象；id 按 ap_<n> 自增", () => {
  const first = createApproval({
    runId: "run_1",
    tool: "deploy",
    risk: "high",
    reason: "r",
  });
  const second = create({ runId: "run_2" });

  assert.deepEqual(first.approval.args, {});
  assert.equal(first.id, "ap_1");
  assert.equal(second.id, "ap_2");
  assert.deepEqual(getApproval(first.id)?.args, {});
});

test("createApproval：getApproval 返回副本，外部修改不影响存储", () => {
  const pending = create();
  const snapshot = getApproval(pending.id);

  assert.ok(snapshot);
  assert.notEqual(snapshot, pending.approval, "应返回新副本");
  snapshot.status = "approved";
  snapshot.decision = "approve";
  snapshot.runId = "被改掉的 run";

  const stored = getApproval(pending.id);
  assert.ok(stored);
  assert.equal(stored.status, "pending");
  assert.equal(stored.runId, "run_1");
});

// ── resolveApproval：approve / deny ─────────────────────────────────────────

test("resolveApproval(approve)：promise → true，状态 approved + decision + decidedAt", async () => {
  const pending = create();
  const startedAt = Date.now();

  assert.equal(resolveApproval(pending.id, "approve"), true);
  assert.equal(await pending.promise, true, "批准后 promise 应 resolve 为 true");

  const approval = getApproval(pending.id);
  assert.ok(approval);
  assert.equal(approval.status, "approved");
  assert.equal(approval.decision, "approve");
  assert.equal(approval.timedOut, undefined, "人工批准不应标记超时");
  assert.ok(approval.decidedAt && isIsoString(approval.decidedAt));
  assert.ok(Date.parse(approval.decidedAt) >= startedAt - 1_000);
});

test("resolveApproval(deny)：promise → false，状态 denied + decision deny", async () => {
  const pending = create();

  assert.equal(resolveApproval(pending.id, "deny"), true);
  assert.equal(await pending.promise, false, "拒绝后 promise 应 resolve 为 false");

  const approval = getApproval(pending.id);
  assert.ok(approval);
  assert.equal(approval.status, "denied");
  assert.equal(approval.decision, "deny");
  assert.ok(approval.decidedAt && isIsoString(approval.decidedAt));
});

test("resolveApproval：重复决定返回 false，且不覆盖第一次的决定", async () => {
  const pending = create();

  assert.equal(resolveApproval(pending.id, "approve"), true);
  assert.equal(resolveApproval(pending.id, "deny"), false, "重复决定应返回 false");
  assert.equal(resolveApproval(pending.id, "approve"), false, "再次决定也应返回 false");

  const approval = getApproval(pending.id);
  assert.ok(approval);
  assert.equal(approval.status, "approved", "第一次 decide 结果不应被覆盖");
  assert.equal(approval.decision, "approve");
  assert.equal(await pending.promise, true);
});

test("resolveApproval：未知 id 返回 false（不抛错、不影响已有审批单）", () => {
  const pending = create();

  assert.equal(resolveApproval("ap_missing", "approve"), false);
  assert.equal(resolveApproval("", "deny"), false);
  assert.equal(getApproval("ap_missing"), undefined);

  const stored = getApproval(pending.id);
  assert.ok(stored);
  assert.equal(stored.status, "pending", "未知 id 的决定不应误伤其它审批单");
});

test("resolveApproval：即时决定后清除超时定时器，状态不会被改成 timeout deny", async () => {
  process.env.APPROVAL_TIMEOUT_MS = "60";
  try {
    const pending = create();
    assert.equal(resolveApproval(pending.id, "approve"), true);

    // 超过超时时间后状态仍应是人工批准的结果。
    await sleep(150);
    const approval = getApproval(pending.id);
    assert.ok(approval);
    assert.equal(approval.status, "approved");
    assert.equal(approval.timedOut, undefined);
  } finally {
    delete process.env.APPROVAL_TIMEOUT_MS;
  }
});

// ── 超时自动 deny ───────────────────────────────────────────────────────────

test(
  "超时（APPROVAL_TIMEOUT_MS=120）→ promise false，审批单 denied + timedOut",
  { timeout: 5_000 },
  async () => {
    process.env.APPROVAL_TIMEOUT_MS = "120";
    try {
      const startedAt = Date.now();
      const pending = create();

      // createApproval 的超时定时器 unref 了（不拖住进程退出），单测里用一个 ref 的定时器
      // 把事件循环撑到超时触发；否则 node:test 会在事件循环清空时取消用例。
      // createdAt 之后约 120ms 自动 deny。
      const [approved] = await Promise.all([pending.promise, sleep(250)]);
      const elapsed = Date.now() - startedAt;

      assert.equal(approved, false, "超时应自动 deny（promise resolve 为 false）");
      assert.ok(elapsed >= 100, `应等待接近 120ms（实际 ${elapsed}ms）`);

      const approval = getApproval(pending.id);
      assert.ok(approval);
      assert.equal(approval.status, "denied");
      assert.equal(approval.decision, "deny");
      assert.equal(approval.timedOut, true, "超时自动拒绝应标记 timedOut");
      assert.ok(approval.decidedAt && isIsoString(approval.decidedAt));

      // 超时后人工再决定 → false（已处理），不覆盖 timedOut。
      assert.equal(resolveApproval(pending.id, "approve"), false);
      assert.equal(getApproval(pending.id)?.timedOut, true);
    } finally {
      delete process.env.APPROVAL_TIMEOUT_MS;
    }
  },
);

// ── getApproval / listApprovals ─────────────────────────────────────────────

test("listApprovals：新的在前；按 runId / status 过滤", async () => {
  const first = create({ runId: "run_a", tool: "deploy" });
  create({ runId: "run_b", tool: "rollback" });
  create({ runId: "run_a", tool: "deploy" });

  const all = listApprovals();
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((approval) => approval.tool),
    ["deploy", "rollback", "deploy"],
    "listApprovals 应新的在前",
  );

  const runA = listApprovals({ runId: "run_a" });
  assert.equal(runA.length, 2);
  assert.ok(runA.every((approval) => approval.runId === "run_a"));

  assert.equal(listApprovals({ runId: "run_missing" }).length, 0);

  resolveApproval(first.id, "deny");
  const denied = listApprovals({ status: "denied" });
  assert.equal(denied.length, 1);
  assert.equal(denied[0].id, first.id);
  assert.equal(listApprovals({ status: "pending" }).length, 2);
  assert.equal(listApprovals({ runId: "run_a", status: "denied" }).length, 1);
});

test("listApprovals：返回副本数组，修改不影响存储", () => {
  const pending = create();
  const listed = listApprovals();

  listed[0].status = "denied";
  listed.push({ ...listed[0], id: "ap_injected" });

  assert.equal(getApproval(pending.id)?.status, "pending");
  assert.equal(getApproval("ap_injected"), undefined);
  assert.equal(listApprovals().length, 1);
});

// ── clearApprovals ──────────────────────────────────────────────────────────

test("clearApprovals：让 pending 的 promise 结算为 false，并清空存储 / 重置 id 序号", async () => {
  const pending = create();
  clearApprovals();

  assert.equal(await pending.promise, false, "清空时 pending 应按 deny 收尾");
  assert.equal(getApproval(pending.id), undefined);
  assert.equal(listApprovals().length, 0);

  // 序号重置后重新从 ap_1 开始。
  const recreated = create();
  assert.equal(recreated.approval.id, "ap_1");
});

// ── isApprovalDecision ──────────────────────────────────────────────────────

test("isApprovalDecision：只认 approve / deny", () => {
  assert.equal(isApprovalDecision("approve"), true);
  assert.equal(isApprovalDecision("deny"), true);

  for (const value of ["APPROVE", "approved", "denied", "", "yes", "1", 1, null, undefined, {}]) {
    assert.equal(isApprovalDecision(value), false, `${String(value)} 不是合法决定`);
  }
});
