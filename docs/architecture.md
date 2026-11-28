# MCP Studio 架构（M6 当前工作区 + M4 / M5 / Sprint 1）

> M4、M5 已合并；M1–M3 与 Sprint 1 为已提交基线。M6（Skill + Postgres 持久化）代码在当前版本，已合并，

## 目标

让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包。

## 当前状态：M1 → M6，Sprint 1 鉴权 / 会话复用

| 阶段 | 状态 | 交付 |
|---|---|---|
| M1 | ✅ 已提交 | demo MCP server（echo / add，Streamable HTTP）+ HTTP smoke 客户端 |
| M2 | ✅ 已提交 | 统一 MCP client（HTTP + stdio）+ server registry + `/studio` 工具检查器（schema → 表单 → 调用） |
| M3 | ✅ 已提交 | ops（status / deploy / rollback）、CodePilot（search_code / read_file）、filesystem（stdio）接入 registry，共 4 个 server |
| Sprint 1 鉴权 / 限流 | ✅ 已合并 | `middleware.ts`、`lib/auth.ts`、`lib/rate-limit.ts`、`app/api/login/route.ts`、`app/login/page.tsx`、CodePilot `MCP_TOKEN` 校验、`/api/mcp/ops` 路由级 Bearer 校验 |
| Sprint 1 会话复用 | ✅ 已合并 | `lib/mcp/session.ts` 按 server 复用 Client / stdio 子进程，`MCP_TOKEN` 透传；`scripts/session-smoke.ts` 验证 |
| M4 Agent Runtime + trace | ✅ 已合并 | `lib/trace.ts`（内存 trace）、`lib/agent/model.ts`（OpenAI 兼容模型 + 工具 schema）、`lib/agent/runtime.ts`（最多 6 步的 Agent 循环）、`app/api/runs/*`（SSE / 历史 / 回放）、`/runs` 页面；middleware 加 `/api/runs` 保护 / 限流。 |
| M5 策略 / 审批 | ✅ 已合并 | `lib/policy.ts`（策略引擎）、`lib/approvals.ts`（审批状态 + 超时）、runtime 策略钩子 + 挂起 / 恢复、trace `approval_*` 事件、`app/api/approvals/[id]`（POST / GET）、`/runs` 审批弹窗；middleware 保护 `/api/approvals`。 |
| M6 Skill + 持久化 | ✅ 已合并 | `prisma/schema.prisma`（`McpSkill` / `McpRun` / `McpTraceEvent` / `McpApproval`）+ `lib/db.ts`（写队列 / flush）；`lib/trace.ts` / `lib/approvals.ts` 持久化（write-behind + DB-first 读取 + 审计）；`lib/skills.ts` + `app/api/skills/**`（CRUD / export）；`/skills` 页面；runtime 合并 Skill prompt / tools / policy；`/runs?skillId`；middleware 保护 `/api/skills*`。 |

> Sprint 1、M4、M5 均已合并；**M6 在 已合并，已合并**。下文 M5 / M6 一节描述当前实现契约。

## 总览

```
浏览器 / Agent
      │  fetch（cookie: ms_auth）
      ▼
Next.js 16 App Router（:3000）
      ├── /studio 工具检查器
      ├── /runs Agent 控制台（M4；M5 加审批弹窗；M6 读 ?skillId）
      │      │ POST /api/runs（SSE，M5 加 approval_required，M6 加 skillId）
      │      ▼
      │   lib/agent/runtime.ts（≤ 6 步；M6 合并 Skill prompt / tools / policy）
      │      ├── lib/policy.ts（M5：执行前 allow / deny / require_approval）
      │      ├── lib/approvals.ts（M5：挂起 await + 超时 / POST 决定恢复；M6 落库）
      │      ├── lib/skills.ts（M6：载入 Skill 用于 prompt / tools / policy 合并）
      │      ├── lib/agent/model.ts         │  OpenAI 兼容模型
      │      ├── lib/trace.ts               │  live 内存 trace；M6 createRun / finishRun 落库
      │      └── lib/mcp/client.ts（callTool）
      │
      ├── /skills Skill 管理（M6：列表 / 新建 / 编辑 / 导出 / 运行）
      ├── /api/skills/*（M6：Skill CRUD + export；middleware 保护 + 限流）
      ├── /api/approvals/[id]（M5：POST 决定 / GET 状态；middleware 保护 + 限流）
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

持久层（M6）：
      lib/db.ts（PrismaClient 单例）
             ▼
      Neon Postgres（DATABASE_URL；表 McpSkill / McpRun / McpTraceEvent / McpApproval，
      与 CodePilot 同库不同表；生产建议独立库）
```

