# MCP Studio 架构（M3 + Sprint 1）

## 目标

让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包。

## 当前状态：M1 → M3，Sprint 1 鉴权 / 会话复用

| 阶段 | 状态 | 交付 |
|---|---|---|
| M1 | ✅ 已提交 | demo MCP server（echo / add，Streamable HTTP）+ HTTP smoke 客户端 |
| M2 | ✅ 已提交 | 统一 MCP client（HTTP + stdio）+ server registry + `/studio` 工具检查器（schema → 表单 → 调用） |
| M3 | ✅ 已提交 | ops（status / deploy / rollback）、CodePilot（search_code / read_file）、filesystem（stdio）接入 registry，共 4 个 server |
| Sprint 1 鉴权 / 限流 | ✅ 已合并 | `middleware.ts`、`lib/auth.ts`、`lib/rate-limit.ts`、`app/api/login/route.ts`、`app/login/page.tsx`、CodePilot `MCP_TOKEN` 校验、`/api/mcp/ops` 路由级 Bearer 校验 |
| Sprint 1 会话复用 | ✅ 已合并 | `lib/mcp/session.ts` 按 server 复用 Client / stdio 子进程，`MCP_TOKEN` 透传；`scripts/session-smoke.ts` 验证 |

> Sprint 1 已合并；M1–M3 为已提交基线。

## 总览

```
浏览器 / Agent
      │  fetch（cookie: ms_auth）
      ▼
/studio（Next.js 16，:3000，App Router）
      │  middleware.ts：ACCESS_CODE 校验 + 每 IP 限流
      ▼
/app/api/mcp/servers/*（Route Handlers，受保护 API）
      │  lib/mcp/client.ts（listTools / callTool）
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

## 模块

| 模块 | 文件 | 职责 |
|---|---|---|
| 访问守卫 + 限流 | `middleware.ts` | 配置 `ACCESS_CODE` 后校验 `ms_auth` cookie（SHA-256 + 近似常量时间比较）；页面未登录 307 到 `/login?next=...`，API 401 JSON；`/api/mcp/servers` 60 次/分/IP、`/api/mcp/servers/*/call` 20 次/分/IP；未配置 `ACCESS_CODE` 时放行并打印一次警告 |
| 认证工具 | `lib/auth.ts` | `AUTH_COOKIE = "ms_auth"`、7 天有效期、`accessToken()`（SHA-256 hex）、`safeEqual()`（不提前返回的比较） |
| 限流器 | `lib/rate-limit.ts` | 进程内固定窗口计数（默认 60s），`checkRateLimit()` / `resetRateLimits()`，定期清理过期桶 |
| 登录 API | `app/api/login/route.ts` | `POST { code }`；未配置 `ACCESS_CODE` 时直接 `{ ok: true }`；口令错误 401；成功写 httpOnly `ms_auth`（生产 `Secure`） |
| 登录页 | `app/login/page.tsx` | 口令表单 → `POST /api/login` → 回跳 `next`（仅允许站内相对路径） |
| MCP 调用门面 | `lib/mcp/client.ts` | `listTools()` / `callTool()`；复用 session；60s 超时；连接类 / 鉴权类错误会丢弃缓存以便下次重连；`callTool` 返回 `CallResult` 不抛错 |
| 会话管理 | `lib/mcp/session.ts` | 按 server id 缓存 `Client`；懒连接 + 并发首连合并；配置指纹变化时重建；idle 5 分钟回收（timer `unref`）；`closeSession()` / `closeAll()`；缓存挂在 `globalThis` 上以抵抗 dev HMR；HTTP transport 注入 `MCP_TOKEN` |
| server 注册表 | `lib/mcp/registry.ts` | 4 个 server 配置；读取 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` |
| 类型 | `lib/mcp/types.ts` | `ServerConfig`（http / stdio 判别联合）、`ToolInfo`、`CallResult` |
| server 列表 API | `app/api/mcp/servers/route.ts` | GET → `[{ id, name, transport }]`（不建 MCP 连接） |
| 工具发现 API | `app/api/mcp/servers/[id]/tools/route.ts` | GET → `listTools()`；404（server 不存在）/ 500（连接或发现失败） |
| 工具调用 API | `app/api/mcp/servers/[id]/call/route.ts` | POST `{ name, args }` → `callTool()`，返回 `{ ok, content?, error?, latencyMs }` |
| demo MCP server | `app/api/mcp/demo/route.ts` | 暴露 `echo(text)`、`add(a, b)`；每请求新建无状态 server + transport |
| ops MCP server | `app/api/mcp/ops/route.ts` | 暴露 `status`、`deploy(env, version)`、`rollback(env, version)`；**mock，无真实部署**；设置 `MCP_TOKEN` 时路由内校验 Bearer（本路由不在 middleware matcher 内） |
| 工具检查器 | `app/studio/page.tsx` | 拉取 server / tool schema，按 string / number / boolean / enum / array / object 渲染表单，调用并展示结果 + 耗时 |
| 首页 | `app/page.tsx` | 项目状态与入口（注意：文案仍停留在 W1，尚未随 M3 更新） |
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
| Studio 页面 / API | `ACCESS_CODE` | `POST /api/login { code }` 校验后下发 httpOnly cookie `ms_auth`（值为 `SHA-256(ACCESS_CODE)`，7 天）；middleware 保护 `/`、`/studio`、`/api/mcp/servers/*`：页面 307 到 `/login`，API 401 JSON |
| 限流 | — | `/api/mcp/servers` 60 次/分/IP；`/api/mcp/servers/*/call` 20 次/分/IP；超限 429 + `Retry-After` |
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

## 已知缺口 / 下一步

- **M4 trace**：没有调用记录 / 回放 / 耗时聚合；`latencyMs` 只在单次响应中返回。
- **M5 策略 / 审批**：ops 的 `deploy` / `rollback` 直接执行 mock，没有策略或审批拦截。
- **限流是进程内固定窗口**：多实例部署不共享计数，重启即清零；生产需换 Redis / Upstash 等共享存储。
- **会话缓存是进程内状态**：`globalThis` 上按 server id 缓存，dev HMR 下可复用，但不跨实例；无状态 HTTP server 本身不保存 session，stdio 子进程随进程生命周期回收。
- **测试**：`tests/` 已有 QA 的 `node:test` 用例（auth / rate-limit / registry），`pnpm test` 通过；端到端 curl 冒烟由 QA 的 `scripts/qa-smoke.sh` 覆盖（进行中）。
- **CodePilot 依赖**：codepilot 工具依赖独立应用在 3001 运行，且 `MCP_TOKEN` 必须与 Studio 一致，否则返回 401。
- **middleware 命名**：Next.js 16 起 middleware 文件约定更名为 proxy（当前 `middleware.ts` 仍向后兼容，会有 deprecation 提示）。
- **首页文案**：`app/page.tsx` 仍写 W1 状态，未随 M3/Sprint 1 更新（不在本次文档改动范围）。
- **环境变量文件**：`.env*` 默认被忽略，`.env.example` 需要 `.gitignore` 中的 `!.env.example` 例外才能入库（PM 已加）。
