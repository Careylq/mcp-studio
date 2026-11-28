/**
 * `/api/skills`：Skill 列表 / 创建（M6，见 13-M6-设计.md 第五节）。
 *
 *   GET  200 → { skills: Skill[] }              （最近更新在前）
 *   POST body: { name, description?, prompt, tools, policy?, examples? }
 *        201 → { skill: Skill }
 *        400 → 校验失败
 *        503 → 未配置 DATABASE_URL
 *
 * 认证 / 限流由 middleware 统一处理：未登录 → 401；POST 30/min，GET 60/min。
 */

import { connection } from "next/server";

import { isDatabaseConfigured } from "@/lib/db";
import {
  createSkill,
  listSkills,
  parseSkillCreate,
  SkillStoreUnavailableError,
} from "@/lib/skills";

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

/** GET /api/skills：列出全部 Skill。 */
export async function GET() {
  await connection();
  if (!isDatabaseConfigured()) return unavailable();

  try {
    return Response.json({ skills: await listSkills() });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) return unavailable();
    return internalError("读取 Skill 列表", error);
  }
}

/** POST /api/skills：创建 Skill。 */
export async function POST(req: Request) {
  if (!isDatabaseConfigured()) return unavailable();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const parsed = parseSkillCreate(body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const skill = await createSkill(parsed.value);
    return Response.json({ skill }, { status: 201 });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) return unavailable();
    return internalError("创建 Skill", error);
  }
}
