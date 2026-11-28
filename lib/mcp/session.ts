import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ServerConfig } from "./types";

/** 单次 MCP 请求（含首次建连）的超时时间，保持 M3 的 60s 行为。 */
export const MCP_TIMEOUT_MS = 60_000;

/** 会话空闲多久后自动断开并回收。 */
export const SESSION_IDLE_TIMEOUT_MS = 5 * 60_000;

/**
 * 给 promise 加超时，并在结束后清理计时器（避免脚本进程被 60s 的 timer 拖住）。
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number = MCP_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`超时（${ms}ms）`)), ms);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

type ClientTransport = StreamableHTTPClientTransport | StdioClientTransport;

type Session = {
  /** 进程内稳定会话 id，形如 demo#1，用于日志/排查。 */
  sessionId: string;
  serverId: string;
  /** 配置指纹：同一 server id 的配置（URL / 命令）变化时重建会话。 */
  fingerprint: string;
  client: Client;
  transport: ClientTransport;
  transportType: ServerConfig["transport"];
  createdAt: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

type SessionStore = {
  sessions: Map<string, Session>;
  connecting: Map<string, Promise<Session>>;
  seq: number;
};

const STORE_KEY = "__mcpStudioMcpSessionStore__" as const;

type GlobalWithStore = typeof globalThis & {
  [STORE_KEY]?: SessionStore;
};

const globalScope = globalThis as GlobalWithStore;

/**
 * 会话缓存挂在 globalThis 上：Next dev 热更新会重新执行本模块，但不会重置
 * globalThis，因此连接缓存不会因 HMR 丢失或重复建立。
 *
 * 这里只创建空的 Map，不建立任何连接；连接一律 lazy（首次 getClient 时）。
 */
function getStore(): SessionStore {
  let store = globalScope[STORE_KEY];
  if (!store) {
    store = {
      sessions: new Map(),
      connecting: new Map(),
      seq: 0,
    };
    globalScope[STORE_KEY] = store;
  }
  return store;
}

function fingerprintOf(config: ServerConfig): string {
  if (config.transport === "http") {
    return `http|${config.url}`;
  }
  return [
    "stdio",
    config.command,
    config.args.join("\u0000"),
    config.cwd ?? "",
  ].join("|");
}

/**
 * CodePilot 等受保护的 HTTP MCP server 要求 `Authorization: Bearer <MCP_TOKEN>`。
 * token 只从环境变量读取（Studio 由 .env.local 注入），不写死、不打印、不进指纹。
 */
function authorizationHeaders(): Record<string, string> | undefined {
  const token = process.env.MCP_TOKEN?.trim();
  if (!token) return undefined;
  return { Authorization: `Bearer ${token}` };
}

function createTransport(config: ServerConfig): ClientTransport {
  if (config.transport === "http") {
    const headers = authorizationHeaders();
    return new StreamableHTTPClientTransport(
      new URL(config.url),
      headers ? { requestInit: { headers } } : undefined,
    );
  }
  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    cwd: config.cwd,
  });
}

/** 连接成功后按 server id 缓存，连接失败则不留缓存。 */
async function connectSession(config: ServerConfig): Promise<Session> {
  const client = new Client({ name: "mcp-studio", version: "0.1.0" });
  const transport = createTransport(config);

  const connecting = client.connect(transport);
  // 超时后底层 connect 仍可能稍后 reject，提前挂 catch 避免 unhandled rejection。
  connecting.catch(() => {});

  try {
    await withTimeout(connecting);
  } catch (err) {
    // 连接失败：关闭已建立的 transport（stdio 会顺带杀掉子进程），不写缓存。
    await client.close().catch(() => {});
    throw err;
  }

  const now = Date.now();
  const session: Session = {
    sessionId: `${config.id}#${++getStore().seq}`,
    serverId: config.id,
    fingerprint: fingerprintOf(config),
    client,
    transport,
    transportType: config.transport,
    createdAt: now,
    lastUsedAt: now,
    idleTimer: null,
    closed: false,
  };

  touchSession(session);
  return session;
}

function isReusable(session: Session, config: ServerConfig): boolean {
  if (session.closed) return false;
  if (session.fingerprint !== fingerprintOf(config)) return false;
  // 传输层关闭后 Protocol 会清空 transport，此时必须重新建连。
  return session.client.transport !== undefined;
}

