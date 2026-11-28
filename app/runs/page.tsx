"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import "./runs.css";

/**
 * M4 Agent Runs 页面。
 *
 * 契约见 09-M4-设计.md：
 * - POST /api/runs（text/event-stream）→ event: run | step | done | error
 * - GET  /api/runs            → { runs: [{ id, task, status, tokens, createdAt, eventCount }] }
 * - GET  /api/runs/[id]       → 完整 Run（含 events），用于回放
 *
 * 后端与前端并行开发：所有响应都做防御性解析，接口未就绪 / 404 / 非 SSE
 * 时只显示明确错误，不白屏、不崩溃。
 */

type RunStatus = "running" | "done" | "error";
type UiStatus = RunStatus | "idle";

type TraceEvent = {
  id?: string;
  runId?: string;
  seq?: number;
  type: string;
  tool?: string;
  args?: unknown;
  result?: unknown;
  text?: string;
  latencyMs?: number;
  tokens?: number;
  error?: string;
  createdAt?: string;
};

type RunSummary = {
  id: string;
  task: string;
  status?: RunStatus;
  tokens?: number;
  createdAt?: string;
  eventCount?: number;
};

type RunDetail = {
  id: string;
  task: string;
  status: RunStatus;
  events: TraceEvent[];
  final?: string;
  tokens?: number;
};

type Server = { id: string; name: string; transport?: string };

type SseFrame = { event: string; data: string };

const DEFAULT_SERVER_IDS = ["codepilot", "demo"];
const LOGIN_PATH = "/login?next=/runs";
const MAX_RESULT_CHARS = 1200;
const MAX_FINAL_CHARS = 4000;

const STATUS_LABEL: Record<UiStatus, string> = {
  idle: "待运行",
  running: "running",
  done: "done",
  error: "error",
};

// ── 通用工具 ───────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRunStatus(value: unknown): value is RunStatus {
  return value === "running" || value === "done" || value === "error";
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

function pretty(value: unknown, maxChars = MAX_RESULT_CHARS): string {
  let text: string;

  if (value === undefined || value === null) {
    text = "（无内容）";
  } else if (typeof value === "string") {
    text = value;
  } else {
    try {
      const json = JSON.stringify(value, null, 2);
      text = typeof json === "string" ? json : String(value);
    } catch {
      text = String(value);
    }
  }

  text = text.trim() || "（空）";
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
  }
  return text;
}

function formatTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

// ── 响应解析（容错）────────────────────────────────────────

function extractServers(data: unknown): Server[] {
  const raw: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.servers)
      ? data.servers
      : [];

  const servers: Server[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const name = typeof item.name === "string" && item.name ? item.name : item.id;
    const transport = typeof item.transport === "string" ? item.transport : undefined;
    servers.push({ id: item.id, name, transport });
  }
  return servers;
}

function extractRuns(data: unknown): RunSummary[] {
  const raw: unknown[] = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data.runs)
      ? data.runs
      : [];

  const runs: RunSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    runs.push({
      id: item.id,
      task: typeof item.task === "string" ? item.task : "",
      status: isRunStatus(item.status) ? item.status : undefined,
      tokens: typeof item.tokens === "number" ? item.tokens : undefined,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
      eventCount: typeof item.eventCount === "number" ? item.eventCount : undefined,
    });
  }
  return runs;
}

function normalizeEvent(item: unknown): TraceEvent | null {
  if (!isRecord(item) || typeof item.type !== "string") return null;
  return {
    id: typeof item.id === "string" ? item.id : undefined,
    runId: typeof item.runId === "string" ? item.runId : undefined,
    seq: typeof item.seq === "number" ? item.seq : undefined,
    type: item.type,
    tool: typeof item.tool === "string" ? item.tool : undefined,
    args: item.args,
    result: item.result,
    text: typeof item.text === "string" ? item.text : undefined,
    latencyMs: typeof item.latencyMs === "number" ? item.latencyMs : undefined,
    tokens: typeof item.tokens === "number" ? item.tokens : undefined,
    error: typeof item.error === "string" ? item.error : undefined,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
  };
}

function toTraceEvents(data: unknown): TraceEvent[] {
  if (!Array.isArray(data)) return [];
  const events: TraceEvent[] = [];
  for (const item of data) {
    const event = normalizeEvent(item);
    if (event) events.push(event);
  }
  return events;
}