- 前三个 server 走 **Streamable HTTP**（`WebStandardStreamableHTTPServerTransport`）。
- `filesystem` 走 **stdio**，由 Studio 侧拉起子进程，根目录限定在 `./sandbox`。
- `codepilot` 是独立应用（另一个仓库 / 进程，默认 3001），Studio 作为 MCP client 连接它；设置 `MCP_TOKEN` 时 client 会带 `Authorization: Bearer <MCP_TOKEN>`。
- M4 的 Agent 循环不新建连接：工具调用复用 `lib/mcp/session.ts` 的 session；live trace 仍写进程内内存（M6 起在 run 结束时快照到 Postgres）。
- M5 在 `callTool` 之前插入策略与审批：`deny` 直接拒绝，`require_approval` 挂起 run 并等 `/api/approvals/[id]` 的决定；live 审批状态仍在进程内，M6 起落库。
- M6 新增持久层：Skill CRUD 直接读写 DB；`createRun` 写 running 行、`finishRun` 事务写 Run + TraceEvent + Approval 快照；`GET /api/runs` / `GET /api/runs/[id]` 先 flush 写队列再查 DB、未命中回退内存；审批单落库仅用于审计（查询接口仍读内存）。

## 模块

| 模块 | 文件 | 职责 |
|---|---|---|
| 访问守卫 + 限流 | `middleware.ts` | 配置 `ACCESS_CODE` 后校验 `ms_auth` cookie（SHA-256 + 近似常量时间比较）；页面未登录 307 到 `/login?next=...`，API 401 JSON；`/api/mcp/servers` 60 次/分/IP、`/api/mcp/servers/*/call` 20 次/分/IP；M4 把 `/runs`、`/api/runs/:path*` 加入 matcher：页面 307、API 401，`POST /api/runs` 10 次/分/IP、`GET /api/runs` / `GET /api/runs/[id]` 60 次/分/IP；M5 把 `/api/approvals/:path*` 加入 matcher（未登录 401），`POST /api/approvals/[id]` 30 次/分/IP、`GET /api/approvals/[id]` 60 次/分/IP；M6 把 `/skills`、`/api/skills/:path*` 加入 matcher：页面 307、API 401，`POST` / `PUT /api/skills*` 30 次/分/IP、`GET /api/skills*` 60 次/分/IP；未配置 `ACCESS_CODE` 时放行并打印一次警告 |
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
| trace 存储 | `lib/trace.ts` | M4：`Run` / `TraceEvent` 类型；`globalThis.__mcpStudioRuns__` 上的 `Map<runId, Run>`（最多 50 条）；`createRun()` / `appendEvent()`（`seq` 自增）/ `getRun()` / `listRuns()` / `finishRun()`；live 期在内存。M5：`TraceEventType` 增加 `approval_request` / `approval_decision`，事件可选带 `approvalId` / `risk` / `reason` / `decision`。M6：`createRun()` 后台 upsert `McpRun`（running），`finishRun()` 后台事务写 Run + 全部 events + 审批快照；新增 `listRunSummariesPersisted()` / `getRunPersisted()`（DB-first + flush + 内存兜底）与 `ensureTraceStoreSeeded()`（run id 续号） |
| 模型调用 | `lib/agent/model.ts` | M4：OpenAI 兼容 Chat Completions（`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL`，默认 `deepseek-chat`）；MCP `ToolInfo` → OpenAI function schema；返回 `{ content, toolCalls, usage }` |
| 策略引擎 | `lib/policy.ts` | M5：`decide(toolName)` 按顺序匹配规则 → `{ action, risk, reason }`；写文件类 `deny`（high）、`deploy` / `rollback` `require_approval`（high）、其余 `allow`（low / medium）；规则代码配置 |
| 审批状态 | `lib/approvals.ts` | M5：`globalThis.__mcpStudioApprovals__` 上的 `Map<approvalId, Approval>`；`createApproval()` → `{ id, promise }`、`resolveApproval()`（approve / deny，重复处理/不存在返回失败）、`getApproval()`、`listApprovals()`；5 分钟超时自动 deny；live 期在内存。M6：审批单写 `McpApproval`（create → `pending`，决定 / 超时 → `approved` / `denied` + `timedOut`）；启动时把 DB 遗留 pending 标 `expired`；`ensureApprovalStoreSeeded()` 从 DB 续 `ap_N` 序号；`GET /api/approvals/[id]` 仍读内存（重启后 404） |
| Agent 运行时 | `lib/agent/runtime.ts` | M4：最多 6 步的 plan → select → execute → observe → retry 循环；工具调用复用 `lib/mcp/client.ts` 的 session；失败回填 `{ ok:false, error }` 供模型重试；默认 server `codepilot` + `demo`。M5：执行前调用 `decide()`；`deny` 直接拒绝，`require_approval` 写 `approval_request` → 推 SSE → `await` 审批 → 写 `approval_decision`；M4 的 `BLOCKED_TOOL_NAMES` 不再生效。M6：接受 `skill`（或 `skillId` 自行载入），system prompt = Skill prompt + examples + 默认 system；`entries` 按 `skillAllowsTool` 过滤（空 tools = 不限制）；策略走 `decideToolWithSkill()`（Skill deny > 内置 deny > Skill requireApproval > 内置规则）；Skill 引用的 server 自动并入 `serverIds` |
| run API（SSE + 历史） | `app/api/runs/route.ts` | M4：`POST { task, serverIds? }`（task 1–2000 字符）→ `text/event-stream`（`run` / `step` / `done` / `error`）；`GET` → 历史摘要 `{ runs: [{ id, task, status, tokens, createdAt, eventCount }] }`；middleware 保护，POST 10 次/分/IP、GET 60 次/分/IP。M5：给 runtime 注入审批回调，追加 `approval_required` SSE 事件。M6：body 增加可选 `skillId`（不存在 / 非法 400，未配置 DB 503）；先载入 Skill 并合并 server；SSE `run` / `done` 带 `skillId`；`GET` 历史 DB-first（最近 50 条 + 内存未落库 run），摘要带 `skillId` |
| 审批 API | `app/api/approvals/[id]/route.ts` | M5：`POST { decision: "approve" \| "deny" }` → 解析审批 promise，返回 `{ ok, approvalId, decision, status }`；未知 404、已处理（含超时）409、decision 非法 400。`GET` → 完整审批单（`status`：`pending` / `approved` / `denied` / `expired`）；middleware 保护 + `POST` 30 次/分/IP、`GET` 60 次/分/IP。M6：`GET` 先读 DB（重启后仍可查），决定同时落库 |
| run 回放 API | `app/api/runs/[id]/route.ts` | M4：`GET` → 完整 `Run`（含 `events`）；不存在 404。M6：DB-first，重启后仍可回放 |
| Agent 控制台 | `app/runs/page.tsx` | M4：任务输入、server 多选（默认 codepilot + demo）、Run 按钮、按 `seq` 渲染的 trace timeline、历史 run 侧栏回放、`running` / `done` / `error` 状态；401 跳 `/login`。M5：收到 `approval_required` 弹审批框（tool / risk / args / reason，批准 / 拒绝，提交中禁用），历史回放把 `approval_request` / `approval_decision` 渲染成只读卡片。M6：读 `?skillId`，顶部显示 Skill badge，POST 带 `skillId` |
| Prisma client | `lib/db.ts` | M6：`getDb()` 返回 PrismaClient 单例（挂 `globalThis`，dev HMR 不重复建连）；未配置 `DATABASE_URL` 时返回 `null`（持久化整体跳过，纯内存降级）；`enqueueDbWrite()` 按 key 串行写队列、`flushDbWrites()` 在 SSE done 前等待落库；写失败只 `console.warn`，不影响 run |
| Prisma schema / 迁移 | `prisma/schema.prisma`、`prisma.config.ts`、`prisma/migrations/**` | M6：4 个模型映射到 `McpSkill` / `McpRun` / `McpTraceEvent` / `McpApproval`；迁移 `20261128143801_init_mcp`；CLI 配置用 dotenv 显式加载 `.env.local`，共享库只跑 `migrate deploy` |
| Skill 校验 / 持久化 | `lib/skills.ts` | M6：Skill 校验（name 1–80、prompt 1–8000、tools `[{server,name}]`、policy / examples 可选；`tools` 只校验 server 已注册，不联网探测工具存在）、归一化 / 序列化、DB CRUD、导出 payload / 文件名、`skillAllowsTool` / `skillServerIds` 运行时辅助 |
| Skill 列表 / 创建 API | `app/api/skills/route.ts` | M6：`GET` 列表；`POST` 创建（非法 400）；需登录，`POST` 30 次/分/IP、`GET` 60 次/分/IP |
| Skill 详情 / 导出 API | `app/api/skills/[id]/route.ts`、`app/api/skills/[id]/export/route.ts` | M6：`GET` / `PUT` / `DELETE` 单个 Skill（不存在 404）；`export` 下载 JSON（`Content-Disposition: attachment`） |
| `/skills` 页面 | `app/skills/page.tsx` | M6：列表（name / description / 工具数 / 更新时间）、新建 / 编辑表单（prompt、按 server 分组的工具多选、policy deny / requireApproval 多选、examples JSON）、删除、导出、运行（跳 `/runs?skillId=`） |
| demo MCP server | `app/api/mcp/demo/route.ts` | 暴露 `echo(text)`、`add(a, b)`；每请求新建无状态 server + transport |
| ops MCP server | `app/api/mcp/ops/route.ts` | 暴露 `status`、`deploy(env, version)`、`rollback(env, version)`；**mock，无真实部署**；设置 `MCP_TOKEN` 时路由内校验 Bearer（本路由不在 middleware matcher 内） |
| 工具检查器 | `app/studio/page.tsx` | 拉取 server / tool schema，按 string / number / boolean / enum / array / object 渲染表单，调用并展示结果 + 耗时 |
| 首页 | `app/page.tsx` | 项目状态与入口（M4 起加 `/runs` 入口，M6 加 `/skills` 入口；卡片文案仍停留在 W1，未随 M3 / M4 更新） |
| 冒烟：HTTP | `scripts/mcp-smoke.ts` | 连接 `/api/mcp/demo`，`listTools` + `add(2,3)` |
| 冒烟：stdio | `scripts/mcp-stdio-smoke.ts` | 拉起 `@modelcontextprotocol/server-filesystem`，读取 `sandbox/hello.md` |
| 冒烟：会话复用 | `scripts/session-smoke.ts` | demo 连续 `listTools` / `add`、filesystem 连续 `listTools`，断言同一 session / 子进程复用并对比耗时 |
| Warmup | `scripts/warmup.ts` | 自动加载 `.env` / `.env.local`；按 `ACCESS_CODE` 先登录；检查 `/api/mcp/servers`、demo / codepilot tools；打印耗时，失败退出 1 |
| M5 冒烟 | `scripts/qa-m5.sh` | M5（，QA 提供）：登录 → deploy 任务收到 `approval_required` → 批准后继续 / 拒绝后不执行 → 写文件被策略 deny → 404 / 401 检查；`pnpm qa:m5` |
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
| Studio 页面 / API | `ACCESS_CODE` | `POST /api/login { code }` 校验后下发 httpOnly cookie `ms_auth`（值为 `SHA-256(ACCESS_CODE)`，7 天）；middleware 保护 `/`、`/studio`、`/runs`、`/skills`、`/api/mcp/servers/*`、`/api/runs/*`、`/api/approvals/*`、`/api/skills/*`：页面 307 到 `/login`，API 401 JSON |
| 限流 | — | `/api/mcp/servers` 60 次/分/IP；`/api/mcp/servers/*/call` 20 次/分/IP；`POST /api/runs` 10 次/分/IP；`GET /api/runs` / `GET /api/runs/[id]` 60 次/分/IP；M5：`POST /api/approvals/[id]` 30 次/分/IP、`GET /api/approvals/[id]` 60 次/分/IP；M6：`POST` / `PUT /api/skills*` 30 次/分/IP、`GET /api/skills*` 60 次/分/IP；超限 429 + `Retry-After` |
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
  // M5 在此联合上增加 approval_request / approval_decision（见下文 M5 一节）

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
  （M5 起改为策略 + 审批接管：`BLOCKED_TOOL_NAMES` 不再生效，`deploy` / `rollback` 重新可选但执行前必须审批，见下文 M5 一节。）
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
- M5 起流中可能插入 `approval_required` 事件（见下文 M5 一节），`run` → `step` / `approval_required` → `done` / `error` 的相对顺序不变。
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

