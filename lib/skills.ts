/**
 * M6 Skill：类型、校验、Postgres CRUD、导出。
 *
 * 契约见 `09-项目二-MCP-Studio/13-M6-设计.md` 第四 / 五节：
 *
 *   Skill = 提示词 + 工具 + 策略 + 示例
 *   {
 *     name: "Code Explainer" (1..80),
 *     description?: string,
 *     prompt: "..." (1..8000),
 *     tools: [{ server, name }],
 *     policy?: { deny?: string[], requireApproval?: string[] },
 *     examples?: [{ input, output }]
 *   }
 *
 * 表 `McpSkill`；只存 DB（进程重启不丢）。
 * 校验在 API 层做（`parseSkillCreate` / `parseSkillPatch`），保存时只校验 server
 * 是否已注册（不做网络探测工具是否存在，避免保存被外部 server 可用性阻塞）。
 */

import { Prisma } from "@prisma/client";

import { getServer, SERVERS } from "@/lib/mcp/registry";
import { getDb } from "@/lib/db";

/** name 长度上限（设计契约）。 */
export const SKILL_NAME_MAX = 80;

/** prompt 长度上限（设计契约）。 */
export const SKILL_PROMPT_MAX = 8000;

/** Skill 里引用的一个工具（跨 MCP server）。 */
export type SkillTool = { server: string; name: string };

/** Skill 策略：强制拒绝 / 强制人工审批的工具名列表。 */
export type SkillPolicy = {
  deny: string[];
  requireApproval: string[];
};

/** Skill 示例：输入 → 期望输出（写进 system prompt 供模型参考）。 */
export type SkillExample = { input: string; output: string };

/** 对外返回的 Skill（JSON 友好：时间一律 ISO 字符串）。 */
export type Skill = {
  id: string;
  name: string;
  description?: string;
  prompt: string;
  tools: SkillTool[];
  policy: SkillPolicy;
  examples: SkillExample[];
  createdAt: string;
  updatedAt: string;
};

/** POST /api/skills 的合法输入。 */
export type SkillCreateInput = {
  name: string;
  description?: string;
  prompt: string;
  tools: SkillTool[];
  policy: SkillPolicy;
  examples: SkillExample[];
};

/** PUT /api/skills/[id] 的合法输入：字段全部可选，显式 null 表示清空。 */
export type SkillPatchInput = {
  name?: string;
  description?: string | null;
  prompt?: string;
  tools?: SkillTool[];
  policy?: SkillPolicy;
  examples?: SkillExample[];
};

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** 请求体校验失败（API 层转 400）。 */
export class SkillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillValidationError";
  }
}

/** 数据库未配置（API 层转 503）。 */
export class SkillStoreUnavailableError extends Error {
  constructor() {
    super("数据库未配置，Skill 功能不可用");
    this.name = "SkillStoreUnavailableError";
  }
}

// ── 校验 ────────────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireBodyObject(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new SkillValidationError("请求体必须是 JSON 对象");
  }
  return raw;
}

function parseName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SkillValidationError("name 必须是字符串");
  }
  const name = raw.trim();
  if (name.length < 1 || name.length > SKILL_NAME_MAX) {
    throw new SkillValidationError(
      `name 长度必须在 1..${SKILL_NAME_MAX} 字符之间`,
    );
  }
  return name;
}

function parsePrompt(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SkillValidationError("prompt 必须是字符串");
  }
  const prompt = raw.trim();
  if (prompt.length < 1 || prompt.length > SKILL_PROMPT_MAX) {
    throw new SkillValidationError(
      `prompt 长度必须在 1..${SKILL_PROMPT_MAX} 字符之间`,
    );
  }
  return prompt;
}

function parseDescription(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new SkillValidationError("description 必须是字符串或 null");
  }
  const description = raw.trim();
  return description.length > 0 ? description : null;
}

