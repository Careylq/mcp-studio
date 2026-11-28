# MCP Studio 架构（M4 + Sprint 1）

> M4 已合并；M1–M3 与 Sprint 1 为已提交基线。

## 目标

让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包。

## 当前状态：M1 → M4，Sprint 1 鉴权 / 会话复用

| 阶段 | 状态 | 交付 |
|---|---|---|
| M1 | ✅ 已提交 | demo MCP server（echo / add，Streamable HTTP）+ HTTP smoke 客户端 |
| M2 | ✅ 已提交 | 统一 MCP client（HTTP + stdio）+ server registry + `/studio` 工具检查器（schema → 表单 → 调用） |
| M3 | ✅ 已提交 | ops（status / deploy / rollback）、CodePilot（search_code / read_file）、filesystem（stdio）接入 registry，共 4 个 server |
| Sprint 1 鉴权 / 限流 | ✅ 已合并 | `middleware.ts`、`lib/auth.ts`、`lib/rate-limit.ts`、`app/api/login/route.ts`、`app/login/page.tsx`、CodePilot `MCP_TOKEN` 校验、`/api/mcp/ops` 路由级 Bearer 校验 |
| Sprint 1 会话复用 | ✅ 已合并 | `lib/mcp/session.ts` 按 server 复用 Client / stdio 子进程，`MCP_TOKEN` 透传；`scripts/session-smoke.ts` 验证 |
| M4 Agent Runtime + trace | ✅ 已合并 | `lib/trace.ts`（内存 trace）、`lib/agent/model.ts`（OpenAI 兼容模型 + 工具 schema）、`lib/agent/runtime.ts`（最多 6 步的 Agent 循环）、`app/api/runs/*`（SSE / 历史 / 回放）、`/runs` 页面；middleware 加 `/api/runs` 保护 / 限流。 |

> Sprint 1 与 M4 均已合并；以下描述以当前代码为准。

## 总览

```
浏览器 / Agent
      │  fetch（cookie: ms_auth）
      ▼
Next.js 16 App Router（:3000）
      ├── /studio 工具检查器 ──────────────┐
      ├── /runs Agent 控制台（M4）         │
      │      │ POST /api/runs（SSE）       │
      │      ▼                             │
      │   lib/agent/runtime.ts（≤ 6 步）   │
      │      ├── lib/agent/model.ts         │  OpenAI 兼容模型
      │      ├── lib/trace.ts               │  globalThis 内存 trace
      │      └── lib/mcp/client.ts（callTool）
      │                                    │
      └── /api/mcp/servers/*（middleware：ACCESS_CODE 校验 + 每 IP 限流）
             │
             ▼
      lib/mcp/client.ts（listTools / callTool）
             ▼
      lib/mcp/session.ts（按 server id 缓存 Client，懒连接，idle 5min）
             ├──────────────┬────────────────────┬──────────────────────┐
             ▼              ▼                    ▼                      ▼
      /api/mcp/demo    /api/mcp/ops     CodePilot :3001/api/mcp   stdio 子进程
      （echo/add）     （status/...）   （search_code/read_file）  filesystem（./sandbox，复用同一子进程）
```

- 前三个 server 走 **Streamable HTTP**（`WebStandardStreamableHTTPServerTransport`）。
- `filesystem` 走 **stdio**，由 Studio 侧拉起子进程，根目录限定在 `./sandbox`。
- `codepilot` 是独立应用（另一个仓库 / 进程，默认 3001），Studio 作为 MCP client 连接它；设置 `MCP_TOKEN` 时 client 会带 `Authorization: Bearer <MCP_TOKEN>`。
- M4 的 Agent 循环不新建连接：工具调用复用 `lib/mcp/session.ts` 的 session；trace 只写进程内内存（不落盘、不跨实例）。

## 模块