### 内存 trace 的限制（M4 视角）

- 进程重启 / dev server 重启即丢；`Map` 最多 50 条，超出的旧 run 被淘汰。
- 不跨实例共享，也不能做长期审计 / 分页；M6 起已完成 run 会落 Postgres、历史 DB-first（见下文 M6 一节）。
- 没有按用户隔离：所有已登录用户看到同一份进程内 run 列表；M4 接受这一点。

## M5：策略 + 审批

> M5 代码已合并。契约见 `11-M5-设计.md`；本节按当前版本实现描述。

M5 把工具执行从“直接 `callTool`”改成受控流程：**策略决定 →（可选）人工审批 → 执行**。钩子在 `lib/agent/runtime.ts` 内、`callTool` 之前完成，模型无法绕过。

### 策略引擎（`lib/policy.ts`）

```ts
type PolicyAction = "allow" | "deny" | "require_approval";
type RiskLevel = "low" | "medium" | "high";

type PolicyDecision = {
  action: PolicyAction;
  risk: RiskLevel;
  reason: string;
};
```

`decide(toolName)` 按顺序匹配规则，**先命中先返回**：

| 工具 | 动作 | 风险 | 理由 |
|---|---|---|---|
| `write_file` / `edit_file` / `create_directory` / `move_file` / `copy_file` | `deny` | high | 写文件，M5 不开放 |
| `deploy` / `rollback` | `require_approval` | high | 上线 / 回滚，必须人工确认 |
| 其他（`search_code` / `read_file` / `echo` / `add` / `status` / list 类） | `allow` | low / medium | 只读或安全 |

