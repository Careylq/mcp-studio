/**
 * lib/mcp/registry server 注册表测试（node:test + tsx）。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { SERVERS, getServer } from "../lib/mcp/registry";

test("getServer 返回已知 server 的完整配置", () => {
  const demo = getServer("demo");
  assert.ok(demo, "demo 应存在");
  assert.equal(demo.id, "demo");
  assert.equal(demo.transport, "http");
  if (demo.transport === "http") {
    assert.equal(demo.url, `${process.env.MCP_BASE_URL ?? "http://localhost:3000"}/api/mcp/demo`);
  }

  const filesystem = getServer("filesystem");
  assert.ok(filesystem, "filesystem 应存在");
  assert.equal(filesystem.transport, "stdio");
  if (filesystem.transport === "stdio") {
    assert.equal(filesystem.command, "npx");
    assert.ok(filesystem.args.length > 0, "stdio server 应有启动参数");
  }
});

test("getServer 覆盖 Sprint 1 的 4 个 server", () => {
  for (const id of ["demo", "ops", "codepilot", "filesystem"]) {
    assert.ok(getServer(id), `缺少 server 配置：${id}`);
  }
});

test("getServer 对未知 / 空 id 返回 undefined", () => {
  assert.equal(getServer("unknown"), undefined);
  assert.equal(getServer(""), undefined);
  assert.equal(getServer("DEMO"), undefined, "id 匹配应区分大小写");
});

test("SERVERS 注册表 id 唯一", () => {
  const ids = SERVERS.map((server) => server.id);
  assert.equal(new Set(ids).size, ids.length, "server id 不应重复");
});
