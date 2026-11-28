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
| M4 Agent Runtime + trace | ✅ 已合并 | `lib/trace.ts` 内存 trace + `lib/agent/*` 模型驱动循环 + `/api/runs`（SSE / 历史 / 回放）+ `/runs` timeline 页面 |
| M5 策略 / 审批 | ✅ 已合并 | `lib/policy.ts` 策略引擎 + `lib/approvals.ts` 审批状态 + runtime 挂起/恢复 + `/api/approvals/[id]` + `/runs` 审批弹窗 |

> M3 = 4 个 MCP server + 注册表 + 工具检查器可用。鉴权、限流、会话复用已在**Sprint 1 已合并**（`git status` 可见），以本文件与 [docs/architecture.md](docs/architecture.md) 描述的现状为准；合并提交前不要当作已发布能力。
>
> M4（Agent Runtime + trace）已合并；下文描述以当前代码为准。
>
> **M5（策略 / 审批）还已合并**，PM review 通过前不要当作已发布能力；下文 M5 一节描述当前实现契约。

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
- **M4 `/runs` / `/api/runs`**：`/runs` 页面与 `/api/runs/*` 都受 middleware 保护（页面 307 到 `/login?next=...`，API 401 JSON）；POST 发起 run 限流 10 次/分/IP，GET 列表 / 回放 60 次/分/IP。详见下文 M4 一节。

`pnpm warmup` 会根据 `ACCESS_CODE` 自动先登录，再检查注册表与工具列表。

## M4：Agent Runtime + trace

Studio 不再“手动点工具”：`/runs` 里输入任务、选 server，Agent 自己选工具 → 执行 → 观察 → 重试，并把每一步留成可回放的 trace。

- **页面 `/runs`**：任务输入框、server 多选（默认 `codepilot` + `demo`）、Run 按钮；timeline 按 `seq` 渲染 `plan` / `tool_call` / `tool_result` / `error` / `final`；右侧历史 run 列表点击回放；顶部显示 `running` / `done` / `error`。首页与 `/studio` 都有入口链接；未登录访问 `/runs` 由 middleware 307 到 `/login?next=/runs`。
- **运行时**（`lib/agent/runtime.ts`）：`system + user(task)` → 模型返回 `tool_calls` → 复用 MCP session 执行 → 结果回填 → 继续，直到 `final`；最多 **6 步**。工具失败记 `error` trace 并回填错误（传输层错误回填 `{ ok: false, error }`，MCP 工具级错误回填错误文本），模型可自行重试。
- **模型**（`lib/agent/model.ts`）：OpenAI 兼容 Chat Completions；`OPENAI_API_KEY` / `OPENAI_BASE_URL`（默认 `https://api.deepseek.com/v1`）/ `MODEL`（默认 `deepseek-chat`）。未配置 key 时 `/runs` 会明确报错，其他功能不受影响。
- **安全边界**：默认 server 为 `codepilot` + `demo`，`filesystem` 可选；**M4 不向模型暴露 ops 的 `deploy` / `rollback`**（危险工具留给 M5 审批）。M4 不做策略 / 审批；M5 起改为策略 + 审批接管（见下节）。
- **限制**：trace 是进程内内存（`globalThis.__mcpStudioRuns__`，最多 50 条），**重启即丢**；工具结果在 trace 里截断到 8000 字符、回填模型截断到 12000 字符；持久化到 Postgres 在 M6。

### Run API

| 方法 / 路径 | 说明 |
|---|---|
| `POST /api/runs` | 请求 `{ task, serverIds? }`（`task` 1–2000 字符，`serverIds` 不存在 → 400），返回 `text/event-stream`：`run` → 多个 `step` → `done` / `error`。需登录；middleware 限流 10 次/分/IP |
| `GET /api/runs` | 历史摘要 `{ runs: [{ id, task, status, tokens, createdAt, eventCount }] }`；需登录，60 次/分/IP |
| `GET /api/runs/[id]` | 完整 `Run`（含 `events`），用于回放；不存在 404；需登录，60 次/分/IP |