| 模块 | 文件 | 职责 |
|---|---|---|
| 访问守卫 + 限流 | `middleware.ts` | 配置 `ACCESS_CODE` 后校验 `ms_auth` cookie（SHA-256 + 近似常量时间比较）；页面未登录 307 到 `/login?next=...`，API 401 JSON；`/api/mcp/servers` 60 次/分/IP、`/api/mcp/servers/*/call` 20 次/分/IP；M4 把 `/runs`、`/api/runs/:path*` 加入 matcher：页面 307、API 401，`POST /api/runs` 10 次/分/IP、`GET /api/runs` / `GET /api/runs/[id]` 60 次/分/IP；未配置 `ACCESS_CODE` 时放行并打印一次警告 |
| 认证工具 | `lib/auth.ts` | `AUTH_COOKIE = "ms_auth"`、7 天有效期、`accessToken()`（SHA-256 hex）、`safeEqual()`（不提前返回的比较） |
| 限流器 | `lib/rate-limit.ts` | 进程内固定窗口计数（默认 60s），`checkRateLimit()` / `resetRateLimits()`，定期清理过期桶 |
| 登录 API | `app/api/login/route.ts` | `POST { code }`；未配置 `ACCESS_CODE` 时直接 `{ ok: true }`；口令错误 401；成功写 httpOnly `ms_auth`（生产 `Secure`） |
| 登录页 | `app/login/page.tsx` | 口令表单 → `POST /api/login` → 回跳 `next`（仅允许站内相对路径） |
| MCP 调用门面 | `lib/mcp/client.ts` | `listTools()` / `callTool()`；复用 session；60s 超时；连接类 / 鉴权类错误会丢弃缓存以便下次重连；`callTool` 返回 `CallResult` 不抛错；M4 起透出 MCP 工具级错误标记 `isError` |
| 会话管理 | `lib/mcp/session.ts` | 按 server id 缓存 `Client`；懒连接 + 并发首连合并；配置指纹变化时重建；idle 5 分钟回收（timer `unref`）；`closeSession()` / `closeAll()`；缓存挂在 `globalThis` 上以抵抗 dev HMR；HTTP transport 注入 `MCP_TOKEN` |
| server 注册表 | `lib/mcp/registry.ts` | 4 个 server 配置；读取 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` |
| 类型 | `lib/mcp/types.ts` | `ServerConfig`（http / stdio 判别联合）、`ToolInfo`、`CallResult`（M4 起含 `isError?`） |
| server 列表 API | `app/api/mcp/servers/route.ts` | GET → `[{ id, name, transport }]`（不建 MCP 连接） |
| 工具发现 API | `app/api/mcp/servers/[id]/tools/route.ts` | GET → `listTools()`；404（server 不存在）/ 500（连接或发现失败） |
| 工具调用 API | `app/api/mcp/servers/[id]/call/route.ts` | POST `{ name, args }` → `callTool()`，返回 `{ ok, content?, error?, latencyMs }` |
| 内存 trace | `lib/trace.ts` | M4：`Run` / `TraceEvent` 类型；`globalThis.__mcpStudioRuns__` 上的 `Map<runId, Run>`（最多 50 条）；`createRun()` / `appendEvent()`（`seq` 自增）/ `getRun()` / `listRuns()` / `finishRun()`；**重启即丢** |
| 模型调用 | `lib/agent/model.ts` | M4：OpenAI 兼容 Chat Completions（`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL`，默认 `deepseek-chat`）；MCP `ToolInfo` → OpenAI function schema；返回 `{ content, toolCalls, usage }` |
| Agent 运行时 | `lib/agent/runtime.ts` | M4：最多 6 步的 plan → select → execute → observe → retry 循环；工具调用复用 `lib/mcp/client.ts` 的 session；失败回填 `{ ok:false, error }` 供模型重试；排除 ops 的 `deploy` / `rollback`；默认 server `codepilot` + `demo` |
| run API（SSE + 历史） | `app/api/runs/route.ts` | M4：`POST { task, serverIds? }`（task 1–2000 字符）→ `text/event-stream`（`run` / `step` / `done` / `error`）；`GET` → 历史摘要 `{ runs: [{ id, task, status, tokens, createdAt, eventCount }] }`；middleware 保护，POST 10 次/分/IP、GET 60 次/分/IP |
| run 回放 API | `app/api/runs/[id]/route.ts` | M4：`GET` → 完整 `Run`（含 `events`）；不存在 404 |
| Agent 控制台 | `app/runs/page.tsx` | M4：任务输入、server 多选（默认 codepilot + demo）、Run 按钮、按 `seq` 渲染的 trace timeline、历史 run 侧栏回放、`running` / `done` / `error` 状态；401 跳 `/login` |
| demo MCP server | `app/api/mcp/demo/route.ts` | 暴露 `echo(text)`、`add(a, b)`；每请求新建无状态 server + transport |
| ops MCP server | `app/api/mcp/ops/route.ts` | 暴露 `status`、`deploy(env, version)`、`rollback(env, version)`；**mock，无真实部署**；设置 `MCP_TOKEN` 时路由内校验 Bearer（本路由不在 middleware matcher 内） |
| 工具检查器 | `app/studio/page.tsx` | 拉取 server / tool schema，按 string / number / boolean / enum / array / object 渲染表单，调用并展示结果 + 耗时 |
| 首页 | `app/page.tsx` | 项目状态与入口（M4 起加 `/runs` 入口；卡片文案仍停留在 W1，未随 M3 / M4 更新） |
| 冒烟：HTTP | `scripts/mcp-smoke.ts` | 连接 `/api/mcp/demo`，`listTools` + `add(2,3)` |
| 冒烟：stdio | `scripts/mcp-stdio-smoke.ts` | 拉起 `@modelcontextprotocol/server-filesystem`，读取 `sandbox/hello.md` |
| 冒烟：会话复用 | `scripts/session-smoke.ts` | demo 连续 `listTools` / `add`、filesystem 连续 `listTools`，断言同一 session / 子进程复用并对比耗时 |
| Warmup | `scripts/warmup.ts` | 自动加载 `.env` / `.env.local`；按 `ACCESS_CODE` 先登录；检查 `/api/mcp/servers`、demo / codepilot tools；打印耗时，失败退出 1 |
| 根布局 / 样式 | `app/layout.tsx`、`app/globals.css`、`app/page.module.css` | 全局样式（检查器样式在 `globals.css`） |

## 传输

### Streamable HTTP

- **Server 侧（demo / ops）**：每个请求 `new McpServer` + `new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`，无状态、JSON 响应；POST / GET / DELETE 共用同一 handler。
- **Client 侧（Studio → 各 server）**：`StreamableHTTPClientTransport`；从 Sprint 1 起按 server id 复用连接（见 `lib/mcp/session.ts`），不再每次调用重新握手；`MCP_TOKEN` 以 `Authorization: Bearer` 注入 HTTP transport。
- **codepilot**：独立应用提供 `/api/mcp`；设置 `MCP_TOKEN` 时要求 Bearer token。
- **ops**：`/api/mcp/ops` 不在 middleware matcher（`/api/mcp/servers/*`）内，因此路由自身校验 `MCP_TOKEN` Bearer，避免危险工具绕过鉴权。

### stdio

- filesystem：`npx -y @modelcontextprotocol/server-filesystem <repo>/sandbox`，由 `StdioClientTransport` 拉起并复用同一子进程；空闲 5 分钟后关闭，避免泄漏。
- smoke 脚本会显式 `closeAll()`，脚本进程不会被子进程 / idle timer 拖住（timer 已 `unref`）。

### 超时与错误

- 单次操作（含建连）60s 超时（`lib/mcp/session.ts` 的 `withTimeout`）。
- `callTool` 捕获所有错误 → `{ ok: false, error, latencyMs }`，API 映射 500；连接断开 / 401/403 时丢弃缓存会话，下次调用自动重连。

## 认证与访问控制（Sprint 1 已合并）

| 层 | 变量 | 行为 |
|---|---|---|
| Studio 页面 / API | `ACCESS_CODE` | `POST /api/login { code }` 校验后下发 httpOnly cookie `ms_auth`（值为 `SHA-256(ACCESS_CODE)`，7 天）；middleware 保护 `/`、`/studio`、`/runs`、`/api/mcp/servers/*`、`/api/runs/*`：页面 307 到 `/login`，API 401 JSON |
| 限流 | — | `/api/mcp/servers` 60 次/分/IP；`/api/mcp/servers/*/call` 20 次/分/IP；`POST /api/runs` 10 次/分/IP；`GET /api/runs` / `GET /api/runs/[id]` 60 次/分/IP；超限 429 + `Retry-After` |
| CodePilot / Ops MCP | `MCP_TOKEN` | CodePilot `/api/mcp` 与 Studio `/api/mcp/ops` 校验 `Authorization: Bearer <MCP_TOKEN>`；Studio 的 client 读取同一变量并透传 |
| 开发回退 | — | `ACCESS_CODE` / `MCP_TOKEN` 未设置时放行并打印警告；生产必须设置 |

本地验证（Studio :3000 加载 `.env.local` 中的 `ACCESS_CODE`，CodePilot :3001 配置相同 `MCP_TOKEN`）：

- `GET /studio`、`GET /` 无 cookie → `307` 到 `/login?next=...`
- `GET /api/mcp/servers` 无 cookie → `401 {"error":"未授权"}`
- `POST /api/login {code}` 正确 → `200` + `set-cookie: ms_auth=...; HttpOnly; SameSite=lax`；错误 → 401
- `POST /api/mcp/ops` 无 Bearer → `401 {"error":"未授权"}`；带 `Authorization: Bearer <MCP_TOKEN>` → 200
- `npx tsx scripts/warmup.ts`（自动加载 `.env.local`）→ 登录 + servers / demo / codepilot 三项 200，退出 0

## 工具调用流程

1. 访问 `/studio`：middleware 校验 `ms_auth`；未登录 307 到 `/login?next=/studio`。
2. 登录页 `POST /api/login { code }`；成功后回跳。
3. `/studio` `fetch("/api/mcp/servers")` 获取注册表（不建 MCP 连接），默认选中第一个。
4. 选择 server 后 `fetch("/api/mcp/servers/{id}/tools")` → `listTools()` → 首次调用时懒连接并缓存 session。
5. 页面按 schema 渲染表单（必填标记、enum → select、array/object → textarea）。
6. 提交 `POST /api/mcp/servers/{id}/call` → 复用同一 session 执行 `callTool()` → 返回内容 + `latencyMs`。
7. 页面展示成功 / 失败状态、耗时与 JSON 结果；服务端同时受每 IP 限流约束。

## M4：Agent Runtime + trace

M4 把“手动点工具”升级为 Agent 自主调用：模型选工具 → 执行 → 观察结果 → 重试，每一步都写入 trace，`/runs` 页面实时展示并可回放。

### 数据模型（`lib/trace.ts`）

```ts
type RunStatus = "running" | "done" | "error";

