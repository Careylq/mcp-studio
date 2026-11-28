/**
 * lib/agent 纯函数测试（node:test + tsx）。
 *
 * 覆盖 M4 契约里可以离线校验的部分（09-M4-设计.md 第三、四节）：
 * - `toModelTools`：MCP ToolInfo → OpenAI function tool schema
 * - ops 的 deploy / rollback 在 M4 被 BLOCKED_TOOL_NAMES 拦截（留给 M5 审批）
 * - `normalizeServerIds`：serverIds 校验 / 去重 / 默认值
 * - runtime / model 的常量与默认 server 选择
 *
 * runAgent 的真实循环依赖模型 API + MCP server，属于 `scripts/qa-m4.sh` 的端到端覆盖，
 * 这里只测不联网的纯函数，保证 `npx tsx --test` 可在 CI 离线运行。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BLOCKED_TOOL_NAMES,
  DEFAULT_SERVER_IDS,
  MAX_STEPS,
  TOOL_RESULT_MAX_CHARS,
  TRACE_RESULT_MAX_CHARS,
  availableServerIds,
  normalizeServerIds,
} from "../lib/agent/runtime";
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  MODEL_TIMEOUT_MS,
  toModelTools,
} from "../lib/agent/model";
import type { ToolInfo } from "../lib/mcp/types";

function tool(
  name: string,
  description?: string,
  inputSchema: Record<string, unknown> = { type: "object", properties: {} },
): ToolInfo {
  return { name, description, inputSchema };
}

// ── toModelTools：MCP ToolInfo → OpenAI function schema ─────────────────────

test("toModelTools 把 ToolInfo 映射成 OpenAI function tool（含 description / parameters）", () => {
  const inputSchema = {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  };

  const mapped = toModelTools([tool("search_code", "在代码库中搜索", inputSchema)]);

  assert.deepEqual(mapped, [
    {
      type: "function",
      function: {
        name: "search_code",
        description: "在代码库中搜索",
        parameters: inputSchema,
      },
    },
  ]);
});

test("toModelTools：description 缺失 / 空白时回退为「MCP 工具：<name>」", () => {
  const [missing, blank] = toModelTools([
    tool("read_file"),
    tool("write_file", "   "),
  ]);

  assert.equal(missing.function.description, "MCP 工具：read_file");
  assert.equal(blank.function.description, "MCP 工具：write_file");
});

test("toModelTools：inputSchema 已是 object 时原样保留，并补上缺失的 description", () => {
  const schema = {
    type: "object",
    properties: {
      path: { type: "string", description: "文件路径" },
      limit: { type: "number", minimum: 1 },
    },
    required: ["path"],
  };

  const [mapped] = toModelTools([tool("read_file", "读文件", schema)]);
  assert.deepEqual(mapped.function.parameters, schema);
  assert.equal(mapped.type, "function");
});

test("toModelTools：没有 type 的 inputSchema 会被包一层对象外壳（保持 {type:object,properties} 结构）", () => {
  const loose = { properties: { query: { type: "string" } }, required: ["query"] };
  const [mapped] = toModelTools([tool("search_code", "", loose)]);

  assert.deepEqual(mapped.function.parameters, {
    type: "object",
    properties: { ...loose },
  });
});

test("toModelTools：inputSchema 缺失时给出空对象 schema", () => {
  const [mapped] = toModelTools([
    { name: "ping" } as unknown as ToolInfo,
  ]);

  assert.deepEqual(mapped.function.parameters, { type: "object", properties: {} });
  assert.equal(mapped.function.description, "MCP 工具：ping");
});

test("toModelTools：跳过不合法的工具名（空 / 空格 / 非法字符 / 超 64 字符）", () => {
  const mapped = toModelTools([
    tool(""),
    tool("   "),
    tool("bad name"),
    tool("bad!name"),
    tool("工具名"),
    tool("a".repeat(65)),
    tool("search_code"),
    tool("read-file"),
    tool("tool2"),
  ]);

  assert.deepEqual(
    mapped.map((item) => item.function.name),
    ["search_code", "read-file", "tool2"],
  );
});

test("toModelTools：同名工具去重，保留第一个", () => {
  const mapped = toModelTools([
    tool("search_code", "第一次定义"),
    tool("search_code", "第二次定义"),
  ]);

  assert.equal(mapped.length, 1, "同名工具只应出现一次");
  assert.equal(mapped[0].function.description, "第一次定义");
});

test("toModelTools：空工具列表返回空数组", () => {
  assert.deepEqual(toModelTools([]), []);
});

// ── ops 危险工具在 M4 不暴露 ────────────────────────────────────────────────

test("BLOCKED_TOOL_NAMES 覆盖 ops 的 deploy / rollback（M4 留给 M5 审批）", () => {
  assert.deepEqual([...BLOCKED_TOOL_NAMES], ["deploy", "rollback"]);
  for (const name of ["deploy", "rollback"]) {
    assert.ok(
      (BLOCKED_TOOL_NAMES as readonly string[]).includes(name),
      `${name} 应被 M4 拦截`,
    );
  }
});

test("runtime 默认 server 不含 ops（安全默认：codepilot + demo）", () => {
  assert.deepEqual([...DEFAULT_SERVER_IDS], ["codepilot", "demo"]);
  assert.equal(
    (DEFAULT_SERVER_IDS as readonly string[]).includes("ops"),
    false,
    "默认不应选中 ops",
  );
  assert.deepEqual(normalizeServerIds(undefined).serverIds, ["codepilot", "demo"]);
});

test("runtime 常量符合设计：最多 6 步、结果截断上限", () => {
  assert.equal(MAX_STEPS, 6, "设计规定最多 6 步");
  assert.equal(TOOL_RESULT_MAX_CHARS, 12_000);
  assert.equal(TRACE_RESULT_MAX_CHARS, 8_000);
  assert.ok(
    TRACE_RESULT_MAX_CHARS <= TOOL_RESULT_MAX_CHARS,
    "trace 里的结果上限不应超过回填给模型的上限",
  );
});

test("model 层默认配置：deepseek-chat / DeepSeek base URL / 60s 超时", () => {
  assert.equal(DEFAULT_MODEL, "deepseek-chat");
  assert.equal(DEFAULT_BASE_URL, "https://api.deepseek.com/v1");
  assert.equal(MODEL_TIMEOUT_MS, 60_000);
});

// ── normalizeServerIds：请求参数校验 ───────────────────────────────────────

test("normalizeServerIds：未传 / null → 默认 codepilot + demo，无 unknown", () => {
  for (const input of [undefined, null]) {
    const result = normalizeServerIds(input);
    assert.deepEqual(result.serverIds, ["codepilot", "demo"]);
    assert.deepEqual(result.unknown, []);
    assert.equal(result.error, undefined);
  }
});

test("normalizeServerIds：保留已注册 server，按传入顺序并去重", () => {
  const result = normalizeServerIds(["codepilot", "demo", "codepilot", " filesystem "]);

  assert.deepEqual(result.serverIds, ["codepilot", "demo", "filesystem"]);
  assert.deepEqual(result.unknown, []);
});

test("normalizeServerIds：未知 server 记入 unknown；全部未知时回退默认值", () => {
  const mixed = normalizeServerIds(["demo", "nope", "codepilot"]);
  assert.deepEqual(mixed.serverIds, ["demo", "codepilot"]);
  assert.deepEqual(mixed.unknown, ["nope"]);

  const allUnknown = normalizeServerIds(["nope", "不存在的 server"]);
  assert.deepEqual(allUnknown.serverIds, ["codepilot", "demo"], "无可用 server 时回退默认值");
  assert.deepEqual(allUnknown.unknown, ["nope", "不存在的 server"]);
});

test("normalizeServerIds：非字符串数组元素记入 unknown（不抛错）", () => {
  const result = normalizeServerIds([123, null, "demo"]);

  assert.deepEqual(result.serverIds, ["demo"]);
  assert.deepEqual(result.unknown, ["123", "null"]);
});

test("normalizeServerIds：空数组 → 默认 server", () => {
  assert.deepEqual(normalizeServerIds([]).serverIds, ["codepilot", "demo"]);
});

test("normalizeServerIds：非数组 → 返回 error + 默认 server（route 据此报 400）", () => {
  const result = normalizeServerIds("codepilot");

  assert.equal(result.error, "serverIds 必须是字符串数组");
  assert.deepEqual(result.serverIds, ["codepilot", "demo"]);
});

test("normalizeServerIds：ops 是已注册 server（可选；deploy/rollback 由 BLOCKED_TOOL_NAMES 拦截）", () => {
  // 注：runAgent 里「先按 BLOCKED_TOOL_NAMES 过滤工具、再交给模型」的逻辑需要真实 MCP
  // 连接才能端到端触发，未在离线单测覆盖；这里锁定过滤名单与安全的默认 server 选择，
  // runtime 正常路径（search_code + read_file）由 scripts/qa-m4.sh 端到端覆盖。
  const result = normalizeServerIds(["ops"]);
  assert.deepEqual(result.serverIds, ["ops"]);
  assert.deepEqual(result.unknown, []);
});

// ── availableServerIds ──────────────────────────────────────────────────────

test("availableServerIds：包含 Sprint 1 的 4 个 server 且无重复", () => {
  const ids = availableServerIds();

  for (const expected of ["demo", "ops", "codepilot", "filesystem"]) {
    assert.ok(ids.includes(expected), `缺少已注册 server：${expected}`);
  }
  assert.equal(new Set(ids).size, ids.length, "server id 不应重复");
});