SSE 契约：

```
event: run
data: {"runId":"run_1","task":"...","status":"running"}

event: step
data: {"id":"evt_1","runId":"run_1","seq":1,"type":"plan","text":"...","createdAt":"..."}

event: step
data: {"id":"evt_2","runId":"run_1","seq":2,"type":"tool_call","tool":"search_code","args":{"query":"readFileTool"}}

event: step
data: {"id":"evt_3","runId":"run_1","seq":3,"type":"tool_result","tool":"search_code","result":"...","latencyMs":123}

event: step
data: {"id":"evt_N","runId":"run_1","seq":6,"type":"final","text":"...","tokens":123,"createdAt":"..."}

event: done
data: {"id":"run_1","status":"done","final":"...","tokens":123,"events":[...]}
```

trace 事件类型（`lib/trace.ts`）：

| 类型 | 含义 | 主要字段 |
|---|---|---|
| `plan` | 模型的计划 / 思考 | `text` |
| `tool_call` | 调用工具 | `tool`、`args` |
| `tool_result` | 工具返回 | `tool`、`result`、`latencyMs` |
| `error` | 工具 / 模型错误 | `error`、`tool?` |
| `final` | 最终回答 | `text`、`tokens?` |

事件字段：`id / runId / seq / type / tool? / args? / result? / text? / latencyMs? / tokens? / error? / createdAt`；`Run` 字段：`id / task / serverIds / status / events / final? / tokens / createdAt / finishedAt?`。

## M5：策略 / 审批

M5 在 M4 的“Agent 自动调工具”前加了两道闸：**策略引擎**决定 `allow` / `deny` / `require_approval`；**审批流**让 `deploy` / `rollback` 这类高危工具挂起，等人点“批准”后才真正执行，并把审批过程写进 trace。

> ⚠️ M5 代码在**当前版本**中，已合并；PM review 通过前不要当作已发布能力。

### 策略模型（`lib/policy.ts`）

```ts
type PolicyAction = "allow" | "deny" | "require_approval";
type RiskLevel = "low" | "medium" | "high";

type PolicyDecision = {
  action: PolicyAction;
  risk: RiskLevel;
  reason: string;
};
```

默认规则按顺序匹配，**先命中先返回**：

| 工具 | 动作 | 风险 | 理由 |
|---|---|---|---|
| `write_file` / `edit_file` / `create_directory` / `move_file` / `copy_file` | **deny** | high | 写文件，M5 不开放 |
| `deploy` / `rollback` | **require_approval** | high | 上线 / 回滚，必须人工确认 |
| 其他（`search_code` / `read_file` / `echo` / `add` / `status` / list 类） | **allow** | low / medium | 只读或安全 |

- 只按**工具名**判定（不看参数）；规则集中在 `lib/policy.ts`，M5 先代码配置，后续可做 UI 编辑。
- 未命中任何规则的**未知工具默认 allow**（risk medium），避免第三方 server 的新工具全部不可用；M6 接入不可信 server 时应收紧为默认 deny（fail-closed）。
- M4 的 `BLOCKED_TOOL_NAMES` 不再生效（保留为空数组兼容旧测试，运行时不再读取）：`deploy` / `rollback` 重新进入 Agent 的可选工具列表，但执行前必须过策略 / 审批。

### 审批流程

```
runtime 要调 deploy
  → policy.decide("deploy") = require_approval
  → trace approval_request
  → SSE 推 event: approval_required { approvalId, runId, tool, args, risk, reason }
  → run 挂起（await approval.promise）
  → /runs 弹窗 → POST /api/approvals/[id] { decision: "approve" | "deny" }
  → resolve promise
  → approve：执行工具，继续 trace；deny：不执行，trace approval_decision(deny) + error，拒绝结果回填给模型（“已拒绝执行 <tool>”）
```