- 只按**工具名**判定，不看参数；规则集中在 `lib/policy.ts`，M5 用代码配置，后续可做 UI 编辑。
- `deny` 不产生审批、不执行工具；`require_approval` 必须人工批准后才执行；`allow` 直接执行。
- 只读 / 安全工具（`search_code` / `read_file` / `list_directory` / `echo` / `add` / `status` 等）风险记 **low**；**未知工具默认 allow、风险 medium**（fail-open，避免第三方 server 新工具全部不可用）；M6 接入不可信 server 时应收紧为默认 deny。

### 审批状态（`lib/approvals.ts`）

- 进程内 `globalThis` Map，key 为 `approvalId`（`ap_N`）；`Approval` 含 `id`、`runId`、`tool`、`args`、`risk`、`reason`、`status`（`pending` / `approved` / `denied`）、创建 / 决定时间与内部 promise resolver。
- `createApproval(...)` → `{ id, promise }`；runtime `await promise` 让当前 run 挂起。
- `resolveApproval(id, decision)`：pending → 置为 approved / denied 并 resolve promise；不存在 / 已处理时返回失败（API 分别映射 404 / 409）。
- 5 分钟定时器（`unref`）未决定 → 自动 deny 并 resolve，避免 run 永久挂起。
- `getApproval(id)` / `listApprovals(filter?)` 供 GET API 与调试；已决定的审批单保留 30 分钟（`RETENTION_MS`），进程内最多 200 条（超限从最早的开始淘汰）；`clearApprovals()` 供测试 / 调试清空。
- 超时时长默认 5 分钟，可用 `APPROVAL_TIMEOUT_MS` 环境变量覆盖（仅供 QA / 单元测试缩短等待，生产不要设置）；超时的审批单带 `timedOut: true`，状态为 `denied`。
- **纯内存，重启即丢，不跨实例、无按用户隔离**（M6 起落库审计，`GET /api/approvals/[id]` 仍读内存，见下文）。