function parseTools(raw: unknown): SkillTool[] {
  if (!Array.isArray(raw)) {
    throw new SkillValidationError("tools 必须是数组");
  }

  const tools: SkillTool[] = [];
  const seen = new Set<string>();

  raw.forEach((item, index) => {
    if (!isPlainObject(item)) {
      throw new SkillValidationError(`tools[${index}] 必须是 { server, name } 对象`);
    }
    const server = typeof item.server === "string" ? item.server.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!server || !name) {
      throw new SkillValidationError(
        `tools[${index}] 的 server / name 必须是非空字符串`,
      );
    }
    if (!getServer(server)) {
      const available = SERVERS.map((item) => item.id).join(", ");
      throw new SkillValidationError(
        `tools[${index}].server 不存在：${server}（可用：${available}）`,
      );
    }
    const key = `${server}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    tools.push({ server, name });
  });

  return tools;
}

function parseToolNameList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SkillValidationError(`${field} 必须是字符串数组`);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new SkillValidationError(`${field}[${index}] 必须是非空字符串`);
    }
    const name = item.trim();
    if (seen.has(name)) return;
    seen.add(name);
    names.push(name);
  });
  return names;
}

function parsePolicy(raw: unknown): SkillPolicy {
  if (raw === undefined || raw === null) {
    return { deny: [], requireApproval: [] };
  }
  if (!isPlainObject(raw)) {
    throw new SkillValidationError("policy 必须是对象");
  }
  return {
    deny: parseToolNameList(raw.deny, "policy.deny"),
    requireApproval: parseToolNameList(
      raw.requireApproval,
      "policy.requireApproval",
    ),
  };
}

function parseExamples(raw: unknown): SkillExample[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SkillValidationError("examples 必须是数组");
  }
  return raw.map((item, index) => {
    if (!isPlainObject(item)) {
      throw new SkillValidationError(`examples[${index}] 必须是对象`);
    }
    if (typeof item.input !== "string" || typeof item.output !== "string") {
      throw new SkillValidationError(
        `examples[${index}] 的 input / output 必须是字符串`,
      );
    }
    return { input: item.input, output: item.output };
  });
}

/**
 * 校验 POST /api/skills 请求体。
 * tools / policy / examples 省略时分别回退 [] / 空策略 / []。
 */
export function parseSkillCreate(raw: unknown): ParseResult<SkillCreateInput> {
  try {
    const body = requireBodyObject(raw);
    return {
      ok: true,
      value: {
        name: parseName(body.name),
        description:
          body.description === undefined
            ? undefined
            : (parseDescription(body.description) ?? undefined),
        prompt: parsePrompt(body.prompt),
        tools: body.tools === undefined ? [] : parseTools(body.tools),
        policy: parsePolicy(body.policy),
        examples: parseExamples(body.examples),
      },
    };
  } catch (error) {
    if (error instanceof SkillValidationError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

/** 校验 PUT /api/skills/[id] 请求体（至少一个字段；显式 null = 清空）。 */
export function parseSkillPatch(raw: unknown): ParseResult<SkillPatchInput> {
  try {
    const body = requireBodyObject(raw);
    const patch: SkillPatchInput = {};

    if ("name" in body) patch.name = parseName(body.name);
    if ("prompt" in body) patch.prompt = parsePrompt(body.prompt);
    if ("description" in body) {
      patch.description = parseDescription(body.description);
    }
    if ("tools" in body) patch.tools = parseTools(body.tools);
    if ("policy" in body) patch.policy = parsePolicy(body.policy);
    if ("examples" in body) patch.examples = parseExamples(body.examples);

    if (Object.keys(patch).length === 0) {
      throw new SkillValidationError("没有可更新的字段");
    }
    return { ok: true, value: patch };
  } catch (error) {
    if (error instanceof SkillValidationError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

// ── DB 行 ↔ Skill 映射 ──────────────────────────────────────────────────────

type DbSkillRow = Prisma.SkillGetPayload<Record<string, never>>;

function asJsonInput(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

/** 读 DB JSON 的工具列表（宽松：坏数据回退空数组，避免一条脏数据打挂列表）。 */
function readTools(raw: Prisma.JsonValue): SkillTool[] {
  if (!Array.isArray(raw)) return [];
  const tools: SkillTool[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof item.server === "string" &&
      typeof item.name === "string"
    ) {
      tools.push({ server: item.server, name: item.name });
    }
  }
  return tools;
}

function readStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function readPolicy(raw: Prisma.JsonValue | null): SkillPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { deny: [], requireApproval: [] };
  }
  return {
    deny: readStringList(raw.deny),
    requireApproval: readStringList(raw.requireApproval),
  };
}

function readExamples(raw: Prisma.JsonValue | null): SkillExample[] {
  if (!Array.isArray(raw)) return [];
  const examples: SkillExample[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof item.input === "string" &&
      typeof item.output === "string"
    ) {
      examples.push({ input: item.input, output: item.output });
    }
  }
  return examples;
}

function rowToSkill(row: DbSkillRow): Skill {
  const skill: Skill = {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    tools: readTools(row.tools),
    policy: readPolicy(row.policy),
    examples: readExamples(row.examples),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  if (row.description !== null) skill.description = row.description;
  return skill;
}

function requireDb() {
  const db = getDb();
  if (!db) throw new SkillStoreUnavailableError();
  return db;
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  );
}

// ── CRUD ────────────────────────────────────────────────────────────────────

/** 列出全部 Skill（最近更新的在前）。 */
export async function listSkills(): Promise<Skill[]> {
  const rows = await requireDb().skill.findMany({
    orderBy: { updatedAt: "desc" },
  });
  return rows.map(rowToSkill);
}

/** 读取单个 Skill；不存在返回 null。 */
export async function getSkill(id: string): Promise<Skill | null> {
  if (!id) return null;
  const row = await requireDb().skill.findUnique({ where: { id } });
  return row ? rowToSkill(row) : null;
}

/** 创建 Skill。 */
export async function createSkill(input: SkillCreateInput): Promise<Skill> {
  const row = await requireDb().skill.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      prompt: input.prompt,
      tools: asJsonInput(input.tools),
      policy: asJsonInput(input.policy),
      examples: asJsonInput(input.examples),
    },
  });
  return rowToSkill(row);
}

/** 部分更新 Skill；不存在返回 null。 */
export async function updateSkill(
  id: string,
  patch: SkillPatchInput,
): Promise<Skill | null> {
  const data: Prisma.SkillUpdateInput = {};

  if (patch.name !== undefined) data.name = patch.name;
  if (patch.prompt !== undefined) data.prompt = patch.prompt;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.tools !== undefined) data.tools = asJsonInput(patch.tools);
  if (patch.policy !== undefined) data.policy = asJsonInput(patch.policy);
  if (patch.examples !== undefined) data.examples = asJsonInput(patch.examples);

  try {
    const row = await requireDb().skill.update({ where: { id }, data });
    return rowToSkill(row);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

/** 删除 Skill；不存在返回 false。 */
export async function deleteSkill(id: string): Promise<boolean> {
  try {
    await requireDb().skill.delete({ where: { id } });
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

// ── 导出 / runtime 辅助 ─────────────────────────────────────────────────────

/**
 * 导出用 JSON：可跨环境搬运的 Skill 定义（含 version / exportedAt / 元信息）。
 */
export function toSkillExport(skill: Skill): Record<string, unknown> {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    id: skill.id,
    name: skill.name,
    description: skill.description ?? null,
    prompt: skill.prompt,
    tools: skill.tools,
    policy: skill.policy,
    examples: skill.examples,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  };
}

/** 导出文件名里用的 slug（非 ASCII 字符替换成 `_`，避免 header 乱码）。 */
export function skillExportFilename(skill: Skill): string {
  const slug = skill.name
    .replace(/[^\w.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return `${slug || "skill"}.json`;
}

/** Skill 里引用的所有 server id（去重、保持出现顺序）。 */
export function skillServerIds(skill: Skill): string[] {
  const ids: string[] = [];
  for (const tool of skill.tools) {
    if (!ids.includes(tool.server)) ids.push(tool.server);
  }
  return ids;
}

/** 工具是否被 Skill 允许（tools 为空表示不限制）。 */
export function skillAllowsTool(
  skill: Skill,
  serverId: string,
  toolName: string,
): boolean {
  if (skill.tools.length === 0) return true;
  return skill.tools.some(
    (tool) => tool.server === serverId && tool.name === toolName,
  );
}