- **超时**：5 分钟未决定 → 自动 deny（按拒绝处理）。
- **客户端断开**：SSE 停推，但 run 仍挂起，直到有人 POST 决定或超时；不阻塞其他 run。
- **并发**：审批按 `approvalId` 隔离（进程内 Map），多个 run 可同时等待各自的审批。

### 审批 API

| 方法 / 路径 | 说明 |
|---|---|
| `POST /api/approvals/[id]` | 请求 `{ decision: "approve" \| "deny" }`；返回 `{ ok: true, approvalId, decision, status }`；审批不存在 → 404，已处理（含超时自动拒绝）→ 409，decision 非法 → 400；需登录；middleware 限流 30 次/分/IP |
| `GET /api/approvals/[id]` | 返回完整审批单（`status`：`pending` / `approved` / `denied`，以及 `tool` / `args` / `risk` / `reason` / `expiresAt` / `timedOut` 等），供查询 / 排障；不存在 → 404；需登录，60 次/分/IP |

### SSE：`approval_required`

`POST /api/runs` 的 SSE 在 `step` 之外新增一个通知事件（`run` / `step` / `done` / `error` 契约不变；`approval_request` / `approval_decision` 仍各是一条 `step`，另推 `approval_required` 给前端弹框）：

```
event: approval_required
data: {"approvalId":"ap_1","runId":"run_9","tool":"deploy","args":{"env":"prod","version":"v1.2.3"},"risk":"high","reason":"部署到生产需要人工确认"}
```

`done` 的 `events` 里包含 `approval_request` / `approval_decision`，刷新后回放 / 历史 run 同样能看到审批过程。

### 新增 trace 事件（`lib/trace.ts`）

| 类型 | 含义 | 主要字段 |
|---|---|---|
| `approval_request` | 请求人工审批 | `tool`、`args`、`approvalId`、`risk`、`reason` |
| `approval_decision` | 审批结果 | `approvalId`、`decision`（`approve` / `deny`）、`tool` |

- 拒绝后额外记一条 `error`（“已拒绝执行 <tool>”）并把该结果回填模型；策略直接 `deny` 时同样记 `error`（“策略拒绝：<policy.reason>”），**不产生审批事件**。
- 事件字段与 M4 相同（`id / runId / seq / type / … / createdAt`），M5 额外带 `approvalId?` / `risk?` / `reason?` / `decision?`。

### 限制

- **审批状态在内存**：`globalThis.__mcpStudioApprovals__` 上的 Map（dev HMR 不丢），但**进程重启即丢**；已决定的审批单保留 30 分钟、进程内最多 200 条，超出后从最早的开始淘汰；持久化到 Postgres 在 M6。
- 不跨实例共享：多实例部署时，POST 决定必须落到持有该审批的实例，否则 404 / 一直 pending；M5 只保证单实例。
- 超时默认 5 分钟，可用 `APPROVAL_TIMEOUT_MS` 环境变量覆盖（仅供 QA / 单元测试缩短等待，生产不要设置）。
- `/runs` 页面刷新会丢失当前 SSE 流，pending 审批不会自动恢复弹窗（状态可 `GET` 查询）；SSE 断开后审批仍可通过 API 决定，否则 5 分钟后超时 deny。

## 快速开始

