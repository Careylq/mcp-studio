/**
 * M4 session 复用冒烟测试：
 * - demo(HTTP)：listTools 两次 + add(2,3) 两次，验证复用同一会话、第 2 次 listTools 更快。
 * - filesystem(stdio)：listTools 两次，验证复用同一会话 / 同一子进程 pid。
 * - 校验 closeSession / closeAll。
 *
 * 运行：npx tsx scripts/session-smoke.ts
 * 失败时以非 0 退出码结束。
 */
import { callTool, listTools } from "../lib/mcp/client";
import { SERVERS } from "../lib/mcp/registry";
import {
  SESSION_IDLE_TIMEOUT_MS,
  closeAll,
  closeSession,
  getSessionInfo,
} from "../lib/mcp/session";
import type { ServerConfig } from "../lib/mcp/types";

function assert(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`);
}

function serverConfig(id: string): ServerConfig {
  const config = SERVERS.find((server) => server.id === id);
  assert(config, `找不到 server 配置：${id}`);
  return config;
}

async function timed<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<{ value: T; durationMs: number }> {
  const start = performance.now();
  const value = await fn();
  const durationMs = Number((performance.now() - start).toFixed(2));
  console.log(`- ${label}: ${durationMs}ms`);
  return { value, durationMs };
}

/** 从 CallResult.content 里拼出文本，方便断言 add 的结果。 */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        return String((part as { text: unknown }).text);
      }
      return JSON.stringify(part);
    })
    .join("");
}

async function smokeDemo(): Promise<void> {
  console.log("== demo（HTTP，stateless）==");
  const demo = serverConfig("demo");

  const tools1 = await timed("listTools #1", () => listTools(demo));
  const info1 = getSessionInfo("demo");
  assert(info1, "首次 listTools 后应存在缓存会话");

  const tools2 = await timed("listTools #2", () => listTools(demo));
  const info2 = getSessionInfo("demo");
  assert(info2, "第二次 listTools 后应存在缓存会话");

  console.log(
    `  session: ${info1.sessionId} -> ${info2.sessionId}` +
      (info1.serverSessionId ? `（MCP session id: ${info1.serverSessionId}）` : "（服务端无状态，无 MCP session id）"),
  );
  assert(
    info1.sessionId === info2.sessionId,
    "两次 listTools 应复用同一会话",
  );
  assert(
    tools1.value.length > 0 && tools2.value.length === tools1.value.length,
    "两次 listTools 返回的工具数量应一致且非空",
  );
  assert(
    tools2.durationMs < tools1.durationMs,
    `第二次 listTools 应更快（#1 ${tools1.durationMs}ms, #2 ${tools2.durationMs}ms）`,
  );

  const add1 = await timed("add(2,3) #1", () =>
    callTool(demo, "add", { a: 2, b: 3 }),
  );
  const add2 = await timed("add(2,3) #2", () =>
    callTool(demo, "add", { a: 2, b: 3 }),
  );

  assert(add1.value.ok && add2.value.ok, "add(2,3) 两次调用都应成功");
  assert(textOf(add1.value.content) === "5", "add(2,3) #1 应返回 5");
  assert(textOf(add2.value.content) === "5", "add(2,3) #2 应返回 5");

  const infoAfterAdd = getSessionInfo("demo");
  console.log(`  session after add: ${infoAfterAdd?.sessionId}`);
  assert(
    infoAfterAdd?.sessionId === info1.sessionId,
    "add 调用应复用 listTools 建立的同一会话",
  );
}

async function smokeFilesystem(): Promise<void> {
  console.log("== filesystem（stdio）==");
  const filesystem = serverConfig("filesystem");

  const tools1 = await timed("listTools #1", () => listTools(filesystem));
  const info1 = getSessionInfo("filesystem");
  assert(info1, "首次 listTools 后应存在缓存会话");
  assert(info1.pid != null, "stdio 会话应记录子进程 pid");

  const tools2 = await timed("listTools #2", () => listTools(filesystem));
  const info2 = getSessionInfo("filesystem");
  assert(info2, "第二次 listTools 后应存在缓存会话");

  console.log(
    `  session: ${info1.sessionId} -> ${info2.sessionId}, pid: ${info1.pid} -> ${info2.pid}`,
  );
  assert(
    info1.sessionId === info2.sessionId,
    "两次 listTools 应复用同一会话",
  );
  assert(
    info1.pid === info2.pid,
    `stdio 子进程应复用（pid ${info1.pid} -> ${info2.pid}）`,
  );
  assert(
    tools1.value.length > 0 && tools2.value.length === tools1.value.length,
    "两次 listTools 返回的工具数量应一致且非空",
  );
  assert(
    tools2.durationMs < tools1.durationMs,
    `第二次 listTools 应更快（#1 ${tools1.durationMs}ms, #2 ${tools2.durationMs}ms）`,
  );
}

async function main(): Promise<void> {
  await smokeDemo();
  await smokeFilesystem();

  console.log("== 清理 ==");
  await closeSession("demo");
  assert(
    getSessionInfo("demo") === undefined,
    "closeSession('demo') 后应移除 demo 会话",
  );
  console.log("- closeSession('demo'): ok");

  await closeAll();
  assert(
    getSessionInfo("demo") === undefined &&
      getSessionInfo("filesystem") === undefined,
    "closeAll 后会话缓存应为空",
  );
  console.log("- closeAll: ok");

  console.log(
    `\n空闲回收超时: ${SESSION_IDLE_TIMEOUT_MS / 60_000} 分钟/会话`,
  );
  console.log("session smoke: PASS");
}

main()
  .catch((err) => {
    console.error("\nsession smoke: FAIL");
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exitCode = 1;
  })
  .then(() => closeAll().catch(() => {}));
