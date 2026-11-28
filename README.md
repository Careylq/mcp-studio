# MCP Studio

让 Agent 安全地使用 MCP 工具的工作台：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包。

## 当前进度

| 里程碑 | 状态 | 交付 |
|---|---|---|
| M1 | ✅ 完成 | demo MCP server（echo / add，Streamable HTTP）+ HTTP smoke 客户端 |
| M2 | ✅ 完成 | 统一 MCP client（HTTP + stdio）+ server registry + `/studio` 工具检查器（schema → 表单 → 调用） |
| M3 | ✅ 完成 | ops（status / deploy / rollback）、CodePilot（search_code / read_file）、filesystem（stdio）接入 registry，共 4 个 server |
| Sprint 1 鉴权 | ✅ 已合并 | Studio 访问码（ACCESS_CODE + `ms_auth` cookie）、API 限流、CodePilot `MCP_TOKEN`；PM review 后提交 |
| Sprint 1 会话复用 | ✅ 已合并 | MCP Client / stdio 子进程按 server 复用（idle 5 分钟回收），HTTP 调用透传 `MCP_TOKEN`；PM review 后提交 |
| M4 trace | 计划 | 记录 / 回放 Agent 的工具调用 |
| M5 策略 / 审批 | 计划 | 危险工具（deploy / rollback）审批流与策略 |

> M3 = 4 个 MCP server + 注册表 + 工具检查器可用。鉴权、限流、会话复用已在**Sprint 1 已合并**（`git status` 可见），以本文件与 [docs/architecture.md](docs/architecture.md) 描述的现状为准；合并提交前不要当作已发布能力。

## MCP servers

| id | 名称 | 传输 | 端点 / 启动方式 | 工具 |
|---|---|---|---|---|
| `demo` | Demo | Streamable HTTP | `http://localhost:3000/api/mcp/demo` | `echo`、`add` |
| `ops` | Ops（危险工具，mock） | Streamable HTTP | `http://localhost:3000/api/mcp/ops` | `status`、`deploy`、`rollback` |
| `codepilot` | CodePilot（代码检索） | Streamable HTTP | `http://localhost:3001/api/mcp`（独立应用） | `search_code`、`read_file` |
| `filesystem` | Filesystem（sandbox） | stdio | `npx @modelcontextprotocol/server-filesystem ./sandbox` | `read_file`、`read_text_file`、`write_file`、`list_directory` 等 |

- `demo` / `ops` 由 Studio 自己提供；`codepilot` 需要单独启动 CodePilot 应用；`filesystem` 由 Studio 以 stdio 子进程方式拉起，根目录限定在 `./sandbox`。
- server 注册表在 [`lib/mcp/registry.ts`](lib/mcp/registry.ts)，端点可用 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` 覆盖。

## 端口

| 服务 | 端口 | 说明 |
|---|---|---|
| Studio | 3000 | 本仓库（Next.js 16）；`pnpm dev` |
| CodePilot | 3001 | 独立应用，需在另一个仓库 / 终端启动；不启动时 `/studio` 的 codepilot 工具会报错 |

## 认证（Sprint 1 已合并）

- **Studio**：`ACCESS_CODE` 由服务端读取；登录接口 `POST /api/login` 收 `{ code }`，校验通过后下发 httpOnly cookie（`ms_auth`，值为 `SHA-256(ACCESS_CODE)`）。middleware 保护 `/`、`/studio`、`/api/mcp/servers/*`：页面未登录 307 跳转 `/login?next=...`，API 未登录返回 401 JSON。
- **限流**：middleware 内 `/api/mcp/servers` 60 次/分/IP，`/api/mcp/servers/*/call` 20 次/分/IP（进程内固定窗口，多实例需换共享存储）。
- **CodePilot / Ops**：设置 `MCP_TOKEN` 后，CodePilot 的 `/api/mcp` 和 Studio 的 `/api/mcp/ops`（危险工具路由，不在 middleware matcher 内）都要求 `Authorization: Bearer <MCP_TOKEN>`；Studio 的 MCP client 会用同一个 `MCP_TOKEN` 自动带上该头。
- **开发回退**：`ACCESS_CODE` 未设置时本地放行并打印警告；`MCP_TOKEN` 未设置时 CodePilot / Ops 放行。生产环境必须设置两者。
- **本地联调**：`.env.example` 已给出两份 token 的位置；Studio 与 CodePilot 的 `.env.local` 中 `MCP_TOKEN` 必须一致。已用本地 dev 环境验证：`/studio` 无 cookie → 307 到 `/login`；`/api/mcp/servers` 无 cookie → 401；`POST /api/login {code}` 正确 → 200 + `set-cookie: ms_auth`；`/api/mcp/ops` 无 Bearer → 401、带 Bearer → 200。

`pnpm warmup` 会根据 `ACCESS_CODE` 自动先登录，再检查注册表与工具列表。

## 快速开始

```bash
pnpm install

