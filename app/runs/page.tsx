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

type ApprovalDecision = "approve" | "deny";
type RiskLevel = "low" | "medium" | "high";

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
  /** M5 审批事件字段（后端可能放在事件顶层，也可能放在 result 里，解析时都兼容）。 */
  approvalId?: string;
  risk?: string;
  reason?: string;
  decision?: ApprovalDecision;
};

/** `approval_required` SSE 事件解析后的待审批项。 */
type PendingApproval = {
  approvalId: string;
  runId?: string;
  tool: string;
  args: unknown;
  risk: string;
  reason: string;
};

/** 审批弹窗状态：提交中 / 行内错误 / 已失效（404/409 后只读，只能关闭）。 */
type ApprovalModalState = {
  approval: PendingApproval;
  posting: ApprovalDecision | null;
  error: string;
  invalid: string;
};

type ApprovalNotice = {
  tone: "ok" | "warn" | "error";
  text: string;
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

/** M6：`?skillId=` 指向的 Skill（名称 + 工具所在 server，用于自动勾选 server）。 */
type SkillInfo = { id: string; name: string; serverIds: string[] };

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

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** 后端决策字段可能是 approve/deny，也可能写成 approved/denied，做兼容。 */
function normalizeDecision(value: unknown): ApprovalDecision | undefined {
  if (value === "approve" || value === "approved") return "approve";
  if (value === "deny" || value === "denied") return "deny";
  return undefined;
}

function normRisk(value: unknown): RiskLevel | "unknown" {
  return value === "low" || value === "medium" || value === "high" ? value : "unknown";
}

const RISK_LABEL: Record<RiskLevel, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
};

function riskLabel(risk: unknown): string {
  const level = normRisk(risk);
  return level === "unknown" ? `风险未知${typeof risk === "string" ? `（${risk}）` : ""}` : RISK_LABEL[level];
}

/**
 * 解析 `approval_required` 事件。
 * 契约为扁平结构 `{approvalId,runId,tool,args,risk,reason}`；兼容包一层 approval 的写法，
 * 缺 approvalId 时返回 null（无法提交审批，只能等后续事件）。
 */