### 运行时策略钩子与挂起 / 恢复

```
执行每个 tool call 前：
  decision = decide(toolName)
  if decision.action === "deny":
      trace(error, "策略拒绝：...")              // 不产生审批事件
      tool message = 策略拒绝原因
      continue
  if decision.action === "require_approval":
      approval = createApproval({ runId, tool, args, risk, reason })
      trace(approval_request, { approvalId, tool, args, risk, reason })
      SSE approval_required { approvalId, runId, tool, args, risk, reason }
      ok = await approval.promise                // 当前 run 挂起
      trace(approval_decision, { approvalId, decision: ok ? "approve" : "deny", tool })
      if !ok:
          trace(error, "已拒绝执行 <tool>")
          tool message = 拒绝原因
          continue
  callTool(...)                                  // allow 或批准后执行
```

- M4 的 `BLOCKED_TOOL_NAMES` 不再生效（保留为空数组兼容旧测试，运行时不再读取）：ops 工具重新进入 schema，但执行前由策略接管。
- 挂起只阻塞当前 run 的 `await`，不阻塞其他 run / 请求；SSE 断开后 run 仍挂起，等待 POST 决定或 5 分钟超时。
- 策略 deny / 用户拒绝只影响这一次工具调用：策略 deny 回填 `策略拒绝：<reason>`，用户拒绝回填 `已拒绝执行 <tool>`，模型可换方案；run 自身不因此直接失败。

### Trace 事件（M5 新增）

| 类型 | 含义 | 主要字段 |
|---|---|---|
| `approval_request` | 请求人工审批 | `tool`、`args`、`approvalId`、`risk`、`reason` |
| `approval_decision` | 审批结果 | `approvalId`、`decision`（`approve` / `deny`）、`tool` |

- 拒绝后额外记 `error`（“已拒绝执行 <tool>”）；策略直接 deny 记 `error`（“策略拒绝：<policy.reason>”），没有审批事件，拒绝结果会回填给模型。
- `approval_*` 事件同样进 `Run.events`，因此 `done.events`、`GET /api/runs/[id]` 回放与前端历史卡片都能看到审批过程。
- 字段沿用 M4 的 `id / runId / seq / type / ... / createdAt`，新增可选 `approvalId` / `risk` / `reason` / `decision`。

### SSE：`approval_required`（`POST /api/runs`）

流顺序：`run` → 多个 `step`，中途可能插入 `approval_required` → `done` / `error`。注意 `approval_request` / `approval_decision` 也会各作为一条 `step` 推送（便于回放），`approval_required` 是额外给前端弹框用的通知事件：

```
event: approval_required
data: {"approvalId":"ap_1","runId":"run_9","tool":"deploy","args":{"env":"prod","version":"v1.2.3"},"risk":"high","reason":"部署到生产需要人工确认"}
```

- 前端收到后弹审批框；`POST /api/approvals/[id]` 成功后关闭弹窗并继续读同一条流（不 abort）。
- `done` 的 `events` 带完整 `approval_request` / `approval_decision`，刷新 / 回放可还原审批过程。

### 审批 API（`app/api/approvals/[id]/route.ts`）

| 方法 / 路径 | 行为 |
|---|---|
| `POST /api/approvals/[id]` | body `{ decision: "approve" \| "deny" }` → resolve 对应审批，`200 { ok: true, approvalId, decision, status }`；审批不存在 404、已处理（含超时自动拒绝）409、decision 非法 400；需登录，30 次/分/IP |
| `GET /api/approvals/[id]` | 返回完整审批单（`status`：`pending` / `approved` / `denied`，以及 `tool` / `args` / `risk` / `reason` / `expiresAt` / `timedOut` 等）；不存在 404；需登录，60 次/分/IP |

- middleware matcher 增加 `/api/approvals/:path*`：未登录 API 401；`POST` 30 次/分/IP、`GET` 60 次/分/IP。
- `approvalId` 由服务端生成（`ap_N`），客户端不可伪造；一次审批只接受一次决定。

