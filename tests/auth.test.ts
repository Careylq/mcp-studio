/**
 * lib/auth 纯函数测试（node:test + tsx）。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  AUTH_COOKIE,
  AUTH_COOKIE_MAX_AGE,
  accessToken,
  safeEqual,
} from "../lib/auth";

test("AUTH_COOKIE / AUTH_COOKIE_MAX_AGE 与登录契约一致", () => {
  assert.equal(AUTH_COOKIE, "ms_auth");
  assert.equal(AUTH_COOKIE_MAX_AGE, 60 * 60 * 24 * 7);
});

test("accessToken 对同一口令稳定，且等于 SHA-256 十六进制摘要", async () => {
  const first = await accessToken("dev-code");
  const second = await accessToken("dev-code");

  assert.equal(first, second, "同一口令应得到稳定 token");
  assert.match(first, /^[0-9a-f]{64}$/, "token 应为 64 位小写十六进制");
  assert.equal(
    first,
    createHash("sha256").update("dev-code").digest("hex"),
    "token 应等于 SHA-256(口令) 的十六进制值",
  );
});

test("accessToken 对不同口令产生不同摘要", async () => {
  const a = await accessToken("dev-code");
  const b = await accessToken("dev-code2");

  assert.notEqual(a, b);
});

test("safeEqual 对相同字符串返回 true", () => {
  assert.equal(safeEqual("dev-code", "dev-code"), true);
  assert.equal(safeEqual("", ""), true);
  assert.equal(
    safeEqual("0123456789abcdef", "0123456789abcdef"),
    true,
  );
});

test("safeEqual 对不同字符串 / 不同长度 / 非字符串返回 false", () => {
  assert.equal(safeEqual("dev-code", "dev-codf"), false);
  assert.equal(safeEqual("dev-code", "dev-cod"), false, "长度不同应返回 false");
  assert.equal(safeEqual("", "x"), false);
  assert.equal(
    safeEqual(undefined as unknown as string, "x"),
    false,
    "非字符串输入应返回 false（防御性）",
  );
  assert.equal(
    safeEqual("x", null as unknown as string),
    false,
    "非字符串输入应返回 false（防御性）",
  );
});
