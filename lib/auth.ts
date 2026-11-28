/**
 * 访问口令（ACCESS_CODE）工具。
 *
 * 同时适用于 Node 与 Edge 运行时：只使用 Web Crypto / Web API，
 * 不依赖 node:crypto，便于在 middleware 与 route handler 中复用。
 */

/** 登录成功后写入的 httpOnly cookie 名称。 */
export const AUTH_COOKIE = "ms_auth";

/** cookie 有效期：7 天（秒）。 */
export const AUTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;

/**
 * 计算访问口令对应的 token：SHA-256 十六进制字符串。
 *
 * cookie 中只保存这个摘要，不保存明文口令。
 */
export async function accessToken(code: string): Promise<string> {
  const data = new TextEncoder().encode(code);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 常量时间风格的字符串比较，降低通过响应时间猜测口令/摘要的风险。
 *
 * 说明：JavaScript 无法保证严格的常量时间，这里通过「长度异或 + 全量逐字符
 * 异或累加」避免提前返回，做到「近似」常量时间，满足本地演示场景。
 */
export function safeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;

  const maxLength = Math.max(a.length, b.length);
  // 同时把长度差异混入结果：长度不同时一定返回 false。
  let diff = a.length ^ b.length;

  for (let i = 0; i < maxLength; i += 1) {
    // 越界时 charCodeAt 返回 NaN，`|| 0` 会把它归零，避免 NaN 污染结果。
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }

  return diff === 0;
}
