/**
 * `GET /api/skills/[id]/export`：导出 Skill 为 JSON 文件下载（M6）。
 *
 *   200 → application/json，`Content-Disposition: attachment`，内容见 `toSkillExport`
 *   404 → { error: "Skill 不存在" }
 *   503 → 未配置 DATABASE_URL
 *
 * 认证 / 限流由 middleware 统一处理（GET 60/min）。
 */

import { connection } from "next/server";

import { isDatabaseConfigured } from "@/lib/db";
import {
  getSkill,
  skillExportFilename,
  SkillStoreUnavailableError,
  toSkillExport,
} from "@/lib/skills";

type RouteContext = { params: Promise<{ id: string }> };

/** RFC 5987：`filename*=UTF-8''<encoded>`，浏览器优先用它保留中文名。 */
function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export async function GET(_req: Request, { params }: RouteContext) {
  await connection();

  if (!isDatabaseConfigured()) {
    return Response.json(
      { error: "数据库未配置，Skill 功能不可用" },
      { status: 503 },
    );
  }

  const { id } = await params;

  try {
    const skill = await getSkill(id);
    if (!skill) {
      return Response.json({ error: "Skill 不存在" }, { status: 404 });
    }

    const payload = JSON.stringify(toSkillExport(skill), null, 2);
    return new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": contentDisposition(skillExportFilename(skill)),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof SkillStoreUnavailableError) {
      return Response.json(
        { error: "数据库未配置，Skill 功能不可用" },
        { status: 503 },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[mcp-studio][skills] 导出 Skill ${id} 失败：${message}`);
    return Response.json({ error: "Skill 导出失败" }, { status: 500 });
  }
}
