/**
 * lib/rate-limit 固定窗口限流器测试（node:test + tsx）。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { checkRateLimit, resetRateLimits } from "../lib/rate-limit";

/** 每个用例用不同 key，避免用例之间互相污染计数桶。 */
function uniqueKey(label: string): string {
  return `qa:${label}:${process.pid}:${Date.now()}:${Math.random()}`;
}

beforeEach(() => {
  resetRateLimits();
});

test("固定窗口内前 N 次放行，第 N+1 次拦截", () => {
  const key = uniqueKey("allow-then-block");
  const policy = { limit: 3, windowMs: 60_000 };

  for (let i = 0; i < policy.limit; i += 1) {
    const result = checkRateLimit(key, policy);
    assert.equal(result.allowed, true, `第 ${i + 1} 次应放行`);
    assert.equal(
      result.remaining,
      policy.limit - (i + 1),
      `第 ${i + 1} 次剩余配额应为 ${policy.limit - (i + 1)}`,
    );
    assert.equal(result.retryAfterSeconds, 0, "放行时 retryAfter 应为 0");
  }

  const blocked = checkRateLimit(key, policy);
  assert.equal(blocked.allowed, false, "超过 limit 后应拦截");
  assert.equal(blocked.remaining, 0);
  assert.ok(
    blocked.retryAfterSeconds >= 1,
    `被限流时 retryAfter 应 >= 1（实际 ${blocked.retryAfterSeconds}）`,
  );

  const stillBlocked = checkRateLimit(key, policy);
  assert.equal(stillBlocked.allowed, false, "窗口内继续请求仍应拦截");
});

test("不同 key 的计数互不影响", () => {
  const policy = { limit: 1, windowMs: 60_000 };
  const keyA = uniqueKey("a");
  const keyB = uniqueKey("b");

  assert.equal(checkRateLimit(keyA, policy).allowed, true);
  assert.equal(checkRateLimit(keyA, policy).allowed, false, "keyA 应已用尽");

  assert.equal(
    checkRateLimit(keyB, policy).allowed,
    true,
    "keyB 不受 keyA 计数影响",
  );
});

test("窗口过期后重新计数", async () => {
  const key = uniqueKey("window-reset");
  const policy = { limit: 1, windowMs: 25 };

  assert.equal(checkRateLimit(key, policy).allowed, true);
  assert.equal(checkRateLimit(key, policy).allowed, false, "窗口内第二次应拦截");

  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal(
    checkRateLimit(key, policy).allowed,
    true,
    "窗口过期后应重新放行",
  );
});

test("resetRateLimits 清空全部计数", () => {
  const key = uniqueKey("reset");
  const policy = { limit: 1, windowMs: 60_000 };

  assert.equal(checkRateLimit(key, policy).allowed, true);
  assert.equal(checkRateLimit(key, policy).allowed, false);

  resetRateLimits();

  assert.equal(
    checkRateLimit(key, policy).allowed,
    true,
    "reset 后应重新放行",
  );
});
