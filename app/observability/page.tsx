"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import "./observability.css";

/**
 * M7 `/observability`：把 run / token / latency / 工具 / 审批聚合成一块面板。
 *
 * 契约见 09-项目二-MCP-Studio/15-M7-设计.md：
 * - GET /api/observability
 *   → {
 *       runs: { total, done, error, running },
 *       tokens: { total, avg },
 *       latency: { avgMs, p95Ms },
 *       tools: [{ tool, count }],
 *       approvals: [{ status, count }]
 *     }
 * - 后端（T23）与前端并行开发：所有响应都做防御性解析，字段缺失 / 类型不对按 0 处理；
 *   接口未就绪（404）、数据库未配置（503）、未登录（401）都给出明确提示，不白屏。
 * - 最近 run 列表不在契约里；若后端以后返回（recentRuns / recent / runs.recent）才渲染，
 *   没有时显示一句说明，而不是留一块空白。
 */

const LOGIN_PATH = "/login?next=/observability";
const MAX_TOOLS = 10;
const MAX_RECENT_RUNS = 10;

const NUMBER_FORMAT = new Intl.NumberFormat("zh-CN");

type RunStats = {
  total: number;
  done: number;
  error: number;
  running: number;
};

type TokenStats = { total: number; avg: number };

type LatencyStats = { avgMs: number; p95Ms: number };

type ToolCount = { tool: string; count: number };

type ApprovalCount = { status: string; count: number };

type RecentRun = {
  id: string;
  status: string;
  tokens?: number;
  latencyMs?: number;
  createdAt?: string;
  task?: string;
};

type Observability = {
  runs: RunStats;
  tokens: TokenStats;
  latency: LatencyStats;
  tools: ToolCount[];
  approvals: ApprovalCount[];
  /** `null` = 接口未返回最近 run 列表；`[]` = 返回了但为空。 */
  recent: RecentRun[] | null;
};

type Notice = { tone: "info" | "warn"; text: string };

const RUN_STATUS_LABEL: Record<string, string> = {
  running: "running",
  done: "done",
  error: "error",
  unknown: "unknown",
};

const APPROVAL_LABEL: Record<string, string> = {
  pending: "待审批",
  approved: "已批准",
  denied: "已拒绝",
  expired: "已过期",
  unknown: "未知",
};

// ── 通用工具（与 /runs、/skills 页面同风格的防御性解析）────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** 非负数；兼容后端把计数写成数字字符串的情况。 */
function numberFrom(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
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

function formatNumber(value: number): string {
  return NUMBER_FORMAT.format(value);
}

/** 成功率 / 占比：整数不带小数点，其余保留一位（例如 66.7%）。 */
function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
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

function parseTools(value: unknown): ToolCount[] {
  if (!Array.isArray(value)) return [];

  const rows: ToolCount[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const tool = asString(item.tool) ?? asString(item.name);
    const count = numberFrom(item.count);
    if (!tool || count === undefined) continue;
    rows.push({ tool, count });
  }

  return rows.sort((a, b) => b.count - a.count).slice(0, MAX_TOOLS);
}

function parseApprovals(value: unknown): ApprovalCount[] {
  if (!Array.isArray(value)) return [];

  const rows: ApprovalCount[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const status = asString(item.status) ?? "unknown";
    const count = numberFrom(item.count);
    if (count === undefined) continue;
    rows.push({ status, count });
  }

  return rows;
}

function parseRecentRun(item: unknown): RecentRun | null {
  if (!isRecord(item)) return null;

  const id = asString(item.id) ?? asString(item.runId);
  if (!id) return null;

  const run: RecentRun = { id, status: asString(item.status) ?? "unknown" };
  const tokens = numberFrom(item.tokens);
  const latencyMs = numberFrom(item.latencyMs);
  const createdAt =
    asString(item.createdAt) ?? asString(item.finishedAt) ?? asString(item.updatedAt);
  const task = asString(item.task);

  if (tokens !== undefined) run.tokens = tokens;
  if (latencyMs !== undefined) run.latencyMs = latencyMs;
  if (createdAt) run.createdAt = createdAt;
  if (task) run.task = task;

  return run;
}

/**
 * 最近 run 是可选字段：接受顶层 `recentRuns` / `recent` / `latestRuns`，
 * 也兼容被塞进 `runs` 对象里的写法。第一个数组生效。
 */
function parseRecent(data: Record<string, unknown>): RecentRun[] | null {
  const candidates: unknown[] = [data.recentRuns, data.recent, data.latestRuns];
  if (isRecord(data.runs)) {
    candidates.push(data.runs.recentRuns, data.runs.recent, data.runs.latestRuns);
  }

  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    return candidate
      .map(parseRecentRun)
      .filter((item): item is RecentRun => item !== null)
      .slice(0, MAX_RECENT_RUNS);
  }

  return null;
}