function armIdleTimer(session: Session): void {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  if (session.closed) return;

  session.idleTimer = setTimeout(() => {
    session.idleTimer = null;
    void expireSession(session);
  }, SESSION_IDLE_TIMEOUT_MS);

  // 后台回收计时器不应单独阻止进程退出（Next server 有 HTTP listener，
  // 脚本里 closeAll 会主动清理，所以 unref 是安全的）。
  (session.idleTimer as unknown as { unref?: () => void }).unref?.();
}

function touchSession(session: Session): void {
  session.lastUsedAt = Date.now();
  armIdleTimer(session);
}

async function expireSession(session: Session): Promise<void> {
  const store = getStore();
  // 已被 closeSession/重连替换的旧 session 不再处理。
  if (store.sessions.get(session.serverId) !== session) return;
  store.sessions.delete(session.serverId);
  await closeSessionInternal(session);
}

async function closeSessionInternal(session: Session): Promise<void> {
  if (session.closed) return;
  session.closed = true;
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  await session.client.close().catch(() => {});
}

/**
 * 取一个已连接的 Client：按 server id 懒建连并复用。
 *
 * - 同一个 server 并发首次调用只会建一条连接（共享 connecting promise）。
 * - 缓存失效（transport 关闭 / 配置变化）时自动重建。
 * - 建连失败不会留下缓存，下次调用会重试。
 */
export async function getClient(config: ServerConfig): Promise<Client> {
  const store = getStore();

  const cached = store.sessions.get(config.id);
  if (cached) {
    if (isReusable(cached, config)) {
      touchSession(cached);
      return cached.client;
    }
    store.sessions.delete(config.id);
    await closeSessionInternal(cached);
  }

  const inflight = store.connecting.get(config.id);
  if (inflight) {
    const session = await inflight;
    touchSession(session);
    return session.client;
  }

  const connecting = connectSession(config)
    .then((session) => {
      getStore().sessions.set(config.id, session);
      return session;
    })
    .finally(() => {
      getStore().connecting.delete(config.id);
    });

  store.connecting.set(config.id, connecting);

  try {
    const session = await connecting;
    touchSession(session);
    return session.client;
  } catch (err) {
    // 兜底清理：正常情况下连接失败时不会写入缓存。
    const failed = getStore().sessions.get(config.id);
    if (failed) {
      getStore().sessions.delete(config.id);
      await closeSessionInternal(failed);
    }
    getStore().connecting.delete(config.id);
    throw err;
  }
}

/**
 * 关闭并移除某个 server 的会话。若该 server 正在首次建连，会等建连结束后
 * 关闭它，避免泄漏一个刚建好的连接 / stdio 子进程。
 */
export async function closeSession(serverId: string): Promise<void> {
  const store = getStore();

  const inflight = store.connecting.get(serverId);
  if (inflight) {
    await inflight.catch(() => undefined);
  }

  const session = store.sessions.get(serverId);
  if (session) {
    store.sessions.delete(serverId);
    await closeSessionInternal(session);
  }
}

/** 关闭所有会话（进程退出 / 测试清理用）。 */
export async function closeAll(): Promise<void> {
  const store = getStore();

  const inflight = [...store.connecting.values()];
  if (inflight.length > 0) {
    await Promise.allSettled(inflight);
  }
  store.connecting.clear();

  const sessions = [...store.sessions.values()];
  store.sessions.clear();
  await Promise.allSettled(sessions.map((session) => closeSessionInternal(session)));
}

export type SessionInfo = {
  sessionId: string;
  serverId: string;
  transport: ServerConfig["transport"];
  /** stdio 模式复用的子进程 pid。 */
  pid?: number;
  /** HTTP 模式服务端下发的 MCP session id（无状态服务端为 undefined）。 */
  serverSessionId?: string;
  createdAt: number;
  lastUsedAt: number;
};

/** 只读查看当前缓存会话，不会触发建连（调试 / smoke 用）。 */
export function getSessionInfo(serverId: string): SessionInfo | undefined {
  const session = getStore().sessions.get(serverId);
  if (!session) return undefined;

  const info: SessionInfo = {
    sessionId: session.sessionId,
    serverId: session.serverId,
    transport: session.transportType,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
  };

  if (session.transportType === "stdio") {
    info.pid = (session.transport as StdioClientTransport).pid ?? undefined;
  } else {
    info.serverSessionId = (
      session.transport as StreamableHTTPClientTransport
    ).sessionId;
  }

  return info;
}