type TraceEventType =
  | "plan"        // 模型给出计划 / 思考
  | "tool_call"   // 调用工具
  | "tool_result" // 工具返回
  | "error"       // 工具 / 模型错误
  | "final";      // 最终回答

type TraceEvent = {
  id: string;
  runId: string;
  seq: number;
  type: TraceEventType;
  tool?: string;
  args?: unknown;
  result?: unknown;
  text?: string;
  latencyMs?: number;
  tokens?: number;
  error?: string;
  createdAt: string;
};

type Run = {
  id: string;
  task: string;
  serverIds: string[];
  status: RunStatus;
  events: TraceEvent[];
  final?: string;
  tokens: number;
  createdAt: string;
  finishedAt?: string;
};
```

存储：`globalThis.__mcpStudioRuns__`（`{ runs: Map<runId, Run>, runSeq, eventSeq }`），最多保留 50 条，超过时淘汰最早创建的 run。挂在 `globalThis` 上是为了抵抗 dev HMR，但它是**纯进程内状态**。

### 运行时循环（`lib/agent/runtime.ts`）

```
messages = [system, user(task)]
tools = 选中 server 的 ToolInfo → OpenAI function schema
for step in 1..6:
  resp = model(messages, tools)              // lib/agent/model.ts，非流式，60s 超时
  if resp.tool_calls:
    trace(plan)                              // 模型这一步的思考（无 content 时合成“第 N 步：调用工具 …”）
    for call in tool_calls:
      trace(tool_call)
      result = callTool(server, name, args)  // 复用 lib/mcp/session.ts 的 session
      trace(tool_result / error)
      messages.push(tool(result))
    continue
  final = resp.content
  trace(final); break
