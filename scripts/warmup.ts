/**
 * MCP Studio warmup —— dev server 启动后快速验证 Studio / registry / MCP servers 是否可用。
 *
 * 用法：
 *   pnpm warmup
 *   ACCESS_CODE=xxxx pnpm warmup                      # 启用鉴权后先登录
 *   MCP_BASE_URL=http://localhost:3000 pnpm warmup
 *
 * 环境变量：
 *   MCP_BASE_URL   Studio 地址，默认 http://localhost:3000
 *   ACCESS_CODE    Studio 访问码；设置时先 POST /api/login {code} 并保留 set-cookie，
 *                  登录失败直接退出 1（服务端需使用同一个 ACCESS_CODE 启动）。
 *
 * 与 Next.js dev 一致，本脚本会自动加载项目根目录的 .env / .env.local
 * （已存在的 shell 环境变量优先）。其他 scripts/*.ts 不会自动加载。
 *
 * 检查项：
 *   GET /api/mcp/servers                → 4 个 server 是否注册
 *   GET /api/mcp/servers/demo/tools     → echo / add
 *   GET /api/mcp/servers/codepilot/tools → search_code / read_file（CodePilot 需在 3001）
 *
 * 退出码：全部通过 0，任一失败 1。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 补上 Next.js 的 env 加载行为：.env 先加载，.env.local 覆盖；
 * process.loadEnvFile 不会覆盖已存在的 shell 变量，所以显式导出仍然优先。
 */
