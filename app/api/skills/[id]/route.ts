/**
 * `/api/skills/[id]`：Skill 详情 / 更新 / 删除（M6）。
 *
 *   GET    200 → { skill: Skill }      404 → { error }
 *   PUT    body: 部分字段（同 POST，字段都可选） 200 → { skill }  404
 *   DELETE 200 → { ok: true, id }      404
 *   503 → 未配置 DATABASE_URL；400 → 校验失败
 *
 * 认证 / 限流由 middleware 统一处理：未登录 → 401；GET 60/min，写操作 30/min。
 */

import { connection } from "next/server";

import { isDatabaseConfigured } from "@/lib/db";
import {
  deleteSkill,
  getSkill,
  parseSkillPatch,
  SkillStoreUnavailableError,
  updateSkill,
} from "@/lib/skills";

type RouteContext = { params: Promise<{ id: string }> };

function unavailable(): Response {
  return Response.json(
    { error: "数据库未配置，Skill 功能不可用" },
    { status: 503 },
  );
}

function internalError(scope: string, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[mcp-studio][skills] ${scope}失败：${message}`);
  return Response.json({ error: "Skill 存储失败" }, { status: 500 });
}

function notFound(): Response {
  return Response.json({ error: "Skill 不存在" }, { status: 404 });
}

/** GET /api/skills/[id]：详情。 */
export async function GET(_req: Request, { params }: RouteContext) {
  await connection();
  if (!isDatabaseConfigured()) return unavailable();

  const { id } = await params;
  try {
    const skill = await getSkill(id);
    if (!skill) return notFound();
    return Response.json({ skill });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) return unavailable();
    return internalError(`读取 Skill ${id}`, error);
  }
}

/** PUT /api/skills/[id]：部分更新（只传要改的字段；null 表示清空可选字段）。 */
export async function PUT(req: Request, { params }: RouteContext) {
  if (!isDatabaseConfigured()) return unavailable();

  const { id } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const parsed = parseSkillPatch(body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const skill = await updateSkill(id, parsed.value);
    if (!skill) return notFound();
    return Response.json({ skill });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) return unavailable();
    return internalError(`更新 Skill ${id}`, error);
  }
}

/** DELETE /api/skills/[id]：删除。 */
export async function DELETE(_req: Request, { params }: RouteContext) {
  if (!isDatabaseConfigured()) return unavailable();

  const { id } = await params;
  try {
    const deleted = await deleteSkill(id);
    if (!deleted) return notFound();
    return Response.json({ ok: true, id });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) return unavailable();
    return internalError(`删除 Skill ${id}`, error);
  }
}
