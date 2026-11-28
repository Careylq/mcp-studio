import { NextRequest, NextResponse } from "next/server";
import { AUTH_COOKIE, accessToken, safeEqual } from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";

/**
 * 访问守卫 + 限流。
 *
 * - 未配置 ACCESS_CODE：不拦截（本地开发），只打印一次警告。
 * - 已配置：校验 ms_auth cookie（SHA-256 摘要，常量时间比较）。
 *   - 页面未登录 → 307 到 /login?next=<原路径>
 *   - /api/mcp/servers/* 未登录 → 401 JSON { error: "未授权" }
 * - 限流（每 IP / 每分钟）：
 *   - /api/mcp/servers        60 次
 *   - /api/mcp/servers/* /call 20 次
 *
 * 注意：Next.js 16 起 middleware 文件约定已更名为 proxy，仍保留向后兼容
 * （会有 deprecation 提示）。本文件按任务要求使用 middleware.ts。
 */

const WINDOW_MS = 60_000;
const SERVER_LIST_LIMIT = 60;
const SERVER_CALL_LIMIT = 20;

/** 未配置 ACCESS_CODE 时只警告一次，避免每个请求都刷日志。 */
let warnedMissingAccessCode = false;

function warnDevAuthDisabled(): void {
  if (warnedMissingAccessCode) return;
  warnedMissingAccessCode = true;
  console.warn(
    "[mcp-studio] ACCESS_CODE 未设置：已跳过访问口令校验，接口处于开放状态（仅限本地开发，切勿用于生产）。",
  );
}

/** 从代理头里取客户端 IP；本地直连时退化为固定占位符。 */
function clientIp(req: NextRequest): string {
  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip") ?? "unknown";
}

type RateLimitRule = { key: string; limit: number };

/**
 * 按路径匹配限流策略。
 * 只对任务要求的两个端点限流：列表 60/min，工具调用 20/min。
 */
function matchRateLimitRule(pathname: string): RateLimitRule | null {
  if (pathname === "/api/mcp/servers") {
    return { key: "servers:list", limit: SERVER_LIST_LIMIT };
  }
  if (/^\/api\/mcp\/servers\/[^/]+\/call\/?$/.test(pathname)) {
    return { key: "servers:call", limit: SERVER_CALL_LIMIT };
  }
  return null;
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const isApiRequest = pathname.startsWith("/api/");

  // 1) 访问口令校验（未配置时放行并告警）。
  const accessCode = process.env.ACCESS_CODE;

  if (!accessCode) {
    warnDevAuthDisabled();
  } else {
    const expected = await accessToken(accessCode);
    const provided = req.cookies.get(AUTH_COOKIE)?.value ?? "";

    if (!safeEqual(provided, expected)) {
      if (isApiRequest) {
        return NextResponse.json({ error: "未授权" }, { status: 401 });
      }

      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.search = "";
      loginUrl.searchParams.set("next", `${pathname}${req.nextUrl.search}`);
      return NextResponse.redirect(loginUrl);
    }
  }

  // 2) 限流。
  const rule = matchRateLimitRule(pathname);

  if (rule) {
    const ip = clientIp(req);
    const result = checkRateLimit(`${ip}:${rule.key}`, {
      limit: rule.limit,
      windowMs: WINDOW_MS,
    });

    if (!result.allowed) {
      return NextResponse.json(
        { error: "请求过于频繁，请稍后再试" },
        {
          status: 429,
          headers: { "Retry-After": String(result.retryAfterSeconds) },
        },
      );
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/", "/studio", "/api/mcp/servers/:path*"],
};