function parseObservability(value: unknown): Observability | null {
  if (!isRecord(value)) return null;

  const runsSource = isRecord(value.runs) ? value.runs : {};
  const tokensSource = isRecord(value.tokens) ? value.tokens : {};
  const latencySource = isRecord(value.latency) ? value.latency : {};

  return {
    runs: {
      total: numberFrom(runsSource.total) ?? 0,
      done: numberFrom(runsSource.done) ?? 0,
      error: numberFrom(runsSource.error) ?? 0,
      running: numberFrom(runsSource.running) ?? 0,
    },
    tokens: {
      total: numberFrom(tokensSource.total) ?? 0,
      avg: numberFrom(tokensSource.avg) ?? 0,
    },
    latency: {
      avgMs: numberFrom(latencySource.avgMs) ?? 0,
      p95Ms: numberFrom(latencySource.p95Ms) ?? 0,
    },
    tools: parseTools(value.tools),
    approvals: parseApprovals(value.approvals),
    recent: parseRecent(value),
  };
}

function hasAnyData(data: Observability): boolean {
  return (
    data.runs.total > 0 ||
    data.tools.length > 0 ||
    data.approvals.length > 0 ||
    (data.recent?.length ?? 0) > 0
  );
}

/** 读取响应体；非 JSON（HTML 登录页 / 代理错误页）返回 undefined。 */
async function readBody(res: Response): Promise<unknown | undefined> {
  try {
    const text = await res.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
}

// ── 展示组件 ───────────────────────────────────────────────

function StatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="obs-card">
      <span className="obs-card-label">{label}</span>
      <span className="obs-card-value">{value}</span>
      <span className="obs-card-sub">{sub}</span>
    </div>
  );
}

function RunStatusBadge({ status }: { status: string }) {
  const tone =
    status === "running" || status === "done" || status === "error"
      ? status
      : "unknown";
  return (
    <span className={`obs-badge obs-badge-${tone}`}>
      <span className="obs-badge-dot" aria-hidden="true" />
      {RUN_STATUS_LABEL[tone]}
    </span>
  );
}

function approvalTone(status: string): string {
  return status === "pending" ||
    status === "approved" ||
    status === "denied" ||
    status === "expired"
    ? status
    : "unknown";
}

function ApprovalBadge({ status }: { status: string }) {
  return (
    <span className={`obs-badge obs-badge-${approvalTone(status)}`}>
      {APPROVAL_LABEL[status] ?? status}
    </span>
  );
}

// ── 页面 ───────────────────────────────────────────────────