# 可选：配置本地环境变量（不配置 ACCESS_CODE 时开发模式放行）
cp .env.example .env.local

pnpm dev                     # Studio → http://localhost:3000

# 另开终端：启动 CodePilot（独立应用，:3001）
# 再开终端跑检查：
pnpm mcp:smoke               # demo server 冒烟
pnpm mcp:stdio               # filesystem stdio 冒烟
pnpm warmup                  # servers / demo / codepilot 可用性 + 耗时
```

> `pnpm warmup` 会自动加载 `.env` / `.env.local`（shell 显式导出优先）；其他 `scripts/*.ts`（smoke）不会自动加载，需先导出：
> `set -a; source .env.local; set +a; pnpm mcp:smoke`

## 命令

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 启动 Studio（3000） |
| `pnpm mcp:smoke` | Streamable HTTP 冒烟：连接 `/api/mcp/demo`，`listTools` + `add(2,3)` |
| `pnpm mcp:stdio` | stdio 冒烟：拉起 filesystem server，读取 `sandbox/hello.md` |
| `pnpm warmup` | 检查 `/api/mcp/servers`、demo / codepilot 工具列表并打印耗时；设置 `ACCESS_CODE` 时先登录；任一失败退出非 0 |
| `pnpm test` | `node:test` + `tsx`（`tests/*.test.ts`，auth / rate-limit / registry 单元测试） |

`pnpm warmup` 需要 Studio 在 3000 运行；codepilot 检查需要 CodePilot 在 3001 运行。地址可用 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` 覆盖。

## 目录

```
middleware.ts                         访问守卫（ACCESS_CODE cookie）+ 限流（Sprint 1）
lib/auth.ts                           ACCESS_CODE → SHA-256 cookie 工具
lib/rate-limit.ts                     进程内固定窗口限流
app/api/login/route.ts                登录 API（POST { code }）
app/login/page.tsx                    登录页
app/api/mcp/demo/route.ts             demo MCP server（echo / add）
app/api/mcp/ops/route.ts              ops MCP server（status / deploy / rollback）
app/api/mcp/servers/route.ts          server 列表 API（受 middleware 保护）
app/api/mcp/servers/[id]/tools/route.ts   工具发现 API
app/api/mcp/servers/[id]/call/route.ts    工具调用 API
app/studio/page.tsx                   工具检查器 UI（M2，受 middleware 保护）
lib/mcp/client.ts                     MCP 工具调用门面（listTools / callTool）
lib/mcp/session.ts                    MCP Client 会话复用（idle 5min + MCP_TOKEN 透传）
lib/mcp/registry.ts                   server 注册表（4 个）
lib/mcp/types.ts                      ServerConfig / ToolInfo / CallResult
scripts/mcp-smoke.ts                  HTTP 冒烟
scripts/mcp-stdio-smoke.ts            stdio 冒烟
scripts/session-smoke.ts              会话复用冒烟（同一 Client / 子进程复用）
scripts/warmup.ts                     环境预热 / 可用性检查
tests/                                node:test 单元测试（auth / rate-limit / registry）
docs/architecture.md                  架构说明
```

## 为什么不是“又一个 Inspector”

Inspector 解决“看/调单个 server”；MCP Studio 解决“Agent 安全地、可审计地长期使用工具”：**策略 + 审批 + trace + Skill 打包**，并把 CodePilot 包成 MCP server 做联动。M3 阶段工具检查器已可用，策略 / 审批 / trace 在后续里程碑补齐。