```

- **plan / final**：每次模型返回 `tool_calls` 时记 `plan`（带本轮 tokens）；无工具调用时的 `content` 记 `final` 并结束 run。
- **工具失败**：trace 记 `error`（带 `latencyMs`）。传输层失败回填 `{ ok: false, error }`；MCP 工具级错误（`CallToolResult.isError`）回填服务端错误文本，模型可读懂后换方式重试。
- **超过 6 步**：记 `error` trace 并结束该 run（`status: error`）。
- **结果截断**：trace 里工具结果截断到 8000 字符，回填模型的 tool 消息截断到 12000 字符，避免上下文 / 内存膨胀。
- **server 选择**：请求可传 `serverIds`；未传 / 空数组时默认 `codepilot` + `demo`（安全），`filesystem` 可选；未注册的 id 由 API 返回 400。
- **危险工具**：按工具名排除 `deploy` / `rollback`（既不进 schema，调用也会拒绝）；`status` 等只读工具仍可用；审批流留给 M5。
- **模型**：OpenAI 兼容 Chat Completions；`OPENAI_API_KEY` / `OPENAI_BASE_URL`（默认 `https://api.deepseek.com/v1`）/ `MODEL`（默认 `deepseek-chat`）。DeepSeek、OpenAI 等兼容端点都可，未配置 key 时运行时报错（trace error）。

### SSE 契约（`POST /api/runs`）

请求：

```json
{ "task": "用 search_code 找 readFileTool 在哪定义，并读 lib/tools.ts", "serverIds": ["codepilot"] }
```

响应：`text/event-stream`，事件顺序 `run` → 多个 `step` → `done` / `error`：

