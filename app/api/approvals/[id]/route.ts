/**
 * /api/approvals/[id]：单条审批单的查询与人工决定。
 *
 * 契约见 `09-项目二-MCP-Studio/11-M5-设计.md`：
 *   POST body: { decision: "approve" | "deny" }
 *        200 → { ok: true, approvalId, decision, status }
 *        400 → 请求体 / decision 不合法
 *        404 → 审批单不存在
 *        409 → 审批单已处理（重复决定 / 5 分钟超时已自动拒绝）
 *   GET  200 → 审批单状态（含 pending / approved / denied），用于前端刷新恢复
 *        404 → 审批单不存在
 *
 * 认证 / 限流由 middleware 统一处理：未登录 → 401；POST 30 次/分钟。
 * 审批单在进程内存里（`lib/approvals.ts`），必须请求时读取。
 */

import { connection } from "next/server";
import {
  getApproval,
  isApprovalDecision,
  resolveApproval,
  type Approval,
} from "@/lib/approvals";

type DecisionBody = {
  decision?: unknown;
};

/** GET /api/approvals/[id]：审批单状态（不存在 → 404）。 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // 内存状态，必须请求时执行（cacheComponents 下避免被预渲染）。
  await connection();
  const { id } = await params;
  const approval = getApproval(id);

  if (!approval) {
    return Response.json({ error: "审批不存在" }, { status: 404 });
  }

  // 同时给扁平字段（status / approvalId）和嵌套 approval，前端两种取值方式都能用。
  return Response.json({
    ok: true,
    ...approval,
    approvalId: approval.id,
    approval,
  });
}

/** POST /api/approvals/[id]：提交 approve / deny。 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  let body: DecisionBody;
  try {
    body = (await req.json()) as DecisionBody;
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return Response.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
  }

  if (!isApprovalDecision(body.decision)) {
    return Response.json(
      { error: 'decision 必须是 "approve" 或 "deny"' },
      { status: 400 },
    );
  }

  const decision = body.decision;
  const existing = getApproval(id);

  if (!existing) {
    return Response.json({ error: "审批不存在" }, { status: 404 });
  }

  // 重复决定 / 已被 5 分钟超时自动拒绝 → 409（附带当前状态，前端可据此收尾）。
  if (!resolveApproval(id, decision)) {
    const current: Approval | undefined = getApproval(id);
    return Response.json(
      {
        error: "审批已处理",
        approvalId: id,
        status: current?.status ?? "denied",
        decision: current?.decision,
        timedOut: current?.timedOut ?? false,
      },
      { status: 409 },
    );
  }

  return Response.json({
    ok: true,
    approvalId: id,
    decision,
    status: decision === "approve" ? "approved" : "denied",
  });
}
