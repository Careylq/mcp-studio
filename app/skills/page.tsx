"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import "./skills.css";

/**
 * M6 `/skills`：把「提示词 + 工具 + 策略 + 示例」打包成可复用 Skill。
 *
 * 契约见 13-M6-设计.md：
 * - GET    /api/skills              → 列表
 * - POST   /api/skills              → 创建
 * - GET    /api/skills/[id]         → 详情
 * - PUT    /api/skills/[id]         → 更新
 * - DELETE /api/skills/[id]         → 删除
 * - GET    /api/skills/[id]/export  → 导出 JSON（Content-Disposition）
 * - 工具目录来自 /api/mcp/servers + /api/mcp/servers/[id]/tools
 *
 * 后端（T18）与前端并行开发：所有响应都做防御性解析；接口未就绪（404 / 非 JSON）
 * 时只在列表 / 表单上显示明确错误，页面本身照常渲染，不白屏、不崩溃。
 */

const LOGIN_PATH = "/login?next=/skills";
const MAX_NAME = 80;
const MAX_PROMPT = 8000;

type Server = { id: string; name: string; transport?: string };

type ToolInfo = { name: string; description?: string };

/** Skill 中引用的工具：`{ server, name }`。 */
type ToolRef = { server: string; name: string };

type SkillPolicy = { deny: string[]; requireApproval: string[] };

type Skill = {
  id: string;
  name: string;
  description: string;
  prompt: string;
  tools: ToolRef[];
  policy: SkillPolicy;
  examples: unknown;
  createdAt?: string;
  updatedAt?: string;
};

type ToolGroup = {
  server: Server;
  tools: ToolInfo[];
  loading: boolean;
  error: string;
};

type Notice = { tone: "ok" | "warn"; text: string };

// ── 通用工具（与 /runs 页面同风格的防御性解析）────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    if (err.message === "Failed to fetch") {
      return "无法连接服务器，请确认开发服务器是否在运行";
    }
    return err.message;
  }
  return String(err);
}