function loadDotEnv(): void {
  for (const file of [".env", ".env.local"]) {
    const fullPath = resolve(process.cwd(), file);
    if (!existsSync(fullPath)) continue;
    try {
      process.loadEnvFile(fullPath);
    } catch (err) {
      console.warn(
        `  ! 无法加载 ${file}：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

loadDotEnv();

const BASE_URL = (
  process.env.MCP_BASE_URL ?? "http://localhost:3000"
).replace(/\/+$/, "");
const ACCESS_CODE = process.env.ACCESS_CODE?.trim();
const TIMEOUT_MS = 30_000;

const EXPECTED_SERVERS = ["demo", "ops", "codepilot", "filesystem"];
const EXPECTED_DEMO_TOOLS = ["echo", "add"];
const EXPECTED_CODEPILOT_TOOLS = ["search_code", "read_file"];

type Failure = { label: string; detail: string };

const failures: Failure[] = [];
const cookies = new Map<string, string>();

function errorMessage(err: unknown): string {
  if (err instanceof DOMException && err.name === "TimeoutError") {
    return `超时（>${TIMEOUT_MS}ms）`;
  }
  if (err instanceof Error) {
    const cause =
      err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return `${err.message}${cause}`;
  }
  return String(err);
}

function describeBody(body: string): string {
  const text = body.trim().replace(/\s+/g, " ");
  return text.length > 160 ? `${text.slice(0, 160)}…` : text || "(空响应)";
}

function readSetCookie(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

function storeCookies(res: Response): void {
  for (const raw of readSetCookie(res)) {
    const pair = raw.split(";")[0]?.trim();
    const eq = pair?.indexOf("=") ?? -1;
    if (!pair || eq <= 0) continue;
    cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function requestHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  headers.set("accept", "application/json");
  if (cookies.size > 0) {
    headers.set(
      "cookie",
      [...cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; "),
    );
  }
  return headers;
}

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ res: Response; body: string; ms: number }> {
  const url = new URL(path, `${BASE_URL}/`);
  const started = performance.now();
  const res = await fetch(url, {
    ...init,
    headers: requestHeaders(init),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  return { res, body, ms: Math.round(performance.now() - started) };
}

function recordFailure(label: string, detail: string): void {
  failures.push({ label, detail });
  console.error(`  ✗ ${label} — ${detail}`);
}

function note(label: string): void {
  console.log(`  ✓ ${label}`);
}

async function login(): Promise<boolean> {
  if (!ACCESS_CODE) {
    console.log("  · ACCESS_CODE 未设置，跳过登录（服务端未启用鉴权时应可直连）");
    return true;
  }

  try {
    const { res, body, ms } = await request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ACCESS_CODE }),
    });

    if (!res.ok) {
      recordFailure(
        "POST /api/login",
        `HTTP ${res.status} · ${describeBody(body)}`,
      );
      return false;
    }

    storeCookies(res);
    if (cookies.size === 0) {
      recordFailure(
        "POST /api/login",
        "HTTP 200 但响应没有 set-cookie，后续请求无法携带会话",
      );
      return false;
    }

    note(
      `POST /api/login → ${res.status} (${ms}ms) · cookie: ${[...cookies.keys()].join(", ")}`,
    );
    return true;
  } catch (err) {
    recordFailure("POST /api/login", errorMessage(err));
    return false;
  }
}

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function serverIds(data: unknown): string[] {
  expect(Array.isArray(data), "响应不是 server 数组");
  return data.flatMap((server) =>
    isRecord(server) && typeof server.id === "string" ? [server.id] : [],
  );
}

function toolNames(data: unknown): string[] {
  expect(isRecord(data), "响应不是对象");
  expect(Array.isArray(data.tools), "响应中没有 tools 数组");
  return data.tools.flatMap((tool) =>
    isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [],
  );
}

function expectNames(actual: string[], expected: string[]): void {
  const missing = expected.filter((name) => !actual.includes(name));
  expect(
    missing.length === 0,
    `缺少 ${missing.join(", ")}（实际: ${actual.join(", ") || "空"}）`,
  );
}

async function checkJson(
  label: string,
  path: string,
  validate: (data: unknown) => string,
): Promise<boolean> {
  try {
    const { res, body, ms } = await request(path);
    if (!res.ok) {
      recordFailure(label, `HTTP ${res.status} · ${describeBody(body)}`);
      return false;
    }

    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      recordFailure(label, `响应不是 JSON · ${describeBody(body)}`);
      return false;
    }

    const summary = validate(data);
    note(`${label} → ${res.status} (${ms}ms) · ${summary}`);
    return true;
  } catch (err) {
    recordFailure(label, errorMessage(err));
    return false;
  }
}

async function main(): Promise<void> {
  console.log("MCP Studio warmup");
  console.log(`  base: ${BASE_URL}`);
  console.log(
    `  auth: ${
      ACCESS_CODE
        ? "ACCESS_CODE 已设置，先登录 /api/login"
        : "ACCESS_CODE 未设置（未启用鉴权时可直连）"
    }`,
  );

  if (!(await login())) {
    console.error(
      "\n✗ warmup 中止：登录失败（确认 ACCESS_CODE 与服务端一致、Studio 已在运行）",
    );
    process.exitCode = 1;
    return;
  }

  await checkJson("GET /api/mcp/servers", "/api/mcp/servers", (data) => {
    const ids = serverIds(data);
    expectNames(ids, EXPECTED_SERVERS);
    return `servers: ${ids.join(", ")}`;
  });

  await checkJson(
    "GET /api/mcp/servers/demo/tools",
    "/api/mcp/servers/demo/tools",
    (data) => {
      const names = toolNames(data);
      expectNames(names, EXPECTED_DEMO_TOOLS);
      return `tools: ${names.join(", ")}`;
    },
  );

  await checkJson(
    "GET /api/mcp/servers/codepilot/tools",
    "/api/mcp/servers/codepilot/tools",
    (data) => {
      const names = toolNames(data);
      expectNames(names, EXPECTED_CODEPILOT_TOOLS);
      return `tools: ${names.join(", ")}`;
    },
  );

  if (failures.length > 0) {
    console.error(`\n✗ warmup 失败：${failures.length} 项检查未通过`);

    const authFailure = failures.some((failure) =>
      /\b(401|403)\b/.test(failure.detail),
    );

    if (authFailure) {
      console.error(
        "  提示：服务端启用了鉴权，请确认 .env.local / shell 中的 ACCESS_CODE 与服务端一致（warmup 会自动加载 .env.local）。",
      );
    }

    const codepilotFailure = failures.some(
      (failure) =>
        /codepilot/i.test(failure.label) &&
        !/\b(401|403)\b/.test(failure.detail),
    );
    const networkFailure = failures.some((failure) =>
      /ECONNREFUSED|fetch failed|超时|timed? ?out/i.test(failure.detail),
    );

    if (codepilotFailure || networkFailure) {
      console.error(
        "  提示：codepilot 检查失败时确认 CodePilot 已在 3001 启动（CODEPILOT_MCP_URL 可覆盖），Studio 是否在运行。",
      );
    }

    process.exitCode = 1;
    return;
  }

  console.log(
    "\n✓ warmup 通过：Studio / registry / demo / codepilot 均可用",
  );
}

main().catch((err) => {
  console.error("warmup 异常：", errorMessage(err));
  process.exitCode = 1;
});
