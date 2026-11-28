/**
 * lib/skills 单元测试（node:test + tsx）。
 *
 * 覆盖 M6 契约（13-M6-设计.md 第三 / 四 / 五节）里可以离线校验的部分：
 * - 常量：SKILL_NAME_MAX = 80、SKILL_PROMPT_MAX = 8000
 * - `parseSkillCreate`：name / prompt / tools / policy / examples 校验与默认值
 * - `parseSkillPatch`：部分更新、显式 null 清空、空 patch 拒绝
 * - `toSkillExport` / `skillExportFilename`：导出 JSON 结构与文件名
 * - `skillServerIds` / `skillAllowsTool`：runtime 工具限定（merge helper）
 *
 * 说明：
 * - `lib/skills.ts` 的 DB CRUD（listSkills / createSkill / …）依赖 Neon，不在单测里跑，
 *   由 `scripts/qa-m6.sh` 端到端覆盖。
 * - runtime 的策略合并（`decideToolWithSkill`）与 system prompt 拼接（`buildSystemPrompt`）
 *   是 `lib/agent/runtime.ts` 的私有函数，未导出；只能由 qa-m6.sh 的 Skill run 覆盖，
 *   这里不为了测试去改 `lib/`。对外导出的 merge helper（`skillAllowsTool` /
 *   `skillServerIds`）在下方完整覆盖。
 * - 文件模块顶层 import 了 Prisma / registry，但纯校验函数不触发 DB 连接，可离线运行。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SKILL_NAME_MAX,
  SKILL_PROMPT_MAX,
  parseSkillCreate,
  parseSkillPatch,
  skillAllowsTool,
  skillExportFilename,
  skillServerIds,
  toSkillExport,
  type Skill,
} from "../lib/skills";

// ── 测试夹具 ────────────────────────────────────────────────────────────────

const VALID_TOOLS = [
  { server: "codepilot", name: "search_code" },
  { server: "codepilot", name: "read_file" },
];

/** 构造一个完整 Skill（默认值贴近设计文档第四节示例）。 */
function makeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "skill_1",
    name: "Code Explainer",
    description: "解释代码实现",
    prompt: "你是一个代码讲解 Agent。先 search_code，再 read_file，最后给出带行号的解释。",
    tools: VALID_TOOLS.map((tool) => ({ ...tool })),
    policy: { deny: [], requireApproval: [] },
    examples: [{ input: "readFileTool 在哪定义", output: "lib/tools.ts:23" }],
    createdAt: "2026-11-28T12:00:00.000Z",
    updatedAt: "2026-11-28T12:00:00.000Z",
    ...overrides,
  };
}

/** 断言 ParseResult 失败，并返回错误信息（便于断言语义）。 */
function expectCreateError(raw: unknown, keyword?: string): string {
  const parsed = parseSkillCreate(raw);
  assert.equal(parsed.ok, false, "应校验失败");
  if (parsed.ok) throw new Error("unreachable");
  assert.ok(parsed.error.length > 0, "失败应带错误信息");
  if (keyword) {
    assert.ok(
      parsed.error.includes(keyword),
      `错误信息应包含「${keyword}」，实际：${parsed.error}`,
    );
  }
  return parsed.error;
}

function expectPatchError(raw: unknown, keyword?: string): string {
  const parsed = parseSkillPatch(raw);
  assert.equal(parsed.ok, false, "应校验失败");
  if (parsed.ok) throw new Error("unreachable");
  if (keyword) {
    assert.ok(
      parsed.error.includes(keyword),
      `错误信息应包含「${keyword}」，实际：${parsed.error}`,
    );
  }
  return parsed.error;
}

function isIsoString(value: unknown): boolean {
  return (
    typeof value === "string" && new Date(value).toISOString() === value
  );
}

// ── 常量 ────────────────────────────────────────────────────────────────────

test("常量符合设计契约：name 1..80、prompt 1..8000", () => {
  assert.equal(SKILL_NAME_MAX, 80);
  assert.equal(SKILL_PROMPT_MAX, 8000);
});