export default function ObservabilityPage() {
  const router = useRouter();

  const [data, setData] = useState<Observability | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [lastUpdated, setLastUpdated] = useState("");

  /** 只认最后一个请求：刷新 / StrictMode 双调用时丢弃旧响应。 */
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/observability", {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (res.status === 401) {
        router.replace(LOGIN_PATH);
        return;
      }

      if (res.status === 503) {
        const body = await readBody(res);
        const detail = isRecord(body) ? messageOf(body) : "";
        setNotice({
          tone: "warn",
          text: `观测服务暂不可用（HTTP 503）：${
            detail || "数据库未配置或后端尚未就绪"
          }。页面其余部分照常展示，可稍后刷新重试。`,
        });
        return;
      }

      if (res.status === 404) {
        setError("接口未就绪（HTTP 404）：观测 API 尚未实现或未部署，请稍后刷新。");
        return;
      }

      if (res.status === 429) {
        setError("请求过于频繁，请稍后再试。");
        return;
      }

      if (!res.ok) {
        const body = await readBody(res);
        const detail = isRecord(body) ? messageOf(body) : "";
        setError(
          `观测接口请求失败（HTTP ${res.status}）${detail ? `：${detail}` : ""}`,
        );
        return;
      }

      const body = await readBody(res);
      if (controller.signal.aborted) return;

      if (body === undefined) {
        setError(
          "观测接口返回的不是 JSON（可能被代理 / 登录页接管），请确认已登录且接口可用。",
        );
        return;
      }

      if (isRecord(body) && typeof body.error === "string" && body.error.trim()) {
        setError(`观测接口返回错误：${body.error}`);
        return;
      }

      const parsed = parseObservability(body);
      if (!parsed) {
        setError("观测接口返回的数据格式不正确，无法渲染面板。");
        return;
      }

      setData(parsed);
      setLastUpdated(new Date().toISOString());

      if (!hasAnyData(parsed)) {
        setNotice({
          tone: "info",
          text: "暂无观测数据：先运行一次 Agent（/runs）或执行 M7 评测，再回来刷新。",
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(`无法加载观测数据：${errorText(err)}`);
    } finally {
      // 只有仍是当前请求时才结束 loading（被新请求替换的旧请求直接忽略）。
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [router]);

  useEffect(() => {
    // 放进 async IIFE（与 /runs 同写法）：effect 体内不同步 setState。
    void (async () => {
      await load();
    })();
  }, [load]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  /** 手动刷新：先进入 loading，再发请求（避免在 effect 里同步 setState）。 */
  function refresh() {
    if (loading) return;
    setLoading(true);
    setError("");
    setNotice(null);
    void load();
  }

  const runs = data?.runs;
  const tokens = data?.tokens;
  const latency = data?.latency;
  const tools = data?.tools ?? [];
  const approvals = data?.approvals ?? [];
  const recent = data?.recent ?? null;

  const successRate =
    runs && runs.total > 0 ? (runs.done / runs.total) * 100 : null;

  const toolTotal = tools.reduce((sum, item) => sum + item.count, 0);

  const loadingSub = loading ? "加载中…" : "暂无数据";

  return (
    <main className="observability-page">
      <header className="obs-head">
        <div>
          <Link href="/" className="back">
            ← 返回首页
          </Link>
          <h1>观测面板</h1>
          <p className="sub">
            聚合最近 200 条 Agent run：run 状态、token、延迟、工具调用与审批分布。
          </p>
        </div>

        <div className="obs-head-actions">
          {lastUpdated ? (
            <span className="muted">更新于 {formatTime(lastUpdated)}</span>
          ) : null}
          <button
            type="button"
            className="obs-refresh"
            onClick={refresh}
            disabled={loading}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
          <Link href="/runs" className="back">
            Agent Runs →
          </Link>
          <Link href="/studio" className="back">
            工具检查器 →
          </Link>
        </div>
      </header>

      {error ? (
        <div className="error obs-error" role="alert">
          {error}
        </div>
      ) : null}

      {notice ? (
        <div className={`obs-banner obs-banner-${notice.tone}`} role="status">
          {notice.text}
        </div>
      ) : null}

      {loading && !data && !error && !notice ? (
        <div className="obs-banner obs-banner-info" role="status">
          正在加载观测数据…
        </div>
      ) : null}

      <section className="obs-cards" aria-label="关键指标">
        <StatCard
          label="总 run"
          value={runs ? formatNumber(runs.total) : "—"}
          sub={
            runs
              ? `完成 ${formatNumber(runs.done)} · 失败 ${formatNumber(
                  runs.error,
                )} · 进行中 ${formatNumber(runs.running)}`
              : loadingSub
          }
        />
        <StatCard
          label="成功率"
          value={successRate === null ? "—" : `${formatPercent(successRate)}%`}
          sub={
            runs && runs.total > 0
              ? `完成 ${formatNumber(runs.done)} / 总共 ${formatNumber(
                  runs.total,
                )}`
              : loadingSub
          }
        />
        <StatCard
          label="平均 tokens"
          value={tokens ? formatNumber(tokens.avg) : "—"}
          sub={
            tokens
              ? `累计 ${formatNumber(tokens.total)} tokens`
              : loadingSub
          }
        />
        <StatCard
          label="P95 延迟"
          value={latency ? formatDuration(latency.p95Ms) : "—"}
          sub={
            latency
              ? `平均 ${formatDuration(latency.avgMs)}`
              : loadingSub
          }
        />
      </section>

      <div className="obs-grid">
        <section className="panel obs-panel" aria-labelledby="obs-tools-title">
          <div className="obs-panel-head">
            <h2 id="obs-tools-title">工具调用次数</h2>
            <span className="muted">Top {MAX_TOOLS}</span>
          </div>

          {tools.length === 0 ? (
            <p className="muted obs-empty">暂无工具调用记录。</p>
          ) : (
            <div className="obs-table-wrap">
              <table className="obs-table">
                <thead>
                  <tr>
                    <th scope="col">工具</th>
                    <th scope="col" className="obs-num">
                      次数
                    </th>
                    <th scope="col">占比</th>
                  </tr>
                </thead>
                <tbody>
                  {tools.map((item) => {
                    const share =
                      toolTotal > 0 ? (item.count / toolTotal) * 100 : 0;
                    return (
                      <tr key={item.tool}>
                        <td>
                          <code className="obs-tool">{item.tool}</code>
                        </td>
                        <td className="obs-num">{formatNumber(item.count)}</td>
                        <td className="obs-share">
                          <span className="obs-bar" aria-hidden="true">
                            <span
                              className="obs-bar-fill"
                              style={{ width: `${share}%` }}
                            />
                          </span>
                          <span className="obs-share-label">
                            {formatPercent(share)}%
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section
          className="panel obs-panel"
          aria-labelledby="obs-approvals-title"
        >
          <div className="obs-panel-head">
            <h2 id="obs-approvals-title">审批状态</h2>
            <span className="muted">
              {approvals.length > 0
                ? `共 ${formatNumber(
                    approvals.reduce((sum, item) => sum + item.count, 0),
                  )} 条`
                : "无记录"}
            </span>
          </div>

          {approvals.length === 0 ? (
            <p className="muted obs-empty">暂无审批记录。</p>
          ) : (
            <div className="obs-table-wrap">
              <table className="obs-table">
                <thead>
                  <tr>
                    <th scope="col">状态</th>
                    <th scope="col" className="obs-num">
                      数量
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {approvals.map((item, index) => (
                    <tr key={`${item.status}-${index}`}>
                      <td>
                        <ApprovalBadge status={item.status} />
                      </td>
                      <td className="obs-num">{formatNumber(item.count)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section
        className="panel obs-panel obs-recent"
        aria-labelledby="obs-recent-title"
      >
        <div className="obs-panel-head">
          <h2 id="obs-recent-title">最近 run</h2>
          <span className="muted">
            {recent === null
              ? "接口未返回"
              : recent.length > 0
                ? `最近 ${recent.length} 条`
                : "无记录"}
          </span>
        </div>

        {recent === null ? (
          <p className="muted obs-empty">
            当前观测 API 未返回最近 run 列表（可选字段）；如有需要可在后端补充。
          </p>
        ) : recent.length === 0 ? (
          <p className="muted obs-empty">暂无最近 run。</p>
        ) : (
          <div className="obs-table-wrap">
            <table className="obs-table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">状态</th>
                  <th scope="col" className="obs-num">
                    tokens
                  </th>
                  <th scope="col" className="obs-num">
                    延迟
                  </th>
                  <th scope="col">时间</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <code className="obs-run-id" title={run.task ?? run.id}>
                        {run.id}
                      </code>
                      {run.task ? (
                        <span className="obs-run-task">{run.task}</span>
                      ) : null}
                    </td>
                    <td>
                      <RunStatusBadge status={run.status} />
                    </td>
                    <td className="obs-num">
                      {typeof run.tokens === "number"
                        ? formatNumber(run.tokens)
                        : "—"}
                    </td>
                    <td className="obs-num">
                      {typeof run.latencyMs === "number"
                        ? formatDuration(run.latencyMs)
                        : "—"}
                    </td>
                    <td className="obs-time">
                      {formatTime(run.createdAt) || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="muted obs-foot">
        数据来源：<code>GET /api/observability</code> · 最多聚合最近 200 条 run ·
        手动刷新
      </p>
    </main>
  );
}
