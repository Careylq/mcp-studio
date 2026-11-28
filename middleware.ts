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
 *   - /api/runs/* 未登录 → 401 JSON（/runs 页面由 matcher 一起保护）
 * - 限流（每 IP / 每分钟）：
 *   - /api/mcp/servers        60 次
 *   - /api/mcp/servers/* /call 20 次
 *   - POST /api/runs（发起 Agent run，贵）10 次
 *   - GET  /api/runs、/api/runs/[id]（列表 / 回放）60 次
 *   - POST /api/approvals/[id]（人工审批决定）30 次，防止脚本刷决定
 *   - GET  /api/approvals/[id]（审批状态查询）60 次
 *   - /api/skills*（M6 Skill CRUD）：写操作（POST/PUT/DELETE）30 次，GET（列表/详情/导出）60 次
 *   - GET  /api/observability（M7 观测聚合）60 次
 *
 * M5：`/api/approvals/:path*` 与 /api/runs 一样需要登录（未登录 → 401 JSON）。
 * M6：`/api/skills/:path*` 与 `/skills` 页面同样需要登录（未登录 → 401 / 307）。
 * M7：`/api/observability` 与 `/observability` 页面需要登录（未登录 → 401 JSON / 307）。
 *
 * 注意：Next.js 16 起 middleware 文件约定已更名为 proxy，仍保留向后兼容
 * （会有 deprecation 提示）。本文件按任务要求使用 middleware.ts。
 */

const WINDOW_MS = 60_000;
const SERVER_LIST_LIMIT = 60;
const SERVER_CALL_LIMIT = 20;
/** 发起 Agent run 比较贵（模型 + 工具），M4 限制 10 次/分钟。 */
const RUN_CREATE_LIMIT = 10;

/** 读列表 / 回放 trace 很便宜，前端轮询与历史回放需要更高的配额。 */
const RUN_READ_LIMIT = 60;

/** M5：人工审批决定（POST）30 次/分钟；状态查询（GET）60 次/分钟。 */
const APPROVAL_DECIDE_LIMIT = 30;
const APPROVAL_READ_LIMIT = 60;

/** M6：Skill 写操作（新建 / 修改 / 删除 / 导出以外的写）30 次/分钟；读 60 次/分钟。 */
const SKILL_WRITE_LIMIT = 30;
const SKILL_READ_LIMIT = 60;

/** M7：观测聚合是只读接口，60 次/分钟（页面刷新 / 轮询够用）。 */
const OBSERVABILITY_READ_LIMIT = 60;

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
 * 按「路径 + 方法」匹配限流策略。
 *
 * /api/runs 的读写拆成两个桶（互不影响）：
 * - POST /api/runs        → 发起 run，10/min（模型 + 工具，成本高）
 * - GET  /api/runs*       → 列表 / 回放，60/min（前端测试与回放需要）
 * - /api/mcp/servers 列表 60/min，工具调用 20/min
 */
function matchRateLimitRule(pathname: string, method: string): RateLimitRule | null {
  if (pathname === "/api/runs" && method === "POST") {
    return { key: "runs:create", limit: RUN_CREATE_LIMIT };
  }
  if (pathname === "/api/runs" || pathname.startsWith("/api/runs/")) {
    return { key: "runs:read", limit: RUN_READ_LIMIT };
  }
  if (
    pathname === "/api/approvals" ||
    pathname.startsWith("/api/approvals/")
  ) {
    return method === "POST"
      ? { key: "approvals:decide", limit: APPROVAL_DECIDE_LIMIT }
      : { key: "approvals:read", limit: APPROVAL_READ_LIMIT };
  }
  // M6：Skill CRUD / 导出。GET（含 export）60/min，其余（POST/PUT/DELETE）30/min。
  if (pathname === "/api/skills" || pathname.startsWith("/api/skills/")) {
    return method === "GET"
      ? { key: "skills:read", limit: SKILL_READ_LIMIT }
      : { key: "skills:write", limit: SKILL_WRITE_LIMIT };
  }
  // M7：观测聚合（只读）。
  if (pathname === "/api/observability") {
    return { key: "observability:read", limit: OBSERVABILITY_READ_LIMIT };
  }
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
  const rule = matchRateLimitRule(pathname, req.method);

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
  matcher: [
    "/",
    "/studio",
    // M4：/runs 页面同样需要登录，未登录由 middleware 307 到 /login?next=/runs
    "/runs",
    "/runs/:path*",
    "/api/mcp/servers/:path*",
    "/api/runs/:path*",
    // M5：审批接口同样需要登录（未登录 POST/GET → 401 JSON）
    "/api/approvals/:path*",
    // M6：Skill 页面与 CRUD / 导出接口同样需要登录
    "/skills",
    "/skills/:path*",
    "/api/skills",
    "/api/skills/:path*",
    // M7：观测聚合接口需要登录（未登录 GET → 401 JSON）
    "/api/observability",
    // M7：/observability 页面同样需要登录（未登录 → 307 到 /login?next=/observability）
    "/observability",
  ],
};
