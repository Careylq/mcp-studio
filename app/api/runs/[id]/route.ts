/**
 * GET /api/runs/[id]：返回一次 run 的完整 trace（含 events），用于回放。
 * 认证 / 限流由 middleware 统一处理（未登录 → 401，10 次/分钟）。
 */

import { getRun, getRunPersisted } from "@/lib/trace";
import { connection } from "next/server";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  // DB-first：重启后仍能回放历史 run；DB 不可用/未命中时回退内存。
  await connection();
  const { id } = await params;
  const run = (await getRunPersisted(id)) ?? getRun(id);

  if (!run) {
    return Response.json({ error: "run 不存在" }, { status: 404 });
  }

  return Response.json(run);
}