function normalizeRun(data: unknown): RunDetail | null {
  if (!isRecord(data) || typeof data.id !== "string") return null;
  return {
    id: data.id,
    task: typeof data.task === "string" ? data.task : "",
    status: isRunStatus(data.status) ? data.status : "error",
    events: toTraceEvents(data.events),
    final: typeof data.final === "string" ? data.final : undefined,
    tokens: typeof data.tokens === "number" ? data.tokens : undefined,
  };
}

// ── SSE 解析 ───────────────────────────────────────────────

function parseJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** 解析单个 SSE 帧（一个空行分隔的块）。 */
function parseSseBlock(block: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const rawLine of block.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith(":")) continue;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }

  if (event === "message" && dataLines.length === 0) return null;
  return { event, data: dataLines.join("\n") };
}

/**
 * 逐块读取并解析 SSE。返回是否收到终止事件（done / error），
 * 由调用方判断“连接提前断开”。
 */
async function consumeSse(
  res: Response,
  onFrame: (event: string, data: unknown) => void,
): Promise<{ terminal: boolean; frames: number }> {
  if (!res.body) return { terminal: false, frames: 0 };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let terminal = false;
  let frames = 0;

  const dispatch = (block: string) => {
    const frame = parseSseBlock(block);
    if (!frame) return;
    frames += 1;
    if (frame.event === "done" || frame.event === "error") terminal = true;
    onFrame(frame.event, parseJson(frame.data));
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) dispatch(block);
    }

    buffer += decoder.decode();
    if (buffer.trim()) dispatch(buffer);
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 流已关闭 / 已取消，忽略
    }
  }

  return { terminal, frames };
}

// ── 展示组件 ───────────────────────────────────────────────

function StatusBadge({ status }: { status: UiStatus }) {
  return (
    <span className={`runs-status runs-status-${status}`}>
      <span className="runs-dot" />
      {STATUS_LABEL[status]}
    </span>
  );
}