```
event: run
data: {"runId":"run_1","task":"...","serverIds":["codepilot"],"status":"running","createdAt":"..."}

event: step
data: {"id":"evt_1","runId":"run_1","seq":1,"type":"plan","text":"...","tokens":123,"createdAt":"..."}

event: step
data: {"id":"evt_2","runId":"run_1","seq":2,"type":"tool_call","tool":"search_code","args":{"query":"readFileTool"},"createdAt":"..."}

event: step
data: {"id":"evt_3","runId":"run_1","seq":3,"type":"tool_result","tool":"search_code","result":"...","latencyMs":123,"createdAt":"..."}

event: step
data: {"id":"evt_N","runId":"run_1","seq":6,"type":"final","text":"...","tokens":123,"createdAt":"..."}

event: done
data: {"id":"run_1","status":"done","final":"...","tokens":123,"events":[...]}

event: error
data: {"runId":"run_1","message":"..."}
```

- `step` 的 data 就是一条完整 `TraceEvent`；`seq` 在 run 内从 1 递增，`id` 形如 `evt_1`。
- `POST` 校验 `{ task, serverIds? }`：`task` 1–2000 字符；`serverIds` 只接受 registry 中存在的 id，非法 id → 400；请求体非法 JSON / 非对象也返回 400。
- `GET /api/runs`：`{ runs: [{ id, task, status, tokens, createdAt, eventCount }] }`（新的在前，不带 events）。
- `GET /api/runs/[id]`：完整 `Run`（含 `events`），不存在 404；用于刷新后回放。
- 鉴权 / 限流：`/runs` 页面与 `/api/runs/:path*` 都在 middleware matcher 内；页面未登录 307 到 `/login?next=/runs`，API 未登录 401 JSON；`POST /api/runs` 10 次/分/IP，`GET /api/runs` / `GET /api/runs/[id]` 60 次/分/IP。

### 前端 `/runs`（`app/runs/page.tsx`）

- 任务输入框 + server 多选（`GET /api/mcp/servers`，默认 codepilot + demo）+ Run 按钮。
- 解析 SSE 并按 `seq` 渲染 timeline：`plan` 文本、`tool_call` 工具名 + 可展开 args、`tool_result` 截断结果 + `latencyMs`、`error` 红色、`final` 最终答案。
- 顶部状态 `running` / `done` / `error`；运行中禁用 Run 按钮。
- 历史 run 侧栏（`GET /api/runs`）→ 点击 `GET /api/runs/[id]` 回放。
- 未登录：`/runs` 页面由 middleware 307 到 `/login?next=/runs`；页面内请求 `/api/runs` 若收到 401 也会 `router.replace` 到 `/login`。首页与 `/studio` 提供 `/runs` 入口。

### 内存 trace 的限制

- 进程重启 / dev server 重启即丢；`Map` 最多 50 条，超出的旧 run 被淘汰。
- 不跨实例共享，也不能做长期审计 / 分页；持久化到 Postgres 是 M6 的工作。
- 没有按用户隔离：所有已登录用户看到同一份进程内 run 列表；M4 接受这一点。

## 已知缺口 / 下一步

- **M4**：trace 只在内存，重启丢、无分页 / 无按用户隔离；M4 没有策略 / 审批；模型调用依赖外部 API（成本 / 延迟 / 可用性）。
- **M5 策略 / 审批**：ops 的 `deploy` / `rollback` 直接执行 mock，没有策略或审批拦截；M4 只是不把这两个工具暴露给 Agent。
- **限流是进程内固定窗口**：多实例部署不共享计数，重启即清零；生产需换 Redis / Upstash 等共享存储。
- **会话缓存是进程内状态**：`globalThis` 上按 server id 缓存，dev HMR 下可复用，但不跨实例；无状态 HTTP server 本身不保存 session，stdio 子进程随进程生命周期回收。
- **测试**：`tests/` 有 QA 的 `node:test` 用例（auth / rate-limit / registry / trace / runtime，共 47 个），`pnpm test` 通过；端到端冒烟由 `scripts/qa-smoke.sh`（Sprint 1）与 `scripts/qa-m4.sh`（`pnpm qa:m4`，M4 14 项）覆盖。
- **CodePilot 依赖**：codepilot 工具依赖独立应用在 3001 运行，且 `MCP_TOKEN` 必须与 Studio 一致，否则返回 401。
- **middleware 命名**：Next.js 16 起 middleware 文件约定更名为 proxy（当前 `middleware.ts` 仍向后兼容，会有 deprecation 提示）。
- **环境变量文件**：`.env*` 默认被忽略，`.env.example` 需要 `.gitignore` 中的 `!.env.example` 例外才能入库（PM 已加）；M4 新增 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL` 三项示例（仅占位符，真实 key 只放 `.env.local`）。