function messageOf(record: Record<string, unknown>): string {
  for (const key of ["message", "error", "detail"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

async function responseError(res: Response): Promise<string> {
  const fallback = `请求失败（HTTP ${res.status}）`;

  try {
    const text = await res.text();
    if (!text.trim()) return fallback;

    // 非 HTML：优先取 JSON 里的 error / message 字段。
    if (!text.trimStart().startsWith("<")) {
      let parsed: unknown;
      let parsedOk = false;
      try {
        parsed = JSON.parse(text);
        parsedOk = true;
      } catch {
        // 非 JSON 的纯文本错误
      }

      if (parsedOk) {
        if (isRecord(parsed)) {
          const message = messageOf(parsed);
          if (message) return message;
        }
        return fallback;
      }

      return `${fallback}：${text.trim().slice(0, 200)}`;
    }

    // HTML 响应（Next.js 404 页 / 登录页 / 代理错误页）：给出可读错误。
    if (res.status === 404) {
      return "接口未就绪（HTTP 404）：该 API 尚未实现或路径不存在";
    }
    if (res.status === 429) {
      return "请求过于频繁，请稍后再试";
    }
    return `${fallback}：接口返回了 HTML 页面（可能是 404 / 登录页）`;
  } catch {
    return fallback;
  }
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// ── 工具 key / 解析 ────────────────────────────────────────

function toolKey(tool: ToolRef): string {
  return `${tool.server}\u0000${tool.name}`;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function normalizeTools(value: unknown): ToolRef[] {
  if (!Array.isArray(value)) return [];

  const result: ToolRef[] = [];
  const seen = new Set<string>();

  for (const item of value) {
    let tool: ToolRef | null = null;

    if (isRecord(item) && typeof item.name === "string" && item.name.trim()) {
      const server = typeof item.server === "string" ? item.server.trim() : "";
      tool = { server, name: item.name.trim() };
    } else if (typeof item === "string" && item.trim()) {
      tool = { server: "", name: item.trim() };
    }

    if (!tool) continue;
    const key = toolKey(tool);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tool);
  }

  return result;
}

function normalizePolicy(value: unknown): SkillPolicy {
  const record = isRecord(value) ? value : {};
  return {
    deny: stringList(record.deny),
    requireApproval: stringList(record.requireApproval),
  };
}

function normalizeSkill(data: unknown, fallbackId?: string): Skill | null {
  if (!isRecord(data)) return null;

  // 兼容 `{ skill: {...} }` 与直接返回 skill 对象两种写法。
  const source = isRecord(data.skill) ? data.skill : data;
  const id =
    typeof source.id === "string" && source.id.trim() ? source.id : fallbackId;

  if (!id) return null;

  return {
    id,
    name: asString(source.name) ?? id,
    description: typeof source.description === "string" ? source.description : "",
    prompt: typeof source.prompt === "string" ? source.prompt : "",
    tools: normalizeTools(source.tools),
    policy: normalizePolicy(source.policy),
    examples: source.examples ?? null,
    createdAt: typeof source.createdAt === "string" ? source.createdAt : undefined,
    updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : undefined,
  };
}

function extractSkills(data: unknown): Skill[] {
  const raw: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.skills)
      ? data.skills
      : [];

  const result: Skill[] = [];
  for (const item of raw) {
    const skill = normalizeSkill(item);
    if (skill) result.push(skill);
  }
  return result;
}

function extractServers(data: unknown): Server[] {
  const raw: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.servers)
      ? data.servers
      : [];

  const result: Server[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const name = typeof item.name === "string" && item.name ? item.name : item.id;
    const transport = typeof item.transport === "string" ? item.transport : undefined;
    result.push({ id: item.id, name, transport });
  }
  return result;
}

function extractTools(data: unknown): ToolInfo[] {
  const raw: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.tools)
      ? data.tools
      : [];

  const result: ToolInfo[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    result.push({
      name: item.name,
      description: typeof item.description === "string" ? item.description : undefined,
    });
  }
  return result;
}

function formatExamples(value: unknown): string {
  if (value === null || value === undefined) return "";
  // 后端把「无示例」统一读成 []；编辑器里显示空文本，避免每次都要先删掉 []。
  if (Array.isArray(value) && value.length === 0) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "";
  }
}

// ── 导出下载 ───────────────────────────────────────────────