### 前端 `/runs`（M5 增量）

- 收到 `approval_required` → 弹窗显示 tool、risk badge、args JSON、reason；按钮“批准 / 拒绝”，提交中禁用。
- 决定成功后关闭弹窗、继续消费同一 SSE；404 / 409 给出明确提示。
- 历史回放把 `approval_request` / `approval_decision` 渲染成只读卡片；流中断 / 超时提示“审批已失效 / 连接中断”。

### M5 范围与限制

- **范围内**：策略引擎、审批状态与超时、runtime 策略钩子 + 挂起 / 恢复、审批 API 与 SSE、trace 审批事件、`/runs` 审批弹窗、QA 测试与 `scripts/qa-m5.sh`。
- **不在范围**：真实部署（ops 仍是 mock）、策略 UI 编辑、审批 / trace 持久化与多实例共享、按用户隔离、Skill 打包（持久化 / Skill 由 M6 实现，见下文）。
- **内存限制**：审批状态与 trace 都只在进程内，重启丢；已决定审批单保留 30 分钟 / 最多 200 条；多实例部署时 POST 必须落到持有审批的实例；审批没有按用户隔离（已登录用户均可决定）。M6 持久化。
- **策略默认放行未知工具**（fail-open，risk medium）；M6 接入不可信 server 时应改为默认 deny，并可考虑按参数判定。

## M6：Skill + 持久化

> M6 代码在当前版本，已合并；契约见 `13-M6-设计.md`，本节按当前实现描述。

M6 做两件事：把「prompt + tools + policy + examples」打包成可复用的 **Skill**（可保存 / 编辑 / 导出 / 运行）；把 Skill / Run / Trace / Approval 持久化到 Neon Postgres（复用 CodePilot 的 `DATABASE_URL`），解决 M4 / M5 内存状态重启即丢的问题。

### Prisma 模型（`prisma/schema.prisma`）

四个模型分别映射到 `Mcp*` 表（与 CodePilot 同库时靠前缀隔离；首个迁移 `init_mcp`）：

```prisma
model Skill {
  id          String   @id @default(cuid())
  name        String
  description String?
  prompt      String
  tools       Json     // [{ server, name }]
  policy      Json?    // { deny?: string[], requireApproval?: string[] }
  examples    Json?    // [{ input, output }]
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
  @@index([updatedAt])
  @@map("McpSkill")
}

model Run {
  id         String   @id @default(cuid())
  skillId    String?
  task       String
  serverIds  Json
  status     String   // running | done | error
  final      String?
  tokens     Int      @default(0)
  createdAt  DateTime @default(now())
  finishedAt DateTime?
  events     TraceEvent[]
  @@index([createdAt])
  @@index([skillId])
  @@map("McpRun")
}

model TraceEvent {
  id         String   @id @default(cuid())
  runId      String
  seq        Int
  type       String   // plan | tool_call | tool_result | error | final | approval_request | approval_decision
  tool       String?
  args       Json?
  result     Json?
  text       String?
  latencyMs  Int?
  tokens     Int?
  error      String?
  approvalId String?  // approval_request / approval_decision 关联的审批单
  risk       String?  // approval_request：low | medium | high
  reason     String?  // approval_request：策略理由
  decision   String?  // approval_decision：approve | deny
  createdAt  DateTime @default(now())
  run        Run      @relation(fields: [runId], references: [id], onDelete: Cascade)
  @@unique([runId, seq])
  @@index([runId])
  @@map("McpTraceEvent")
}

model Approval {
  id        String    @id @default(cuid())
  runId     String
  tool      String
  args      Json
  risk      String
  reason    String?
  status    String    // pending | approved | denied | expired
  decision  String?   // approve | deny
  timedOut  Boolean   @default(false)
  createdAt DateTime  @default(now())
  decidedAt DateTime?
  @@index([runId])
  @@index([status])
  @@map("McpApproval")
}
```

- 字段与 M4 / M5 的 TypeScript 类型一一对应；JSON 列（`tools` / `policy` / `examples` / `serverIds` / `args` / `result`）与 API / SSE 的字段形状一致（导出只在 Skill 字段外额外加 `version` / `exportedAt` 元信息）。
- `TraceEvent` 对 `Run` 有外键（`onDelete: Cascade`）与 `@@unique([runId, seq])`，保证事件顺序幂等；M5 的 `approvalId` / `risk` / `reason` / `decision` 也落列，回放可还原审批过程。
- `Run.skillId` 只存 id（不建外键），Skill 删除后历史 run 仍保留关联 id；`Approval.runId` 同样不建外键（审批单独立于 run 快照）。
- 迁移只包含本仓库的 4 张 `Mcp*` 表；与 CodePilot 共库时只跑 `prisma migrate deploy`，不要跑 `prisma migrate dev`（会因 CodePilot 的迁移历史判定 drift）。

### 持久化策略

