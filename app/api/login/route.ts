import { NextRequest, NextResponse } from "next/server";
import {
  AUTH_COOKIE,
  AUTH_COOKIE_MAX_AGE,
  accessToken,
  safeEqual,
} from "@/lib/auth";

/**
 * 登录接口：POST { code }。
 *
 * - 未配置 ACCESS_CODE：直接 { ok: true }（本地开发）。
 * - 口令错误：401。
 * - 口令正确：写入 httpOnly cookie ms_auth=<sha256(ACCESS_CODE)> 并返回 { ok: true }。
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { code?: unknown };
  const expected = process.env.ACCESS_CODE;

  // 本地开发未配置口令：直接放行。
  if (!expected) {
    console.warn(
      "[mcp-studio] ACCESS_CODE 未设置：/api/login 直接放行（仅限本地开发）。",
    );
    return NextResponse.json({ ok: true });
  }

  if (typeof body.code !== "string" || !safeEqual(body.code, expected)) {
    return NextResponse.json({ error: "口令错误" }, { status: 401 });
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(AUTH_COOKIE, await accessToken(expected), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: AUTH_COOKIE_MAX_AGE,
  });

  return response;
}