function filenameFromDisposition(value: string | null): string | undefined {
  if (!value) return undefined;
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(value);
  if (!match) return undefined;
  const raw = match[1].trim();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function safeFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "skill";
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

// ── 页面 ───────────────────────────────────────────────────

export default function SkillsPage() {
  const router = useRouter();

  // 列表
  const [skills, setSkills] = useState<Skill[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");

  // 当前选中的 Skill（null = 新建）
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);

  // 表单
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [tools, setTools] = useState<ToolRef[]>([]);
  const [policy, setPolicy] = useState<SkillPolicy>({ deny: [], requireApproval: [] });
  const [examplesText, setExamplesText] = useState("");

  // 操作状态
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);

  // 工具目录（按 server 分组）
  const [groups, setGroups] = useState<ToolGroup[]>([]);
  const [toolsLoading, setToolsLoading] = useState(true);
  const [toolsError, setToolsError] = useState("");

  const goLogin = useCallback(() => {
    router.replace(LOGIN_PATH);
  }, [router]);

  const fetchSkillList = useCallback(async (): Promise<{ skills: Skill[]; error: string }> => {
    try {
      const res = await fetch("/api/skills", { headers: { Accept: "application/json" } });

      if (res.status === 401) {
        goLogin();
        return { skills: [], error: "" };
      }
      if (!res.ok) {
        return { skills: [], error: `无法加载 Skill 列表：${await responseError(res)}` };
      }

      const list = extractSkills(await res.json());
      setSkills(list);
      return { skills: list, error: "" };
    } catch (err) {
      return { skills: [], error: `无法加载 Skill 列表：${errorText(err)}` };
    }
  }, [goLogin]);

  const refreshSkills = useCallback(async () => {
    setListLoading(true);
    try {
      const { error } = await fetchSkillList();
      setListError(error);
    } finally {
      setListLoading(false);
    }
  }, [fetchSkillList]);

  // 首次进入：加载 Skill 列表。
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const { error } = await fetchSkillList();
      if (cancelled) return;
      setListError(error);
      setListLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [fetchSkillList]);

  // 首次进入：加载 server 列表 + 每个 server 的工具（按 server 分组）。
  useEffect(() => {
    let cancelled = false;

    (async () => {
      setToolsLoading(true);
      setToolsError("");

      try {
        const res = await fetch("/api/mcp/servers", {
          headers: { Accept: "application/json" },
        });

        if (cancelled) return;
        if (res.status === 401) {
          goLogin();
          return;
        }
        if (!res.ok) {
          setToolsError(`无法获取 MCP server 列表：${await responseError(res)}`);
          return;
        }

        const list = extractServers(await res.json());
        if (cancelled) return;

        if (list.length === 0) {
          setToolsError("MCP server 列表为空，暂时无法选择工具。");
          return;
        }

        setGroups(list.map((server) => ({ server, tools: [], loading: true, error: "" })));

        await Promise.all(
          list.map(async (server) => {
            const patch = (next: Partial<Omit<ToolGroup, "server">>) => {
              if (cancelled) return;
              setGroups((prev) =>
                prev.map((group) =>
                  group.server.id === server.id ? { ...group, ...next } : group,
                ),
              );
            };

            try {
              const toolsRes = await fetch(
                `/api/mcp/servers/${encodeURIComponent(server.id)}/tools`,
                { headers: { Accept: "application/json" } },
              );

              if (toolsRes.status === 401) {
                goLogin();
                return;
              }
              if (!toolsRes.ok) {
                patch({ loading: false, error: await responseError(toolsRes) });
                return;
              }

              patch({ loading: false, tools: extractTools(await toolsRes.json()) });
            } catch (err) {
              patch({ loading: false, error: errorText(err) });
            }
          }),
        );
      } catch (err) {
        if (!cancelled) setToolsError(`无法获取 MCP 工具目录：${errorText(err)}`);
      } finally {
        if (!cancelled) setToolsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [goLogin]);

  // ── 表单 <-> Skill ─────────────────────────────────────

  function resetForm() {
    setSelectedId(null);
    setName("");
    setDescription("");
    setPrompt("");
    setTools([]);
    setPolicy({ deny: [], requireApproval: [] });
    setExamplesText("");
    setFormError("");
    setNotice(null);
  }

  function applySkill(skill: Skill) {
    setSelectedId(skill.id);
    setName(skill.name);
    setDescription(skill.description);
    setPrompt(skill.prompt);
    setTools(skill.tools);
    setPolicy(skill.policy);
    setExamplesText(formatExamples(skill.examples));
    setFormError("");
    setNotice(null);
  }

  /** 详情接口不可用时回退到列表数据（列表若返回完整字段则仍可编辑）。 */
  function applyFallback(id: string, message: string): void {
    const fallback = skills.find((item) => item.id === id);
    if (fallback && fallback.prompt.trim()) {
      applySkill(fallback);
      setNotice({
        tone: "warn",
        text: `详情接口不可用（${message}），已使用列表数据编辑，请谨慎保存。`,
      });
      return;
    }
    setFormError(`无法加载 Skill 详情：${message}`);
  }

  async function openSkill(id: string) {
    if (detailLoadingId || saving) return;

    setDetailLoadingId(id);
    setFormError("");
    setNotice(null);

    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}`, {
        headers: { Accept: "application/json" },
      });

      if (res.status === 401) {
        goLogin();
        return;
      }
      if (!res.ok) {
        applyFallback(id, await responseError(res));
        return;
      }

      const skill = normalizeSkill(await res.json(), id);
      if (!skill) {
        setFormError("Skill 详情数据格式不正确，无法编辑。");
        return;
      }

      applySkill(skill);
    } catch (err) {
      applyFallback(id, errorText(err));
    } finally {
      setDetailLoadingId(null);
    }
  }

  // ── 工具多选 ───────────────────────────────────────────

  const catalogReady = !toolsLoading && groups.length > 0;

  function toggleTool(tool: ToolRef) {
    const key = toolKey(tool);
    setTools((prev) =>
      prev.some((item) => toolKey(item) === key)
        ? prev.filter((item) => toolKey(item) !== key)
        : [...prev, tool],
    );
  }

  function isToolSelected(tool: ToolRef): boolean {
    const key = toolKey(tool);
    return tools.some((item) => toolKey(item) === key);
  }

  /** 已选但当前 server 目录里找不到的工具（例如 server 暂时不可用）：仍展示、可取消。 */
  const unavailableTools = useMemo(() => {
    if (!catalogReady) return [];
    const available = new Set<string>();
    for (const group of groups) {
      for (const tool of group.tools) {
        available.add(toolKey({ server: group.server.id, name: tool.name }));
      }
    }
    return tools.filter((tool) => !available.has(toolKey(tool)));
  }, [catalogReady, groups, tools]);

  // ── 策略多选 ───────────────────────────────────────────

  /** 策略按工具名配置：选项 = 已选工具名 ∪ 已有策略值。 */
  const policyOptions = useMemo(() => {
    const names = new Set<string>();
    for (const tool of tools) names.add(tool.name);
    for (const value of policy.deny) names.add(value);
    for (const value of policy.requireApproval) names.add(value);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [tools, policy]);

  function togglePolicy(kind: "deny" | "requireApproval", toolName: string) {
    const list = policy[kind];
    const next = list.includes(toolName)
      ? list.filter((item) => item !== toolName)
      : [...list, toolName];

    if (kind === "deny") {
      setPolicy((prev) => ({ ...prev, deny: next }));
    } else {
      setPolicy((prev) => ({ ...prev, requireApproval: next }));
    }
  }

  // ── 保存 / 删除 / 导出 ─────────────────────────────────

  async function save() {
    if (saving) return;

    const trimmedName = name.trim();
    if (trimmedName.length < 1 || trimmedName.length > MAX_NAME) {
      setFormError(`Skill 名称长度必须在 1..${MAX_NAME} 字符之间`);
      return;
    }

    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < 1 || trimmedPrompt.length > MAX_PROMPT) {
      setFormError(`Prompt 长度必须在 1..${MAX_PROMPT} 字符之间`);
      return;
    }

    let examples: unknown[] = [];
    if (examplesText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(examplesText);
      } catch (err) {
        setFormError(`examples 不是合法 JSON：${errorText(err)}`);
        return;
      }
      if (!Array.isArray(parsed)) {
        setFormError('examples 必须是 JSON 数组，例如 [{"input":"...","output":"..."}]');
        return;
      }
      // 与后端校验对齐（lib/skills.ts）：每一项都必须是 { input, output } 字符串对象。
      const invalidIndex = parsed.findIndex(
        (item) =>
          !isRecord(item) ||
          typeof item.input !== "string" ||
          typeof item.output !== "string",
      );
      if (invalidIndex !== -1) {
        setFormError(
          `examples[${invalidIndex}] 必须是 {"input":"...","output":"..."} 对象（input / output 均为字符串）`,
        );
        return;
      }
      examples = parsed;
    }

    setSaving(true);
    setFormError("");
    setNotice(null);

    const payload = {
      name: trimmedName,
      description: description.trim(),
      prompt: trimmedPrompt,
      tools,
      policy: { deny: policy.deny, requireApproval: policy.requireApproval },
      examples,
    };

    try {
      const res = await fetch(
        selectedId ? `/api/skills/${encodeURIComponent(selectedId)}` : "/api/skills",
        {
          method: selectedId ? "PUT" : "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
        },
      );

      if (res.status === 401) {
        goLogin();
        return;
      }
      if (!res.ok) {
        setFormError(`保存失败：${await responseError(res)}`);
        return;
      }

      // 响应可能直接是 skill、`{skill}`、或空 body / `{ok:true}`：都做容错。
      // 不带 fallbackId，避免把 `{ok:true}` 误当成「详情响应缺少字段」而清空表单。
      let saved: Skill | null = null;
      try {
        saved = normalizeSkill(await res.json());
      } catch {
        saved = null;
      }
      if (saved) applySkill(saved);
      else setSelectedId(selectedId);

      const { skills: fresh, error } = await fetchSkillList();
      setListError(error);

      // 创建时若后端没返回 id，从刷新后的列表里按名称找回来。
      let nextId = saved?.id ?? selectedId;
      if (!nextId) {
        const match = fresh.find((item) => item.name === trimmedName);
        if (match) nextId = match.id;
      }
      if (nextId) setSelectedId(nextId);

      setNotice(
        error
          ? { tone: "warn", text: `已保存 Skill，但列表刷新失败：${error}` }
          : { tone: "ok", text: selectedId ? "已保存修改。" : "已创建 Skill。" },
      );
    } catch (err) {
      setFormError(`保存失败：${errorText(err)}`);
    } finally {
      setSaving(false);
    }
  }

  async function removeSkill() {
    if (!selectedId || deleting) return;
    if (!window.confirm(`确定删除 Skill「${name.trim() || selectedId}」？此操作不可撤销。`)) {
      return;
    }

    setDeleting(true);
    setFormError("");
    setNotice(null);

    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(selectedId)}`, {
        method: "DELETE",
        headers: { Accept: "application/json" },
      });

      if (res.status === 401) {
        goLogin();
        return;
      }
      if (!res.ok) {
        setFormError(`删除失败：${await responseError(res)}`);
        return;
      }

      const { error } = await fetchSkillList();
      setListError(error);
      resetForm();
      setNotice(
        error
          ? { tone: "warn", text: `已删除 Skill，但列表刷新失败：${error}` }
          : { tone: "ok", text: "已删除 Skill。" },
      );
    } catch (err) {
      setFormError(`删除失败：${errorText(err)}`);
    } finally {
      setDeleting(false);
    }
  }

  async function exportSkill(id: string, label: string) {
    if (exporting) return;

    setExporting(true);
    setFormError("");
    setNotice(null);

    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}/export`, {
        headers: { Accept: "application/json" },
      });

      if (res.status === 401) {
        goLogin();
        return;
      }
      if (!res.ok) {
        setFormError(`导出失败：${await responseError(res)}`);
        return;
      }

      const blob = await res.blob();
      const filename =
        filenameFromDisposition(res.headers.get("content-disposition")) ??
        `${safeFilename(label)}.json`;

      downloadBlob(blob, filename);
      setNotice({ tone: "ok", text: `已导出 ${filename}` });
    } catch (err) {
      setFormError(`导出失败：${errorText(err)}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <main className="skills-page">
      <header className="skills-head">
        <div>
          <Link href="/" className="back">
            ← 返回首页
          </Link>
          <h1>Skills</h1>
          <p className="sub">
            把「提示词 + 工具 + 策略 + 示例」打包成可复用 Skill，保存后在 Agent Runs
            里一键运行（限定工具、合并策略）。
          </p>
        </div>
        <div className="skills-head-actions">
          <Link href="/runs" className="back">
            Agent Runs →
          </Link>
          <Link href="/studio" className="back">
            工具检查器 →
          </Link>
          <button type="button" className="skills-new" onClick={resetForm}>
            + 新建 Skill
          </button>
        </div>
      </header>

      <div className="skills-grid">
        <aside className="panel skills-list-panel">
          <div className="skills-panel-head">
            <h2>Skill 列表</h2>
            <button
              type="button"
              className="skills-refresh"
              onClick={() => void refreshSkills()}
              disabled={listLoading}
            >
              {listLoading ? "加载中…" : "刷新"}
            </button>
          </div>

          {listError ? <div className="error">{listError}</div> : null}

          {listLoading && skills.length === 0 ? <div className="muted">加载中…</div> : null}

          {!listLoading && !listError && skills.length === 0 ? (
            <div className="muted">还没有 Skill。点击「新建 Skill」创建第一个。</div>
          ) : null}

          <div className="skills-list">
            {skills.map((skill) => (
              <div
                key={skill.id}
                className={`skills-item ${selectedId === skill.id ? "active" : ""}`}
              >
                <button
                  type="button"
                  className="skills-item-main"
                  onClick={() => void openSkill(skill.id)}
                  disabled={detailLoadingId !== null || saving}
                  title={skill.id}
                >
                  <span className="skills-item-name">{skill.name}</span>
                  {skill.description ? (
                    <span className="skills-item-desc">{skill.description}</span>
                  ) : null}
                  <span className="skills-item-meta">
                    {detailLoadingId === skill.id
                      ? "加载详情…"
                      : `${skill.tools.length} 个工具${
                          skill.updatedAt
                            ? ` · 更新 ${formatTime(skill.updatedAt)}`
                            : skill.createdAt
                              ? ` · 创建 ${formatTime(skill.createdAt)}`
                              : ""
                        }`}
                  </span>
                </button>
                <Link
                  className="skills-item-run"
                  href={`/runs?skillId=${encodeURIComponent(skill.id)}`}
                  title="在 Agent Runs 中运行该 Skill"
                >
                  运行 →
                </Link>
              </div>
            ))}
          </div>
        </aside>

        <section className="skills-editor">
          <form
            className="panel skills-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="skills-panel-head">
              <h2>{selectedId ? "编辑 Skill" : "新建 Skill"}</h2>
              {selectedId ? (
                <code className="skills-id">{selectedId}</code>
              ) : (
                <span className="muted">未保存</span>
              )}
            </div>

            {formError ? (
              <div className="error" role="alert">
                {formError}
              </div>
            ) : null}

            {notice ? (
              <div className={`skills-notice skills-notice-${notice.tone}`} role="status">
                {notice.text}
              </div>
            ) : null}

            <label className="field">
              <span>名称 *</span>
              <input
                type="text"
                value={name}
                maxLength={MAX_NAME}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：Code Explainer"
              />
              <small>1..{MAX_NAME} 字符。</small>
            </label>

            <label className="field">
              <span>描述</span>
              <input
                type="text"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="这个 Skill 解决什么问题？"
              />
            </label>

            <label className="field">
              <span>Prompt *</span>
              <textarea
                rows={6}
                value={prompt}
                maxLength={MAX_PROMPT}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="例如：你是一个代码讲解 Agent。先 search_code，再 read_file，最后给出带行号的解释。"
              />
              <small>作为 system 前缀注入运行；1..{MAX_PROMPT} 字符。</small>
            </label>

            <div className="skills-tools">
              <span className="skills-label">工具（按 MCP server 分组多选）</span>

              {toolsLoading && groups.length === 0 ? (
                <div className="muted">工具目录加载中…</div>
              ) : null}

              {toolsError ? <div className="error">{toolsError}</div> : null}

              {groups.map((group) => (
                <div key={group.server.id} className="skills-group">
                  <div className="skills-group-head">
                    <span className="skills-group-name">{group.server.name}</span>
                    <small>
                      {group.server.id}
                      {group.server.transport ? ` · ${group.server.transport}` : ""}
                    </small>
                    {group.loading ? <small>加载工具…</small> : null}
                  </div>

                  {group.error ? (
                    <div className="skills-group-error">工具加载失败：{group.error}</div>
                  ) : null}

                  {group.tools.map((tool) => {
                    const ref: ToolRef = { server: group.server.id, name: tool.name };
                    const checked = isToolSelected(ref);
                    return (
                      <label
                        key={tool.name}
                        className={`skills-check ${checked ? "on" : ""}`}
                        title={tool.description}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleTool(ref)}
                        />
                        <span>{tool.name}</span>
                      </label>
                    );
                  })}

                  {!group.loading && !group.error && group.tools.length === 0 ? (
                    <small className="muted">该 server 未返回工具</small>
                  ) : null}
                </div>
              ))}

              {unavailableTools.length > 0 ? (
                <div className="skills-group skills-group-missing">
                  <div className="skills-group-head">
                    <span className="skills-group-name">当前工具目录中未找到</span>
                    <small>仍会保存，可取消勾选</small>
                  </div>
                  {unavailableTools.map((tool) => (
                    <label key={toolKey(tool)} className="skills-check on">
                      <input type="checkbox" checked onChange={() => toggleTool(tool)} />
                      <span>
                        {tool.server ? `${tool.server} / ` : ""}
                        {tool.name}
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="skills-tools">
              <span className="skills-label">策略（简化版：按工具名）</span>
              {policyOptions.length === 0 ? (
                <div className="muted">先选择工具，再配置 deny / requireApproval。</div>
              ) : (
                <div className="skills-policy-cols">
                  <div className="skills-policy-col">
                    <strong>deny（直接拒绝）</strong>
                    {policyOptions.map((toolName) => (
                      <label key={toolName} className="skills-check">
                        <input
                          type="checkbox"
                          checked={policy.deny.includes(toolName)}
                          onChange={() => togglePolicy("deny", toolName)}
                        />
                        <span>{toolName}</span>
                      </label>
                    ))}
                    <small>命中即拒绝，不进入人工审批。</small>
                  </div>

                  <div className="skills-policy-col">
                    <strong>requireApproval（人工审批）</strong>
                    {policyOptions.map((toolName) => (
                      <label key={toolName} className="skills-check">
                        <input
                          type="checkbox"
                          checked={policy.requireApproval.includes(toolName)}
                          onChange={() => togglePolicy("requireApproval", toolName)}
                        />
                        <span>{toolName}</span>
                      </label>
                    ))}
                    <small>运行到这些工具时先弹窗等人工批准。</small>
                  </div>
                </div>
              )}
            </div>

            <label className="field">
              <span>示例 examples（可选，JSON 数组）</span>
              <textarea
                rows={6}
                value={examplesText}
                onChange={(event) => setExamplesText(event.target.value)}
                placeholder={'[\n  { "input": "readFileTool 在哪定义", "output": "lib/tools.ts:23" }\n]'}
                spellCheck={false}
              />
              <small>格式：[{`{"input": "...", "output": "..."}`}]；留空表示不保存示例。</small>
            </label>

            <div className="skills-actions">
              <button type="submit" className="call" disabled={saving}>
                {saving ? "保存中…" : selectedId ? "保存修改" : "创建 Skill"}
              </button>

              <button
                type="button"
                className="skills-btn skills-btn-danger"
                onClick={() => void removeSkill()}
                disabled={!selectedId || deleting || saving}
              >
                {deleting ? "删除中…" : "删除"}
              </button>

              <button
                type="button"
                className="skills-btn"
                onClick={() =>
                  selectedId ? void exportSkill(selectedId, name.trim() || selectedId) : undefined
                }
                disabled={!selectedId || exporting || saving}
              >
                {exporting ? "导出中…" : "导出 JSON"}
              </button>

              {selectedId ? (
                <Link
                  className="skills-run-link"
                  href={`/runs?skillId=${encodeURIComponent(selectedId)}`}
                >
                  运行 Skill →
                </Link>
              ) : (
                <span className="muted">保存后可运行</span>
              )}
            </div>
          </form>
        </section>
      </div>
    </main>
  );
}