- **live 仍走内存**：SSE 流、run 状态更新、审批 promise 仍在进程内完成（低延迟，M4 / M5 的 SSE / 审批契约不变）；DB 是持久层。
- **write-behind 队列**（`lib/db.ts`）：业务 API 是同步的（`createRun` / `appendEvent` / `finishRun`），不能 await DB；DB 写按 key（`run:<id>` / `approval:<id>`）串行排队，保证同一 run 的 create → finish 顺序。写失败只 `console.warn`，不影响 run 本身（内存仍可读）。
- **createRun**：后台 upsert 一行 `McpRun`（`status: running`）。
- **finishRun**：后台事务 upsert Run（终态 / final / finishedAt）+ `createMany(skipDuplicates)` 批量插入全部 TraceEvent + upsert 该 run 的审批快照；HTTP 层在 SSE `done` / `error` 前调用 `flushDbWrites()` 确保落库。
- **DB-first 读**：
  - `GET /api/runs` → `listRunSummariesPersisted()`：先 flush 全部写队列，再查 DB 最近 50 条（含 `_count.events`），把内存里刚创建、尚未落库的 run 合并到最前面；DB 失败回退内存。
  - `GET /api/runs/[id]` → `getRunPersisted()`：先 flush 该 run 的写队列，再查 DB（含 events），未命中回退内存。
- **ID 续号**：进程首次创建 run / 审批前，从 DB 里 `run_<n>` / `ap_<n>` 的最大值续上内存自增序号，防止重启后新 id 覆盖历史行。
- **Skill CRUD**：`lib/skills.ts` 直接读写 `McpSkill`，无内存缓存。
- **降级**：未配置 `DATABASE_URL` 时 `getDb()` 返回 null，所有持久化跳过（纯内存，M4 / M5 行为），Skill API 返回 503；DB 出错时持久化失败只记日志，run 仍可完成。

### Skill 运行时合并

`POST /api/runs` 的 body 增加可选 `skillId`；route 先 `getSkill(skillId)`（不存在 / 非法 → 400，未配置 DB → 503），把 Skill 引用的 server 并入 `serverIds`，再交给 runtime。runtime 在构建 system prompt / 工具 schema / 策略前使用：

```
system = 【Skill：name】+ description + skill.prompt + examples + 默认 system
servers = 请求 serverIds ∪ skillServerIds(skill)
tools   = 选中 server 的 ToolInfo，按 skillAllowsTool 过滤（空 tools = 不限制）
policy  = decideToolWithSkill(tool)：Skill deny > 内置 deny > Skill requireApproval > 内置规则
run.skillId = skill.id
```

- `skill.tools` 非空时是**白名单**：未列出的工具不进 schema；为空数组表示不限制（与 `skillAllowsTool` 一致）。
- `skill.policy` **只能收紧**：不能放宽内置 `deny`（写文件仍拒绝、`deploy` / `rollback` 仍要审批），也不改变 M5 的内置规则顺序。
- `examples` 会作为「参考示例」拼进 system prompt，不只影响 prompt 文本。
- SSE 的 `run` / `done` 事件带 `skillId`（`step` / `done.events` 的事件结构不变）。
- 运行时审批 / 挂起 / 恢复 / trace 事件与 M5 完全一致；`Run.skillId` 落库，历史摘要 / 回放可见。
- 不带 `skillId` 的 run 与 M5 行为相同。

### 审批持久化

| 时机 | 内存 | DB（`McpApproval`） |
|---|---|---|
| `createApproval` | 建 promise + 5 分钟定时器 | 后台 upsert `pending` |
| `resolveApproval`（人工） | resolve promise、置 approved / denied | 后台 upsert `status` / `decision` / `decidedAt` |
| 超时 | resolve false、置 denied + `timedOut` | 后台 upsert `denied` + `timedOut` |
| 进程启动 | — | 一次性把遗留 `pending` 全部标记 `expired` |
| 重启后查询 | ❌ 内存无审批单 | —（`GET /api/approvals/[id]` 仍读内存 → 404） |

- 持久化只用于**审计 / 排障**：挂起 / 恢复仍由内存 promise 驱动，DB 不参与等待；`GET /api/approvals/[id]` 没有改成 DB-first，所以重启后查不到历史审批单。
- 审批 id 从 DB 续号（`ensureApprovalStoreSeeded`），避免重启后用 `ap_1` 覆盖历史行；run id 同理（`ensureTraceStoreSeeded`）。

### 重启行为

| 状态 | 重启 Studio 后 |
|---|---|
| 已完成 run + trace | ✅ 从 DB 恢复（`GET /api/runs` / 回放 / 历史侧栏可用） |
| 运行中断的 run | ⚠️ DB 里可能留下 `status=running` 的 Run 行（无 events），重启后会出现在历史里；M6 不做启动清理，需要后续手动清理 / 标记失败 |
| 已决定审批 | ✅ 记录在 DB（审计），但 `GET /api/approvals/[id]` 读内存 → 404 |
| pending 审批 | ❌ 启动时标记 `expired`，不能恢复 / 决定；run 已中断，只能重跑 |
| Skill | ✅ 持久（CRUD 直接读写 DB） |

