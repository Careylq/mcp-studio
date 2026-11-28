/**
 * lib/policy 策略引擎单元测试（node:test + tsx）。
 *
 * 覆盖 M5 契约（11-M5-设计.md 第一节、12-M5-验收.md 第二节「默认策略」）：
 * - 写文件工具（write_file / edit_file / create_directory / move_file / copy_file）→ deny / high
 * - 上线回滚工具（deploy / rollback）→ require_approval / high
 * - 只读 / 安全工具（search_code / read_file / echo / status 等）→ allow / low
 * - 未知工具 → allow / medium（M5 选择 fail-open；M6 接不可信 server 改默认 deny）
 * - 工具名 trim、大小写敏感、纯函数、规则顺序（写文件 deny 优先）
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FILE_WRITE_TOOLS,
  OPS_APPROVAL_TOOLS,
  POLICY_RULES,
  READ_ONLY_TOOLS,
  decide,
  describePolicyRules,
} from "../lib/policy";

/** 断言某工具名被判定为 deny / high（写文件类）。 */
function assertDenied(tool: string): void {
  const decision = decide(tool);
  assert.equal(decision.action, "deny", `${tool} 应被策略拒绝`);
  assert.equal(decision.risk, "high", `${tool} 风险应为 high`);
  assert.ok(
    typeof decision.reason === "string" && decision.reason.length > 0,
    `${tool} 应给出非空拒绝理由`,
  );
}

// ── 写文件工具：deny / high ─────────────────────────────────────────────────

test("写文件工具常量覆盖 M5 设计的 5 个工具", () => {
  assert.deepEqual(
    [...FILE_WRITE_TOOLS].sort(),
    ["copy_file", "create_directory", "edit_file", "move_file", "write_file"],
  );
});

test("decide：write_file / edit_file / create_directory / move_file / copy_file → deny / high", () => {
  for (const tool of FILE_WRITE_TOOLS) {
    assertDenied(tool);
  }
});

// ── 上线 / 回滚工具：require_approval / high ────────────────────────────────

test("上线回滚工具常量覆盖 deploy / rollback", () => {
  assert.deepEqual([...OPS_APPROVAL_TOOLS].sort(), ["deploy", "rollback"]);
});

test("decide：deploy / rollback → require_approval / high（不是直接 deny）", () => {
  for (const tool of OPS_APPROVAL_TOOLS) {
    const decision = decide(tool);
    assert.equal(decision.action, "require_approval", `${tool} 应要求人工审批`);
    assert.equal(decision.risk, "high", `${tool} 风险应为 high`);
    assert.ok(
      typeof decision.reason === "string" && decision.reason.length > 0,
      `${tool} 应给出非空审批理由`,
    );
  }
});

// ── 只读 / 安全工具：allow / low ────────────────────────────────────────────

test("decide：search_code / read_file / echo / status → allow / low", () => {
  for (const tool of ["search_code", "read_file", "echo", "status"] as const) {
    const decision = decide(tool);
    assert.equal(decision.action, "allow", `${tool} 应直接放行`);
    assert.equal(decision.risk, "low", `${tool} 是只读/安全工具，风险应为 low`);
    assert.ok(decision.reason.length > 0, `${tool} 应给出非空理由`);
  }
});

test("decide：READ_ONLY_TOOLS 里的每个工具都是 allow / low", () => {
  for (const tool of READ_ONLY_TOOLS) {
    const decision = decide(tool);
    assert.equal(decision.action, "allow", `${tool} 应直接放行`);
    assert.equal(decision.risk, "low", `${tool} 风险应为 low`);
  }
});

// ── 未知工具：allow / medium（M5 fail-open）────────────────────────────────

test("decide：未知工具默认 allow / medium", () => {
  for (const tool of ["some_new_tool", "mcp__other__do_thing", "ping"]) {
    const decision = decide(tool);
    assert.equal(decision.action, "allow", `${tool} 未知工具在 M5 默认放行`);
    assert.equal(decision.risk, "medium", `${tool} 未知工具风险应为 medium`);
    assert.ok(decision.reason.length > 0);
  }
});

test("decide：空字符串 / 空白工具名按未知工具处理（allow / medium，不抛错）", () => {
  for (const tool of ["", "   ", "\t\n"]) {
    const decision = decide(tool);
    assert.equal(decision.action, "allow");
    assert.equal(decision.risk, "medium");
  }
});

// ── 输入归一化 / 纯函数 ─────────────────────────────────────────────────────

test("decide：工具名首尾空格会被 trim（' deploy ' 等同 'deploy'）", () => {
  assert.deepEqual(decide(" deploy "), decide("deploy"));
  assert.deepEqual(decide("\trollback\n"), decide("rollback"));
  assert.deepEqual(decide("  write_file  "), decide("write_file"));
});

test("decide：工具名匹配大小写敏感（Deploy / DEPLOY 是未知工具 → allow / medium）", () => {
  for (const tool of ["Deploy", "DEPLOY", "Write_File"]) {
    const decision = decide(tool);
    assert.equal(decision.action, "allow", `${tool} 大小写不同，不应命中规则`);
    assert.equal(decision.risk, "medium");
  }
});

test("decide：纯函数，重复调用返回相同结果", () => {
  for (const tool of ["deploy", "write_file", "read_file", "unknown_tool"]) {
    assert.deepEqual(decide(tool), decide(tool));
  }
});

test("decide：返回结构固定为 { action, risk, reason }", () => {
  const decision = decide("deploy");
  assert.deepEqual(Object.keys(decision).sort(), ["action", "reason", "risk"]);
  assert.ok(["allow", "deny", "require_approval"].includes(decision.action));
  assert.ok(["low", "medium", "high"].includes(decision.risk));
  assert.equal(typeof decision.reason, "string");
});

// ── 规则表本身 ──────────────────────────────────────────────────────────────

test("POLICY_RULES：写文件 deny 规则排在审批规则之前（顺序即优先级）", () => {
  assert.ok(POLICY_RULES.length >= 2);
  assert.equal(POLICY_RULES[0].action, "deny");
  assert.deepEqual([...POLICY_RULES[0].tools].sort(), [...FILE_WRITE_TOOLS].sort());
  assert.equal(POLICY_RULES[1].action, "require_approval");
  assert.deepEqual([...POLICY_RULES[1].tools].sort(), [...OPS_APPROVAL_TOOLS].sort());
});

test("POLICY_RULES：同一工具不会命中多条规则（写文件 / 审批名单不重叠）", () => {
  const write = new Set<string>(FILE_WRITE_TOOLS);
  for (const tool of OPS_APPROVAL_TOOLS) {
    assert.equal(write.has(tool), false, `${tool} 不应同时在写文件与审批名单里`);
  }
  const approvable = new Set<string>(OPS_APPROVAL_TOOLS);
  for (const tool of READ_ONLY_TOOLS) {
    assert.equal(approvable.has(tool), false, `${tool} 不应同时只读又需审批`);
  }
});

test("describePolicyRules：返回规则副本，修改返回值不影响 POLICY_RULES", () => {
  const described = describePolicyRules();
  assert.equal(described.length, POLICY_RULES.length);

  const originalTools = [...POLICY_RULES[0].tools];
  described[0].tools.push("injected_tool");
  described[0].reason = "被改掉的理由";

  assert.deepEqual(POLICY_RULES[0].tools, originalTools, "修改副本不应污染规则表");
  assert.notEqual(POLICY_RULES[0].reason, "被改掉的理由");
  // 规则表被污染的话，新工具会被错误拦截。
  assert.equal(decide("injected_tool").action, "allow");
});