function EventHead({
  type,
  tool,
  latencyMs,
  seq,
}: {
  type: string;
  tool?: string;
  latencyMs?: number;
  seq?: number;
}) {
  return (
    <div className="runs-ev-head">
      <span className="runs-ev-badge">{type}</span>
      {tool ? <code className="runs-tool">{tool}</code> : null}
      <span className="runs-ev-meta">
        {typeof latencyMs === "number" ? (
          <span className="runs-latency">{latencyMs}ms</span>
        ) : null}
        {typeof seq === "number" ? <span className="runs-seq">#{seq}</span> : null}
      </span>
    </div>
  );
}

function TraceEventItem({ event }: { event: TraceEvent }) {
  const seq = typeof event.seq === "number" ? event.seq : undefined;

  if (event.type === "plan") {
    return (
      <div className="runs-ev runs-ev-plan">
        <EventHead type="plan" seq={seq} />
        <pre className="runs-plan-text">{event.text ?? "（空计划）"}</pre>
      </div>
    );
  }

  if (event.type === "tool_call") {
    return (
      <details className="runs-ev runs-ev-call">
        <summary>
          <span className="runs-ev-badge">tool_call</span>
          <code className="runs-tool">{event.tool ?? "unknown"}</code>
          <span className="runs-ev-meta">
            {typeof seq === "number" ? <span className="runs-seq">#{seq}</span> : null}
          </span>
        </summary>
        <pre>{pretty(event.args)}</pre>
      </details>
    );
  }

  if (event.type === "tool_result") {
    return (
      <details className="runs-ev runs-ev-result">
        <summary>
          <span className="runs-ev-badge">tool_result</span>
          <code className="runs-tool">{event.tool ?? "unknown"}</code>
          <span className="runs-ev-meta">
            {typeof event.latencyMs === "number" ? (
              <span className="runs-latency">{event.latencyMs}ms</span>
            ) : null}
            {typeof seq === "number" ? <span className="runs-seq">#{seq}</span> : null}
          </span>
        </summary>
        <pre>{pretty(event.result)}</pre>
      </details>
    );
  }

  if (event.type === "error") {
    return (
      <div className="runs-ev runs-ev-error" role="alert">
        <EventHead
          type="error"
          tool={event.tool}
          latencyMs={event.latencyMs}
          seq={seq}
        />
        <pre>{event.error ?? event.text ?? pretty(event.result)}</pre>
      </div>
    );
  }

  if (event.type === "final") {
    return (
      <div className="runs-ev runs-ev-final">
        <EventHead type="final" seq={seq} />
        <div className="runs-final-text">
          {event.text ?? pretty(event.result, MAX_FINAL_CHARS)}
        </div>
      </div>
    );
  }

  // 未知事件类型：保留原始数据，便于排障，不崩溃。
  return (
    <div className="runs-ev">
      <EventHead type={event.type} seq={seq} />
      <pre>{pretty(event)}</pre>
    </div>
  );
}

// ── 页面 ───────────────────────────────────────────────────

export default function RunsPage() {
  const router = useRouter();
  const abortRef = useRef<AbortController | null>(null);

  // 输入
  const [task, setTask] = useState("");
  const [servers, setServers] = useState<Server[]>([]);
  const [serversError, setServersError] = useState("");
  const [selectedServers, setSelectedServers] = useState<string[]>(DEFAULT_SERVER_IDS);

  // 当前 run
  const [status, setStatus] = useState<UiStatus>("idle");
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [finalText, setFinalText] = useState("");
  const [error, setError] = useState("");
  const [tokens, setTokens] = useState<number | undefined>(undefined);
  const [runId, setRunId] = useState<string | undefined>(undefined);
  const [headTask, setHeadTask] = useState("");
  const [streaming, setStreaming] = useState(false);

  // 历史
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(true);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);

  const goLogin = useCallback(() => {
    router.replace(LOGIN_PATH);
  }, [router]);

  /**
   * 拉取历史列表。错误以字符串返回（调用方决定展示方式），
   * 内部不设置 loading，便于在 effect 中安全调用。
   */
  const loadHistory = useCallback(async (): Promise<string> => {
    try {
      const res = await fetch("/api/runs", { headers: { Accept: "application/json" } });

      if (res.status === 401) {
        goLogin();
        return "";
      }
      if (!res.ok) {
        return `无法加载历史记录：${await responseError(res)}`;
      }

      const data: unknown = await res.json();
      setHistory(extractRuns(data));
      return "";
    } catch (err) {
      return `无法加载历史记录：${errorText(err)}`;
    }
  }, [goLogin]);

  const refreshHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      setHistoryError(await loadHistory());
    } finally {
      setHistoryLoading(false);
    }
  }, [loadHistory]);

  // 首次进入：加载历史 + server 列表
  useEffect(() => {
    let cancelled = false;

    (async () => {
      const message = await loadHistory();
      if (cancelled) return;
      setHistoryError(message);
      setHistoryLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [loadHistory]);

  useEffect(() => {
    let cancelled = false;

    (async () => {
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
          setServersError(await responseError(res));
          return;
        }

        const data: unknown = await res.json();
        if (cancelled) return;

        const list = extractServers(data);
        setServers(list);
        setServersError("");

        const available = new Set(list.map((item) => item.id));
        setSelectedServers(DEFAULT_SERVER_IDS.filter((id) => available.has(id)));
      } catch (err) {
        if (!cancelled) setServersError(`无法获取 server 列表：${errorText(err)}`);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [goLogin]);

  // 卸载时中断进行中的流
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  function toggleServer(id: string) {
    setSelectedServers((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }

  async function runAgent() {
    const trimmed = task.trim();
    if (!trimmed || streaming || selectedServers.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;

    setStreaming(true);
    setStatus("running");
    setError("");
    setEvents([]);
    setFinalText("");
    setTokens(undefined);
    setRunId(undefined);
    setSelectedRunId(undefined);
    setHeadTask(trimmed);

    const handleFrame = (event: string, data: unknown) => {
      const record = isRecord(data) ? data : null;

      if (event === "run") {
        if (record) {
          if (typeof record.runId === "string") setRunId(record.runId);
          if (typeof record.task === "string") setHeadTask(record.task);
        }
        return;
      }

      if (event === "step") {
        const traceEvent = normalizeEvent(data);
        if (!traceEvent) return;
        setEvents((prev) => {
          if (traceEvent.id && prev.some((item) => item.id === traceEvent.id)) return prev;
          return [...prev, traceEvent];
        });
        return;
      }

      if (event === "done") {
        if (record) {
          if (typeof record.id === "string") setRunId(record.id);
          if (typeof record.final === "string") setFinalText(record.final);
          if (typeof record.tokens === "number") setTokens(record.tokens);
          if (Array.isArray(record.events)) {
            const fullEvents = toTraceEvents(record.events);
            if (fullEvents.length > 0) setEvents(fullEvents);
          }
          setStatus(isRunStatus(record.status) ? record.status : "done");
          if (record.status === "error") {
            setError(messageOf(record) || "运行失败");
          }
        } else {
          setStatus("done");
        }
        return;
      }

      if (event === "error") {
        setStatus("error");
        const message = record
          ? messageOf(record)
          : typeof data === "string"
            ? data
            : "";
        setError(message || "运行失败（后端返回 error 事件）");
      }
    };

    try {
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({ task: trimmed, serverIds: selectedServers }),
        signal: controller.signal,
      });

      if (res.status === 401) {
        goLogin();
        return;
      }

      if (!res.ok) {
        setStatus("error");
        setError(await responseError(res));
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";

      if (!contentType.includes("text/event-stream") || !res.body) {
        // 后端 / 代理返回了非 SSE（例如 200 + JSON），按错误处理并展示内容。
        const text = await res.text();
        let message = text.trim().slice(0, 500) || "响应为空";
        try {
          const parsed: unknown = JSON.parse(text);
          if (isRecord(parsed) && messageOf(parsed)) message = messageOf(parsed);
        } catch {
          // 保留原始文本
        }
        setStatus("error");
        setError(`响应不是 SSE（${contentType || "unknown"}）：${message}`);
        return;
      }

      const { terminal } = await consumeSse(res, handleFrame);

      if (!terminal && !controller.signal.aborted) {
        setStatus("error");
        setError("连接中断：未收到 done / error 事件，后端可能提前结束或出错。");
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus("error");
      setError(`运行失败：${errorText(err)}`);
    } finally {
      setStreaming(false);
      abortRef.current = null;
      if (!controller.signal.aborted) void refreshHistory();
    }
  }

  async function openRun(id: string) {
    if (streaming || detailLoadingId) return;

    setDetailLoadingId(id);
    setError("");

    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(id)}`, {
        headers: { Accept: "application/json" },
      });

      if (res.status === 401) {
        goLogin();
        return;
      }
      if (!res.ok) {
        setError(await responseError(res));
        return;
      }

      const data: unknown = await res.json();
      const run = normalizeRun(data);
      if (!run) {
        setError("run 数据格式不正确，无法回放。");
        return;
      }

      setSelectedRunId(run.id);
      setRunId(run.id);
      setHeadTask(run.task);
      setStatus(run.status);
      setEvents(run.events);
      setFinalText(run.final ?? "");
      setTokens(run.tokens);
    } catch (err) {
      setError(`无法加载 run ${id}：${errorText(err)}`);
    } finally {
      setDetailLoadingId(null);
    }
  }

  const canRun = !streaming && task.trim().length > 0 && selectedServers.length > 0;
  const orderedEvents = [...events].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const hasFinalEvent = events.some((event) => event.type === "final");
  const showFinalCard = finalText.trim().length > 0 && !hasFinalEvent;

  return (
    <main className="runs-page">
      <header className="runs-head">
        <div>
          <Link href="/" className="back">
            ← 返回首页
          </Link>
          <h1>Agent Runs</h1>
          <p className="sub">
            输入任务，Agent 自己选工具、执行、观察并留下可回放的 trace（M4）。
          </p>
        </div>
        <div className="runs-head-actions">
          <StatusBadge status={status} />
          <Link href="/studio" className="back">
            工具检查器 →
          </Link>
        </div>
      </header>

      <div className="runs">
        <aside className="panel runs-history">
          <div className="runs-panel-head">
            <h2>历史 Run</h2>
            <button
              type="button"
              className="runs-refresh"
              onClick={() => void refreshHistory()}
              disabled={historyLoading}
            >
              {historyLoading ? "加载中…" : "刷新"}
            </button>
          </div>

          {historyError ? <div className="error">{historyError}</div> : null}

          {!historyError && historyLoading && history.length === 0 ? (
            <div className="muted">加载中…</div>
          ) : null}

          {!historyError && !historyLoading && history.length === 0 ? (
            <div className="muted">暂无历史 run</div>
          ) : null}

          {history.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`runs-history-item ${selectedRunId === item.id ? "active" : ""}`}
              onClick={() => void openRun(item.id)}
              disabled={streaming || detailLoadingId === item.id}
              title={item.task || item.id}
            >
              <span className="runs-history-task">{item.task || "（无任务文本）"}</span>
              <span className="runs-history-meta">
                <span className={`runs-dot runs-dot-${item.status ?? "idle"}`} />
                {item.status ?? "unknown"}
                {typeof item.eventCount === "number" ? ` · ${item.eventCount} 事件` : ""}
                {item.createdAt ? ` · ${formatTime(item.createdAt)}` : ""}
              </span>
            </button>
          ))}
        </aside>

        <section className="runs-main">
          {error ? (
            <div className="error runs-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="panel runs-compose">
            <h2>任务</h2>

            <label className="field">
              <span>让 Agent 做什么？</span>
              <textarea
                rows={3}
                value={task}
                onChange={(event) => setTask(event.target.value)}
                placeholder="例如：用 search_code 找 readFileTool 在哪定义，并读 lib/tools.ts"
              />
            </label>

            <div className="runs-servers">
              <span className="runs-label">MCP servers</span>
              <div className="runs-server-list">
                {servers.length === 0 && !serversError ? (
                  <span className="muted">加载中…</span>
                ) : null}

                {servers.map((server) => {
                  const checked = selectedServers.includes(server.id);
                  return (
                    <label
                      key={server.id}
                      className={`runs-server ${checked ? "on" : ""}`}
                      title={server.transport}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={streaming}
                        onChange={() => toggleServer(server.id)}
                      />
                      <span>{server.name}</span>
                      {server.name !== server.id ? <small>{server.id}</small> : null}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="runs-actions">
              <button type="button" className="call" onClick={() => void runAgent()} disabled={!canRun}>
                {streaming ? "运行中…" : "运行 Agent"}
              </button>
              <span className="muted">最多 6 步 · 默认 codepilot + demo</span>
            </div>

            {serversError ? (
              <div className="error">server 列表加载失败：{serversError}</div>
            ) : null}
          </div>

          <div className="panel runs-timeline">
            <div className="runs-panel-head">
              <h2>Trace 时间线</h2>
              <span className="muted runs-meta">
                {runId ? (
                  <code>{runId}</code>
                ) : status === "running" ? (
                  "连接中…"
                ) : status === "error" ? (
                  "运行失败"
                ) : status === "done" ? (
                  "已完成"
                ) : (
                  "未运行"
                )}
                {typeof tokens === "number" ? ` · ${tokens} tokens` : ""}
              </span>
            </div>

            {headTask ? <p className="runs-task">{headTask}</p> : null}
            {detailLoadingId ? <div className="muted">正在加载历史 trace…</div> : null}

            {events.length === 0 && status === "idle" ? (
              <div className="muted">
                运行后这里会按 plan → tool_call → tool_result → final 显示 trace。
              </div>
            ) : null}

            {events.length === 0 && status !== "idle" && !streaming && !detailLoadingId ? (
              <div className="muted">
                {status === "error"
                  ? "运行失败，未产生 trace 事件。"
                  : "该 run 暂无可展示的事件。"}
              </div>
            ) : null}

            {streaming && events.length === 0 ? (
              <div className="runs-pending">正在等待模型响应…</div>
            ) : null}

            <div className="runs-timeline-list">
              {orderedEvents.map((event, index) => (
                <TraceEventItem
                  key={event.id ?? `${event.seq ?? "evt"}-${index}`}
                  event={event}
                />
              ))}
            </div>

            {streaming && events.length > 0 ? (
              <div className="runs-pending">继续执行中…</div>
            ) : null}

            {showFinalCard ? (
              <div className="runs-ev runs-ev-final runs-final-card">
                <EventHead type="final" />
                <div className="runs-final-text">{pretty(finalText, MAX_FINAL_CHARS)}</div>
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </main>
  );
}