```bash
pnpm install

# 可选：配置本地环境变量（不配置 ACCESS_CODE 时开发模式放行）
# 跑 /runs 还需要 OPENAI_API_KEY（以及可选的 OPENAI_BASE_URL / MODEL）
cp .env.example .env.local

pnpm dev                     # Studio → http://localhost:3000

# 浏览器：/login 登录 → /studio 工具检查器；/runs 跑 Agent 任务看 trace

# 另开终端：启动 CodePilot（独立应用，:3001）
# 再开终端跑检查：
pnpm mcp:smoke               # demo server 冒烟
pnpm mcp:stdio               # filesystem stdio 冒烟
pnpm warmup                  # servers / demo / codepilot 可用性 + 耗时
pnpm qa:m4                   # M4 端到端 smoke（需 Studio + CodePilot + 模型可用）
pnpm qa:m5                   # M5 策略 / 审批端到端 smoke（需 Studio + 模型可用）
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
| `pnpm test` | `node:test` + `tsx`（`tests/*.test.ts`：auth / rate-limit / registry / trace / runtime；M5 加 policy / approvals） |
| `pnpm qa:m4` | M4 端到端 smoke（`scripts/qa-m4.sh`，14 项检查）：登录 → `POST /api/runs` 跑一个 codepilot 任务 → 校验 SSE trace（plan / tool_call / tool_result / final）→ `GET /api/runs/[id]` 回放 → 未登录 401 / `/runs` 307；需 Studio、CodePilot 与模型可用 |
| `pnpm qa:m5` | M5 端到端 smoke（`scripts/qa-m5.sh`，当前版本）：登录 → `deploy` 任务收到 `approval_required` → 批准后继续 → 拒绝后不执行 → `write_file` 被策略 deny（无审批）→ 未登录 401 / 未知审批 404；需 Studio 与模型可用 |

`pnpm warmup` 需要 Studio 在 3000 运行；codepilot 检查需要 CodePilot 在 3001 运行。地址可用 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` 覆盖。

## 目录

```
middleware.ts                         访问守卫（ACCESS_CODE cookie）+ 限流（Sprint 1；M4 加 /runs 与 /api/runs；M5 加 /api/approvals）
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
app/runs/page.tsx                     /runs Agent 控制台 + trace timeline（M4）；M5 审批弹窗 / 审批卡片
lib/policy.ts                         工具策略引擎：allow / deny / require_approval + risk / reason（M5）
lib/approvals.ts                      审批状态（globalThis Map + promise，5 分钟超时 deny）（M5）
lib/trace.ts                          Run / TraceEvent 类型 + 内存 trace 存储，最多 50 条（M4；M5 加 approval 事件）
lib/agent/model.ts                    OpenAI 兼容模型调用 + MCP 工具 → function schema（M4）
lib/agent/runtime.ts                  Agent 循环：plan → 策略 → tool_call → tool_result → final，最多 6 步（M4；M5 加审批挂起 / 恢复）
app/api/runs/route.ts                 POST /api/runs（SSE，M5 加 approval_required）+ GET /api/runs 历史（M4）
app/api/runs/[id]/route.ts            GET /api/runs/[id] 完整 trace（M4）
app/api/approvals/[id]/route.ts       POST 审批决定 / GET 审批状态（M5）
lib/mcp/client.ts                     MCP 工具调用门面（listTools / callTool）
lib/mcp/session.ts                    MCP Client 会话复用（idle 5min + MCP_TOKEN 透传）
lib/mcp/registry.ts                   server 注册表（4 个）
lib/mcp/types.ts                      ServerConfig / ToolInfo / CallResult
scripts/mcp-smoke.ts                  HTTP 冒烟
scripts/mcp-stdio-smoke.ts            stdio 冒烟
scripts/session-smoke.ts              会话复用冒烟（同一 Client / 子进程复用）
scripts/warmup.ts                     环境预热 / 可用性检查
scripts/qa-m4.sh                      M4 端到端 smoke（QA）
scripts/qa-m5.sh                      M5 策略 / 审批端到端 smoke（QA，当前版本）
tests/                                node:test 单元测试（auth / rate-limit / registry；M4 加 trace / runtime；M5 加 policy / approvals）
docs/architecture.md                  架构说明
```

## 为什么不是“又一个 Inspector”

Inspector 解决“看/调单个 server”；MCP Studio 解决“Agent 安全地、可审计地长期使用工具”：**策略 + 审批 + trace + Skill 打包**，并把 CodePilot 包成 MCP server 做联动。M3 阶段工具检查器已可用；M4 加入 Agent Runtime + trace；M5加入策略 + 审批，Skill 打包留给后续。