// ── parseSkillCreate：合法输入 ──────────────────────────────────────────────

test("parseSkillCreate：完整合法输入原样保留（示例见设计文档第四节）", () => {
  const parsed = parseSkillCreate({
    name: "Code Explainer",
    description: "解释代码实现",
    prompt: "先 search_code，再 read_file。",
    tools: VALID_TOOLS,
    policy: { deny: ["write_file"], requireApproval: ["deploy"] },
    examples: [{ input: "readFileTool 在哪定义", output: "lib/tools.ts:23" }],
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, {
    name: "Code Explainer",
    description: "解释代码实现",
    prompt: "先 search_code，再 read_file。",
    tools: VALID_TOOLS,
    policy: { deny: ["write_file"], requireApproval: ["deploy"] },
    examples: [{ input: "readFileTool 在哪定义", output: "lib/tools.ts:23" }],
  });
});

test("parseSkillCreate：tools / policy / examples 省略时回退 [] / 空策略 / []", () => {
  const parsed = parseSkillCreate({ name: "最小 Skill", prompt: "prompt" });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.tools, []);
  assert.deepEqual(parsed.value.policy, { deny: [], requireApproval: [] });
  assert.deepEqual(parsed.value.examples, []);
  assert.equal(parsed.value.description, undefined);
});

test("parseSkillCreate：name / prompt / description 会 trim；description 空串归一为 undefined", () => {
  const parsed = parseSkillCreate({
    name: "  Code Explainer  ",
    description: "   ",
    prompt: "  \n先搜索  \n",
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.name, "Code Explainer");
  assert.equal(parsed.value.prompt, "先搜索");
  assert.equal(parsed.value.description, undefined, "空白 description 应视为未填");
});

test("parseSkillCreate：description 显式 null → undefined（创建时视为未填）", () => {
  const parsed = parseSkillCreate({ name: "n", prompt: "p", description: null });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.description, undefined);
});