function normalizeApprovalRequired(
  data: unknown,
  fallbackRunId?: string,
): PendingApproval | null {
  if (!isRecord(data)) return null;
  const source = isRecord(data.approval) ? data.approval : data;
  const approvalId = asString(source.approvalId)?.trim();
  if (!approvalId) return null;

  return {
    approvalId,
    runId: asString(source.runId) ?? fallbackRunId,
    tool: asString(source.tool) ?? "unknown",
    args: source.args,
    risk: asString(source.risk) ?? "unknown",
    reason: asString(source.reason) ?? "",
  };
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

/**
 * 解析 GET /api/skills/[id]：兼容 `{skill: {...}}` 与直接返回 skill 对象。
 * tools 只取 server，用于把 /runs 的 server 勾选同步成 Skill 声明的工具所在 server。
 */
function extractSkill(data: unknown): SkillInfo | null {
  if (!isRecord(data)) return null;

  const source = isRecord(data.skill) ? data.skill : data;
  if (typeof source.id !== "string" || !source.id.trim()) return null;

  const serverIds: string[] = [];
  if (Array.isArray(source.tools)) {
    for (const item of source.tools) {
      if (!isRecord(item) || typeof item.server !== "string") continue;
      const server = item.server.trim();
      if (server && !serverIds.includes(server)) serverIds.push(server);
    }
  }

  return {
    id: source.id,
    name: asString(source.name) ?? source.id,
    serverIds,
  };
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
  // M5 审批字段可能直接挂在事件上，也可能被包在 result 里（历史回放两种都要能渲染）。
  const details = isRecord(item.result) ? item.result : null;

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
    approvalId: asString(item.approvalId) ?? asString(details?.approvalId),
    risk: asString(item.risk) ?? asString(details?.risk),
    reason: asString(item.reason) ?? asString(details?.reason),
    decision: normalizeDecision(item.decision) ?? normalizeDecision(details?.decision),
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

function RiskBadge({ risk }: { risk?: string }) {
  return (
    <span className={`runs-risk runs-risk-${normRisk(risk)}`}>{riskLabel(risk)}</span>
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

  if (event.type === "approval_request") {
    const reason = event.reason ?? event.text ?? "";
    return (
      <div className="runs-ev runs-ev-approval">
        <EventHead type="approval_request" tool={event.tool} seq={seq} />
        <div className="runs-approval-row">
          <RiskBadge risk={event.risk} />
          {event.approvalId ? (
            <span className="runs-approval-id">
              approvalId <code>{event.approvalId}</code>
            </span>
          ) : null}
          <span className="runs-readonly">只读回放</span>
        </div>
        {reason ? <p className="runs-approval-reason">{reason}</p> : null}
        <pre>{pretty(event.args)}</pre>
      </div>
    );
  }

  if (event.type === "approval_decision") {
    const approved = event.decision === "approve";
    const denied = event.decision === "deny";
    return (
      <div
        className={`runs-ev runs-ev-decision ${
          approved ? "runs-ev-decision-ok" : denied ? "runs-ev-decision-deny" : ""
        }`}
      >
        <EventHead type="approval_decision" tool={event.tool} seq={seq} />
        <div className="runs-approval-row">
          <span
            className={`runs-decision-badge ${
              approved ? "ok" : denied ? "deny" : "unknown"
            }`}
          >
            {approved ? "已批准" : denied ? "已拒绝" : "审批已处理"}
          </span>
          {event.approvalId ? (
            <span className="runs-approval-id">
              approvalId <code>{event.approvalId}</code>
            </span>
          ) : null}
          <span className="runs-readonly">只读回放</span>
        </div>
        {event.reason ? <p className="runs-approval-reason">{event.reason}</p> : null}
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

// ── M5 审批弹窗 ────────────────────────────────────────────

function ApprovalModal({
  state,
  onDecide,
  onClose,
}: {
  state: ApprovalModalState;
  onDecide: (decision: ApprovalDecision) => void;
  onClose: () => void;
}) {
  const approveRef = useRef<HTMLButtonElement | null>(null);
  const { approval, posting, error, invalid } = state;

  // 打开时聚焦「批准」，键盘可直接确认；危险动作仍需用户主动点击。
  useEffect(() => {
    approveRef.current?.focus();
  }, [approval.approvalId]);

  // 只有审批已失效（404/409）后才允许 Esc 关闭；等待决定时不允许直接关掉。
  useEffect(() => {
    if (!invalid) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [invalid, onClose]);

  // 弹窗打开时锁住背景滚动，移动端不会跟着滚。
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const busy = posting !== null;
  const disabled = busy || Boolean(invalid);

  return (
    <div className="runs-modal-backdrop">
      <div
        className="runs-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="runs-approval-title"
        aria-describedby="runs-approval-desc"
      >
        <div className="runs-modal-head">
          <div>
            <h2 id="runs-approval-title" className="runs-modal-title">
              需要人工审批
            </h2>
            <p id="runs-approval-desc" className="runs-modal-sub">
              Agent 要执行危险工具，批准后才会继续执行并写入 trace。
            </p>
          </div>
          <RiskBadge risk={approval.risk} />
        </div>

        <div className="runs-approval-row runs-approval-tool">
          <code className="runs-tool">{approval.tool}</code>
          {approval.runId ? (
            <span className="muted">
              run <code>{approval.runId}</code>
            </span>
          ) : null}
        </div>

        {approval.reason ? (
          <p className="runs-approval-reason">{approval.reason}</p>
        ) : null}

        <div className="runs-approval-section">
          <span className="runs-approval-label">参数（args）</span>
          <pre className="runs-approval-args">{pretty(approval.args, 2000)}</pre>
        </div>

        <div className="runs-approval-row runs-approval-foot">
          <span className="muted">
            approvalId <code>{approval.approvalId}</code>
          </span>
          <span className="muted">5 分钟未决定会自动拒绝</span>
        </div>

        {invalid ? (
          <div className="runs-approval-invalid" role="alert">
            {invalid}
          </div>
        ) : error ? (
          <div className="error runs-approval-invalid" role="alert">
            {error}
          </div>
        ) : null}

        {invalid ? (
          <div className="runs-modal-actions">
            <button type="button" className="runs-btn runs-btn-ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        ) : (
          <div className="runs-modal-actions">
            <button
              ref={approveRef}
              type="button"
              className="runs-btn runs-btn-approve"
              onClick={() => onDecide("approve")}
              disabled={disabled}
            >
              {posting === "approve" ? "提交中…" : "批准执行"}
            </button>
            <button
              type="button"
              className="runs-btn runs-btn-deny"
              onClick={() => onDecide("deny")}
              disabled={disabled}
            >
              {posting === "deny" ? "提交中…" : "拒绝"}
            </button>
          </div>
        )}
      </div>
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

  // M5 审批
  const [approvalModal, setApprovalModal] = useState<ApprovalModalState | null>(null);
  const [approvalNotice, setApprovalNotice] = useState<ApprovalNotice | null>(null);
  /** 待审批项：供 SSE 回调 / 流结束时判断（state 在闭包里可能过期）。 */
  const pendingApprovalRef = useRef<PendingApproval | null>(null);
  /** 正在提交的决定；提交中遇到流结束不抢着关弹窗。 */
  const postingRef = useRef<ApprovalDecision | null>(null);

  // 历史
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(true);
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);

  // M6：`?skillId=` 指定的 Skill（名称 badge / POST body / 自动勾选 server）
  const [skillId, setSkillId] = useState("");
  const [skillName, setSkillName] = useState("");
  const [skillError, setSkillError] = useState("");
  /** Skill 声明工具所在的 server：server 列表异步加载完成后优先用它覆盖默认 serverIds。 */
  const skillServersRef = useRef<string[] | null>(null);

  const goLogin = useCallback(() => {
    // 保留当前路径 + query，登录后回到同一个 /runs?skillId=...
    if (typeof window === "undefined") {
      router.replace(LOGIN_PATH);
      return;
    }
    const next = `${window.location.pathname}${window.location.search}`;
    router.replace(`/login?next=${encodeURIComponent(next)}`);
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
        setSelectedServers(
          skillServersRef.current ??
            DEFAULT_SERVER_IDS.filter((id) => available.has(id)),
        );
      } catch (err) {
        if (!cancelled) setServersError(`无法获取 server 列表：${errorText(err)}`);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [goLogin]);

  // M6：读取 `?skillId=`，加载 Skill 名称（badge）并自动勾选其工具所在 server。
  // 用 window.location 而不是 useSearchParams：页面无需 Suspense 包裹，静态预渲染也不受影响。
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("skillId")?.trim();
    if (!id) return;

    setSkillId(id);
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(`/api/skills/${encodeURIComponent(id)}`, {
          headers: { Accept: "application/json" },
        });

        if (cancelled) return;
        if (res.status === 401) {
          goLogin();
          return;
        }
        if (!res.ok) {
          setSkillError(`无法加载 Skill 信息：${await responseError(res)}`);
          return;
        }

        const skill = extractSkill(await res.json());
        if (cancelled) return;

        if (!skill) {
          setSkillError("Skill 数据格式不正确，将以 skillId 运行。");
          return;
        }

        setSkillId(skill.id);
        setSkillName(skill.name);

        if (skill.serverIds.length > 0) {
          skillServersRef.current = skill.serverIds;
          setSelectedServers(skill.serverIds);
        }
      } catch (err) {
        if (!cancelled) setSkillError(`无法加载 Skill 信息：${errorText(err)}`);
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

  // ── M5 审批 ─────────────────────────────────────────────

  function openApproval(next: PendingApproval) {
    pendingApprovalRef.current = next;
    postingRef.current = null;
    setApprovalNotice(null);
    setApprovalModal({ approval: next, posting: null, error: "", invalid: "" });
  }

  function closeApproval(notice?: ApprovalNotice) {
    pendingApprovalRef.current = null;
    postingRef.current = null;
    setApprovalModal(null);
    if (notice) setApprovalNotice(notice);
  }

  /** 流结束 / 连接中断而审批还没提交时：弹窗关掉，提示审批已失效。 */
  function expireApproval(text: string) {
    if (!pendingApprovalRef.current) return;
    pendingApprovalRef.current = null;
    postingRef.current = null;
    setApprovalModal(null);
    setApprovalNotice({ tone: "error", text });
  }

  /**
   * 提交审批决定：POST /api/approvals/[id]。
   * 不 abort 正在读的 SSE 流 —— 流继续渲染后续 step / done。
   */
  async function submitApproval(decision: ApprovalDecision) {
    const target = pendingApprovalRef.current;
    if (!target || postingRef.current) return;

    postingRef.current = decision;
    setApprovalModal((prev) =>
      prev ? { ...prev, posting: decision, error: "" } : prev,
    );

    try {
      const res = await fetch(
        `/api/approvals/${encodeURIComponent(target.approvalId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ decision }),
        },
      );

      if (res.status === 401) {
        closeApproval();
        goLogin();
        return;
      }

      if (res.ok) {
        // 审批成功：关弹窗，SSE 流保持打开，后续 step / done 照常渲染。
        if (pendingApprovalRef.current?.approvalId === target.approvalId) {
          closeApproval({
            tone: "ok",
            text:
              decision === "approve"
                ? `已批准 ${target.tool}，Agent 继续执行…`
                : `已拒绝 ${target.tool}，拒绝原因会写回 Agent 并留在 trace。`,
          });
        }
        return;
      }

      const message = await responseError(res);

      if (res.status === 404 || res.status === 409) {
        // 审批不存在 / 已被处理：不能重试，弹窗转为只读失效态并说明原因。
        if (pendingApprovalRef.current?.approvalId === target.approvalId) {
          pendingApprovalRef.current = null;
          setApprovalModal((prev) =>
            prev
              ? {
                  ...prev,
                  posting: null,
                  error: "",
                  invalid: `审批已失效（HTTP ${res.status}）：${message}`,
                }
              : prev,
          );
        }
        return;
      }

      setApprovalModal((prev) =>
        prev ? { ...prev, posting: null, error: message || "提交审批失败" } : prev,
      );
    } catch (err) {
      setApprovalModal((prev) =>
        prev
          ? { ...prev, posting: null, error: `提交审批失败：${errorText(err)}` }
          : prev,
      );
    } finally {
      postingRef.current = null;
      setApprovalModal((prev) =>
        prev && prev.posting ? { ...prev, posting: null } : prev,
      );
    }
  }

  async function runAgent() {
    const trimmed = task.trim();
    if (!trimmed || streaming || selectedServers.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;

    setStreaming(true);
    setStatus("running");
    setError("");
    setApprovalNotice(null);
    setEvents([]);
    setFinalText("");
    setTokens(undefined);
    setRunId(undefined);
    setSelectedRunId(undefined);
    setHeadTask(trimmed);

    // 当前流的 runId：approval_required 没带 runId 时兜底显示。
    let liveRunId: string | undefined;

    const handleFrame = (event: string, data: unknown) => {
      const record = isRecord(data) ? data : null;

      if (event === "run") {
        if (record) {
          if (typeof record.runId === "string") {
            liveRunId = record.runId;
            setRunId(record.runId);
          }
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

      if (event === "approval_required") {
        // M5：危险工具挂起等人工审批。弹窗打开期间 SSE 流继续读取，绝不 abort。
        const pending = normalizeApprovalRequired(data, liveRunId);
        if (pending) openApproval(pending);
        return;
      }

      if (event === "done") {
        if (record) {
          if (typeof record.id === "string") {
            liveRunId = record.id;
            setRunId(record.id);
          }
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
        // M6：带 Skill 运行时带上 skillId（后端限定工具 + 合并策略）；普通运行不变。
        body: JSON.stringify({
          task: trimmed,
          serverIds: selectedServers,
          ...(skillId ? { skillId } : {}),
        }),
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

      // 审批还没提交、流却结束了：审批已失效，关弹窗并说明（提交中的请求不抢）。
      if (pendingApprovalRef.current && !postingRef.current) {
        expireApproval(
          terminal
            ? "审批已失效：运行已结束，未等到审批决定（可能已超时自动拒绝）。"
            : "审批已失效/连接中断：未等到审批决定，SSE 流已关闭，请重新运行。",
        );
      }

      if (!terminal && !controller.signal.aborted) {
        setStatus("error");
        setError("连接中断：未收到 done / error 事件，后端可能提前结束或出错。");
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (pendingApprovalRef.current && !postingRef.current) {
        expireApproval("审批已失效/连接中断：请求失败，未等到审批决定，请重新运行。");
      }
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
            输入任务，Agent 自己选工具、执行、观察并留下可回放的 trace；危险工具会先弹窗等待人工审批（M5）。
          </p>
        </div>
        <div className="runs-head-actions">
          {skillId ? (
            <span
              className="runs-status"
              title={skillError ? `skillId: ${skillId}（${skillError}）` : `skillId: ${skillId}`}
            >
              <span className="runs-dot" />
              Skill · {skillName || (skillError ? skillId : "加载中…")}
            </span>
          ) : null}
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

          {approvalNotice ? (
            <div
              className={`runs-notice runs-notice-${approvalNotice.tone}`}
              role="status"
            >
              {approvalNotice.text}
            </div>
          ) : null}

          <div className="panel runs-compose">
            <h2>任务</h2>

            {skillId ? (
              <div className="runs-servers">
                <span className="runs-label">Skill</span>
                <div className="runs-server-list">
                  <span className="runs-server on" title={`skillId: ${skillId}`}>
                    <span>{skillName || skillId}</span>
                    {skillName ? <small>{skillId}</small> : null}
                  </span>
                  <Link href="/skills" className="back">
                    管理 Skill →
                  </Link>
                </div>
                {skillError ? <div className="error">{skillError}</div> : null}
                <small className="muted">
                  运行时会限定为该 Skill 的工具，并合并其 deny / requireApproval 策略。
                </small>
              </div>
            ) : null}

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

      {approvalModal ? (
        <ApprovalModal
          state={approvalModal}
          onDecide={(decision) => void submitApproval(decision)}
          onClose={() => closeApproval()}
        />
      ) : null}
    </main>
  );
}