### 共享数据库注意事项（与 CodePilot 同库）

- M6 为不新增账号，**复用 CodePilot 的 Neon `DATABASE_URL`**（同库不同表）；所有表名带 `Mcp` 前缀（`McpSkill` / `McpRun` / `McpTraceEvent` / `McpApproval`），这是唯一隔离。
- 同一数据库共享 Prisma 的迁移历史表（`_prisma_migrations`）：**不要跑 `prisma migrate dev`**（会把 CodePilot 的迁移历史判成 drift），只跑 `prisma migrate deploy`；本仓库迁移目录只有 `init_mcp`。生产环境建议拆独立数据库（或至少独立 schema），避免两个项目的迁移 / 运维互相影响。
- `DATABASE_URL` 只写 `.env.local`（已被 `.gitignore` 忽略），不要提交 / 打印；`.env.example` 只有空值 + 注释；`prisma.config.ts` 用 dotenv 显式加载 `.env.local`（Prisma CLI 不会自动读 Next 的 env）。
- Neon pooler 上 `prisma migrate` 可能失败：改用去掉 `-pooler` 的直连 host 再跑迁移（直连串同样只写 `.env.local`）。
- 数据量与保留：DB 里 run / trace 不受 50 条内存上限约束（历史列表只取最近 50 条），后续需要分页 / 清理策略。

### M6 范围与限制

- **范围内**：Prisma schema + 迁移、`lib/db.ts`（client + 写队列 + flush）、Skill CRUD / 导出 API、`/skills` 页面、`/runs?skillId`、runtime Skill 合并、run / trace 持久化（createRun 行 + finish 事务 + DB-first 读）、approval 落库（审计）、middleware 保护 `/api/skills*`。
- **不在范围**：多租户 / 按用户隔离、Skill 版本历史 / 审计、Skill 市场 / 导入、run 取消、持久化分页、审批 DB-first 查询、中断 run 的启动清理、独立数据库拆分。
- **限制**：写库失败时降级为内存（run 可完成但历史可能丢）；pending 审批重启即失效；`GET /api/approvals/[id]` 仍读内存（重启 404）；中断 run 可能残留 `running` 行；与 CodePilot 共库；Skill 是硬删除（历史 run 的 `skillId` 可能悬空）；策略默认仍对未知工具 fail-open（M5 行为）。
- **构建 / 部署**：Next 16 构建前需要 `prisma generate`（`pnpm install` 的 `postinstall` 已自动跑；CI 未跑 postinstall 时先 `pnpm db:generate`）；Prisma 只用于 Node runtime，不参与 Edge middleware。

## 已知缺口 / 下一步

- **M4 / M5 已由 M6 缓解的部分**：已完成 run 的 trace、Skill 现在落 Postgres，重启后可查；审批决定也已落库留档（但暂无查询 API）；进程中断时可能留下 `running` 元数据行，且 `GET /api/approvals/[id]` 仍读内存（重启 404）。
- **M5 遗留**：策略只能改代码（无 UI，M6 通过 Skill policy 部分缓解）；ops 的 `deploy` / `rollback` 仍是 mock；未知工具仍 fail-open（risk medium）。
- **M6 新增限制**：与 CodePilot 共用 Neon 库（`Mcp*` 前缀隔离，生产应拆库）；Skill 无版本 / 审计、删除即硬删；写库失败时降级为内存；run / trace 全量保留但列表只取最近 50 条，暂无分页 / 清理；审批历史无查询 API；仍无按用户隔离。
- **限流是进程内固定窗口**：多实例部署不共享计数，重启即清零；生产需换 Redis / Upstash 等共享存储。
- **会话缓存是进程内状态**：`globalThis` 上按 server id 缓存，dev HMR 下可复用，但不跨实例；无状态 HTTP server 本身不保存 session，stdio 子进程随进程生命周期回收。
- **测试**：`tests/` 有 QA 的 `node:test` 用例（auth / rate-limit / registry / trace / runtime；M5 加 policy / approvals），`pnpm test` 通过；端到端冒烟由 `scripts/qa-smoke.sh`（Sprint 1）、`scripts/qa-m4.sh`（`pnpm qa:m4`，M4 14 项）与 `scripts/qa-m5.sh`（`pnpm qa:m5`，M5，当前版本）覆盖。
- **CodePilot 依赖**：codepilot 工具依赖独立应用在 3001 运行，且 `MCP_TOKEN` 必须与 Studio 一致，否则返回 401。
- **middleware 命名**：Next.js 16 起 middleware 文件约定更名为 proxy（当前 `middleware.ts` 仍向后兼容，会有 deprecation 提示）。
- **环境变量文件**：`.env*` 默认被忽略，`.env.example` 需要 `.gitignore` 中的 `!.env.example` 例外才能入库（PM 已加）；M4 新增 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL`，M6 新增 `DATABASE_URL`（Neon）示例（仅占位符 / 空值，真实值只放 `.env.local`）。