test("parseSkillCreate：tools 去重（按 server:name），保留首次出现顺序", () => {
  const parsed = parseSkillCreate({
    name: "n",
    prompt: "p",
    tools: [
      { server: "codepilot", name: "read_file" },
      { server: "codepilot", name: "search_code" },
      { server: "codepilot", name: "read_file" },
      { server: "demo", name: "echo" },
    ],
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.tools, [
    { server: "codepilot", name: "read_file" },
    { server: "codepilot", name: "search_code" },
    { server: "demo", name: "echo" },
  ]);
});

test("parseSkillCreate：policy 的 deny / requireApproval 去空白、去重", () => {
  const parsed = parseSkillCreate({
    name: "n",
    prompt: "p",
    policy: {
      deny: [" write_file ", "write_file", "edit_file"],
      requireApproval: ["deploy", " deploy "],
    },
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.policy, {
    deny: ["write_file", "edit_file"],
    requireApproval: ["deploy"],
  });
});

test("parseSkillCreate：policy 只给一个字段时另一字段回退 []", () => {
  const parsed = parseSkillCreate({
    name: "n",
    prompt: "p",
    policy: { deny: ["write_file"] },
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.policy, { deny: ["write_file"], requireApproval: [] });
});

test("parseSkillCreate：examples 保留 input / output 原文（不 trim 输出内容）", () => {
  const parsed = parseSkillCreate({
    name: "n",
    prompt: "p",
    examples: [{ input: "  输入  ", output: "  lib/tools.ts:23  " }],
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.examples, [
    { input: "  输入  ", output: "  lib/tools.ts:23  " },
  ]);
});

// ── parseSkillCreate：name 校验 ─────────────────────────────────────────────

test("parseSkillCreate：name 为空 / 纯空白 / 非字符串 → 失败", () => {
  expectCreateError({ name: "", prompt: "p" }, "name");
  expectCreateError({ name: "   ", prompt: "p" }, "name");
  expectCreateError({ name: 123, prompt: "p" }, "name 必须是字符串");
  expectCreateError({ prompt: "p" }, "name 必须是字符串");
});

test("parseSkillCreate：name 边界 80 通过、81 失败", () => {
  const ok = parseSkillCreate({ name: "a".repeat(80), prompt: "p" });
  assert.equal(ok.ok, true);

  expectCreateError({ name: "a".repeat(81), prompt: "p" }, `1..${SKILL_NAME_MAX}`);
});

// ── parseSkillCreate：prompt 校验 ───────────────────────────────────────────

test("parseSkillCreate：prompt 为空 / 纯空白 / 非字符串 → 失败", () => {
  expectCreateError({ name: "n", prompt: "" }, "prompt");
  expectCreateError({ name: "n", prompt: "   \n\t " }, "prompt");
  expectCreateError({ name: "n", prompt: 42 }, "prompt 必须是字符串");
  expectCreateError({ name: "n" }, "prompt 必须是字符串");
});

test("parseSkillCreate：prompt 边界 8000 通过、8001 失败", () => {
  const ok = parseSkillCreate({ name: "n", prompt: "p".repeat(8000) });
  assert.equal(ok.ok, true);

  expectCreateError(
    { name: "n", prompt: "p".repeat(8001) },
    `1..${SKILL_PROMPT_MAX}`,
  );
});

// ── parseSkillCreate：tools 校验 ────────────────────────────────────────────

test("parseSkillCreate：tools 不是数组 → 失败", () => {
  expectCreateError({ name: "n", prompt: "p", tools: "codepilot" }, "tools 必须是数组");
  expectCreateError({ name: "n", prompt: "p", tools: { server: "demo" } }, "tools 必须是数组");
  expectCreateError({ name: "n", prompt: "p", tools: null }, "tools 必须是数组");
});

test("parseSkillCreate：tools 元素不是对象 / 缺 server / 缺 name → 失败", () => {
  expectCreateError(
    { name: "n", prompt: "p", tools: ["search_code"] },
    "tools[0] 必须是 { server, name } 对象",
  );
  expectCreateError(
    { name: "n", prompt: "p", tools: [{ server: "codepilot" }] },
    "tools[0] 的 server / name 必须是非空字符串",
  );
  expectCreateError(
    { name: "n", prompt: "p", tools: [{ name: "read_file" }] },
    "tools[0] 的 server / name 必须是非空字符串",
  );
  expectCreateError(
    { name: "n", prompt: "p", tools: [{ server: "codepilot", name: "  " }] },
    "tools[0] 的 server / name 必须是非空字符串",
  );
});

test("parseSkillCreate：tools 引用未注册 server → 失败且提示可用 server", () => {
  const error = expectCreateError(
    { name: "n", prompt: "p", tools: [{ server: "nope", name: "read_file" }] },
    "tools[0].server 不存在：nope",
  );
  assert.ok(error.includes("可用："), `错误应列出可用 server，实际：${error}`);
});

test("parseSkillCreate：tools 里 server / name 会 trim", () => {
  const parsed = parseSkillCreate({
    name: "n",
    prompt: "p",
    tools: [{ server: "  codepilot  ", name: "  read_file  " }],
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.tools, [{ server: "codepilot", name: "read_file" }]);
});

// ── parseSkillCreate：policy / examples / body 校验 ─────────────────────────

test("parseSkillCreate：policy 不是对象 → 失败；列表元素非字符串 → 失败", () => {
  expectCreateError({ name: "n", prompt: "p", policy: [] }, "policy 必须是对象");
  expectCreateError({ name: "n", prompt: "p", policy: "deny" }, "policy 必须是对象");
  expectCreateError(
    { name: "n", prompt: "p", policy: { deny: "write_file" } },
    "policy.deny 必须是字符串数组",
  );
  expectCreateError(
    { name: "n", prompt: "p", policy: { deny: ["write_file", 1] } },
    "policy.deny[1] 必须是非空字符串",
  );
  expectCreateError(
    { name: "n", prompt: "p", policy: { requireApproval: [""] } },
    "policy.requireApproval[0] 必须是非空字符串",
  );
});

test("parseSkillCreate：examples 不是数组 / 元素非对象 / 缺 input|output → 失败", () => {
  expectCreateError({ name: "n", prompt: "p", examples: {} }, "examples 必须是数组");
  expectCreateError({ name: "n", prompt: "p", examples: ["x"] }, "examples[0] 必须是对象");
  expectCreateError(
    { name: "n", prompt: "p", examples: [{ input: "i" }] },
    "examples[0] 的 input / output 必须是字符串",
  );
  expectCreateError(
    { name: "n", prompt: "p", examples: [{ input: "i", output: 1 }] },
    "examples[0] 的 input / output 必须是字符串",
  );
});

test("parseSkillCreate：请求体不是 JSON 对象 → 失败", () => {
  for (const raw of [null, undefined, [], "skill", 42]) {
    expectCreateError(raw, "请求体必须是 JSON 对象");
  }
});

// ── parseSkillPatch ─────────────────────────────────────────────────────────

test("parseSkillPatch：只更新 name（部分更新）", () => {
  const parsed = parseSkillPatch({ name: "  New Name  " });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, { name: "New Name" });
  assert.equal("prompt" in parsed.value, false, "未提供的字段不应出现在 patch 里");
});

test("parseSkillPatch：description 显式 null → 清空；空串归一为 null", () => {
  const nullPatch = parseSkillPatch({ description: null });
  assert.equal(nullPatch.ok, true);
  if (nullPatch.ok) assert.equal(nullPatch.value.description, null);

  const blankPatch = parseSkillPatch({ description: "   " });
  assert.equal(blankPatch.ok, true);
  if (blankPatch.ok) assert.equal(blankPatch.value.description, null);
});

test("parseSkillPatch：支持 tools / policy / examples 部分更新", () => {
  const parsed = parseSkillPatch({
    tools: [{ server: "codepilot", name: "search_code" }],
    policy: { deny: ["write_file"], requireApproval: [] },
    examples: [{ input: "i", output: "o" }],
  });

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value, {
    tools: [{ server: "codepilot", name: "search_code" }],
    policy: { deny: ["write_file"], requireApproval: [] },
    examples: [{ input: "i", output: "o" }],
  });
});

test("parseSkillPatch：字段非法时与 create 用同一套校验 → 失败", () => {
  expectPatchError({ name: "" }, "name");
  expectPatchError({ prompt: "p".repeat(8001) }, "prompt");
  expectPatchError({ tools: "x" }, "tools 必须是数组");
  expectPatchError(
    { tools: [{ server: "nope", name: "x" }] },
    "tools[0].server 不存在",
  );
  expectPatchError({ policy: [] }, "policy 必须是对象");
  expectPatchError({ examples: "x" }, "examples 必须是数组");
});

test("parseSkillPatch：空对象 / 非对象 → 失败（没有可更新字段）", () => {
  expectPatchError({}, "没有可更新的字段");
  expectPatchError([], "请求体必须是 JSON 对象");
  expectPatchError(null, "请求体必须是 JSON 对象");
  expectPatchError("name", "请求体必须是 JSON 对象");
});

// ── toSkillExport / skillExportFilename ─────────────────────────────────────

test("toSkillExport：包含 version / exportedAt / 元信息与完整 Skill 字段", () => {
  const skill = makeSkill();
  const exported = toSkillExport(skill);

  assert.equal(exported.version, 1);
  assert.ok(isIsoString(exported.exportedAt), "exportedAt 应为 ISO 字符串");
  assert.equal(exported.id, skill.id);
  assert.equal(exported.name, skill.name);
  assert.equal(exported.description, skill.description);
  assert.equal(exported.prompt, skill.prompt);
  assert.deepEqual(exported.tools, skill.tools);
  assert.deepEqual(exported.policy, skill.policy);
  assert.deepEqual(exported.examples, skill.examples);
  assert.equal(exported.createdAt, skill.createdAt);
  assert.equal(exported.updatedAt, skill.updatedAt);
});

test("toSkillExport：description 缺失时导出 null（稳定 JSON 形状）", () => {
  const exported = toSkillExport(makeSkill({ description: undefined }));
  assert.equal(exported.description, null);
  assert.ok(Object.prototype.hasOwnProperty.call(exported, "description"));
});

test("toSkillExport：可 JSON 序列化且往返后内容不变", () => {
  const exported = toSkillExport(makeSkill());
  const roundTripped = JSON.parse(JSON.stringify(exported)) as Record<string, unknown>;

  assert.equal(roundTripped.name, "Code Explainer");
  assert.deepEqual(roundTripped.tools, VALID_TOOLS);
  assert.deepEqual(roundTripped.policy, { deny: [], requireApproval: [] });
});

test("skillExportFilename：ASCII 名称变成 <slug>.json", () => {
  assert.equal(skillExportFilename(makeSkill({ name: "Code Explainer" })), "Code_Explainer.json");
  assert.equal(skillExportFilename(makeSkill({ name: "v1.2-rc" })), "v1.2-rc.json");
  assert.equal(skillExportFilename(makeSkill({ name: "a/b:c" })), "a_b_c.json");
});

test("skillExportFilename：纯非 ASCII 名称回退 skill.json（避免 header 乱码）", () => {
  assert.equal(skillExportFilename(makeSkill({ name: "代码讲解" })), "skill.json");
  assert.equal(skillExportFilename(makeSkill({ name: "  !!  " })), "skill.json");
});

test("skillExportFilename：超长名称截断到 60 字符 slug", () => {
  const filename = skillExportFilename(makeSkill({ name: "a".repeat(120) }));
  assert.equal(filename, `${"a".repeat(60)}.json`);
});

// ── skillServerIds / skillAllowsTool（runtime merge helper）──────────────────

test("skillServerIds：按 tools 出现顺序去重 server；空 tools → []", () => {
  assert.deepEqual(skillServerIds(makeSkill()), ["codepilot"]);
  assert.deepEqual(
    skillServerIds(
      makeSkill({
        tools: [
          { server: "ops", name: "deploy" },
          { server: "codepilot", name: "search_code" },
          { server: "ops", name: "status" },
        ],
      }),
    ),
    ["ops", "codepilot"],
  );
  assert.deepEqual(skillServerIds(makeSkill({ tools: [] })), []);
});

test("skillAllowsTool：tools 为空表示不限制（兼容普通 run）", () => {
  const skill = makeSkill({ tools: [] });
  assert.equal(skillAllowsTool(skill, "codepilot", "search_code"), true);
  assert.equal(skillAllowsTool(skill, "ops", "deploy"), true);
  assert.equal(skillAllowsTool(skill, "unknown", "whatever"), true);
});

test("skillAllowsTool：只允许 Skill 明确列出的 server + tool 组合", () => {
  const skill = makeSkill();
  assert.equal(skillAllowsTool(skill, "codepilot", "search_code"), true);
  assert.equal(skillAllowsTool(skill, "codepilot", "read_file"), true);
  // 同 server 但 tool 不在列表
  assert.equal(skillAllowsTool(skill, "codepilot", "write_file"), false);
  // 同 tool 但 server 不在列表
  assert.equal(skillAllowsTool(skill, "demo", "search_code"), false);
  // 大小写敏感
  assert.equal(skillAllowsTool(skill, "codepilot", "Search_Code"), false);
  assert.equal(skillAllowsTool(skill, "CodePilot", "search_code"), false);
});

test("skillAllowsTool：跨 server 的 Skill 各自独立判定（不因 server 命中而放行所有工具）", () => {
  const skill = makeSkill({
    tools: [
      { server: "codepilot", name: "search_code" },
      { server: "demo", name: "echo" },
    ],
  });
  assert.equal(skillAllowsTool(skill, "codepilot", "search_code"), true);
  assert.equal(skillAllowsTool(skill, "demo", "echo"), true);
  assert.equal(skillAllowsTool(skill, "codepilot", "echo"), false);
  assert.equal(skillAllowsTool(skill, "demo", "search_code"), false);
});
