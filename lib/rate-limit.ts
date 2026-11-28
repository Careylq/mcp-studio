/**
 * 进程内固定窗口限流器。
 *
 * 用途：在 middleware 中对 /api/mcp/servers（尤其是 call）做每 IP 限流，
 * 防止误操作 / 脚本刷接口。
 *
 * 已知限制：计数保存在当前 Node 进程内存里，不跨实例、不跨重启。
 * 多实例部署时应替换为 Redis / Upstash 等共享存储。
 */

export type RateLimitPolicy = {
  /** 窗口内允许的最大请求数。 */
  limit: number;
  /** 窗口长度（毫秒），默认 60 秒。 */
  windowMs?: number;
};

export type RateLimitResult = {
  /** 是否放行。 */
  allowed: boolean;
  /** 当前窗口剩余的请求数（放行时 >= 0）。 */
  remaining: number;
  /** 被限流时建议的 Retry-After（秒，>= 1）；放行时为 0。 */
  retryAfterSeconds: number;
};

type Bucket = {
  count: number;
  resetAt: number;
};

const DEFAULT_WINDOW_MS = 60_000;

/** key -> 固定窗口计数桶。 */
const buckets = new Map<string, Bucket>();

/** 上次清理过期桶的时间，避免每个请求都全量遍历。 */
let lastSweepAt = 0;

/** 删除所有过期计数桶，避免内存无限增长。 */
function sweepExpired(now: number, windowMs: number): void {
  if (now - lastSweepAt < windowMs) return;
  lastSweepAt = now;

  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/**
 * 消费一次配额并返回判定结果。
 *
 * @param key      限流维度（建议 `${ip}:${routeClass}`），不同维度互不影响。
 * @param policy   limit / windowMs 策略。
 */
export function checkRateLimit(
  key: string,
  policy: RateLimitPolicy,
): RateLimitResult {
  const windowMs = policy.windowMs ?? DEFAULT_WINDOW_MS;
  const now = Date.now();

  sweepExpired(now, windowMs);

  const bucket = buckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, policy.limit - 1),
      retryAfterSeconds: 0,
    };
  }

  if (bucket.count >= policy.limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  bucket.count += 1;

  return {
    allowed: true,
    remaining: Math.max(0, policy.limit - bucket.count),
    retryAfterSeconds: 0,
  };
}

/** 清空全部计数（测试 / 本地调试用）。 */
export function resetRateLimits(): void {
  buckets.clear();
  lastSweepAt = 0;
}
