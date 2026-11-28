# MCP Studio

让 Agent 安全地使用 MCP 工具的工作台：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包 → 评测 / 观测。

## Live Demo

| 服务 | URL |
|---|---|
| MCP Studio | https://mcp-studio-omega.vercel.app |
| CodePilot（MCP server） | https://codepilot-nu.vercel.app |

> 访问码不公开（见简历 / 私信）。线上为 Vercel Hobby：函数 60s、无 filesystem stdio；演示用短任务。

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
| M6 Skill 打包 + 持久化 | ✅ 已合并 | `prisma/schema.prisma` + `lib/db.ts` 把 Skill / Run / Trace / Approval 持久化到 Neon Postgres；`lib/skills.ts` + `/api/skills*` CRUD / 导出；`/skills` 页面；runtime 合并 Skill prompt / tools / policy；`/runs?skillId` |
| M7 评测 + 观测 | ✅ 已合并 | `eval/tool-use.json`（20 条）+ `lib/eval.ts` 指标 + `scripts/eval-tool-use.ts`（`pnpm eval:tool-use`）+ `GET /api/observability` + `/observability` 面板 |
| M8 部署 + 讲述 | ✅ 已部署 | Vercel: https://mcp-studio-omega.vercel.app；20 分钟稿 / 90 秒脚本在 vault |

> M3 = 4 个 MCP server + 注册表 + 工具检查器可用。鉴权、限流、会话复用已在 **Sprint 1 已合并**，以本文件与 [docs/architecture.md](docs/architecture.md) 描述的现状为准。
>
> M4（Agent Runtime + trace）、M5（策略 / 审批）、M6（Skill 打包 + 持久化）均已合并；下文各节描述当前实现契约。
>
> **M7（Tool-use 评测 + 观测）已合并。** 20 条评测：选择 / 参数 / 成功 20/20，审批 2/2，P95 4.9s。

## MCP servers

| id | 名称 | 传输 | 端点 / 启动方式 | 工具 |
|---|---|---|---|---|
| `demo` | Demo | Streamable HTTP | `http://localhost:3000/api/mcp/demo` | `echo`、`add` |
| `ops` | Ops（危险工具，mock） | Streamable HTTP | `http://localhost:3000/api/mcp/ops` | `status`、`deploy`、`rollback` |
| `codepilot` | CodePilot（代码检索） | Streamable HTTP | `http://localhost:3001/api/mcp`（独立应用） | `search_code`、`read_file` |
| `filesystem` | Filesystem（sandbox） | stdio | `npx @modelcontextprotocol/server-filesystem ./sandbox` | `read_file`、`read_text_file`、`write_file`、`list_directory` 等 |

- `demo` / `ops` 由 Studio 自己提供；`codepilot` 需要单独启动 CodePilot 应用；`filesystem` 由 Studio 以 stdio 子进程方式拉起，根目录限定在 `./sandbox`。
- **Vercel 上 `filesystem` 自动禁用**（无子进程），线上只有 demo / ops / codepilot 三个 server。
- server 注册表在 [`lib/mcp/registry.ts`](lib/mcp/registry.ts)，端点可用 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` 覆盖。

## 端口

| 服务 | 端口 | 说明 |
|---|---|---|
| Studio | 3000 | 本仓库（Next.js 16）；`pnpm dev` |
| CodePilot | 3001 | 独立应用，需在另一个仓库 / 终端启动；不启动时 `/studio` 的 codepilot 工具会报错 |

## 认证（Sprint 1 已合并）

- **Studio**：`ACCESS_CODE` 由服务端读取；登录接口 `POST /api/login` 收 `{ code }`，校验通过后下发 httpOnly cookie（`ms_auth`，值为 `SHA-256(ACCESS_CODE)`）。middleware 保护 `/`、`/studio`、`/api/mcp/servers/*`、`/runs`、`/api/runs/*`、`/api/approvals/*`，M6 的 `/skills`、`/api/skills/*`，以及 M7 的 `/observability`、`/api/observability`：页面未登录 307 跳转 `/login?next=...`，API 未登录返回 401 JSON。
- **限流**：middleware 内 `/api/mcp/servers` 60 次/分/IP，`/api/mcp/servers/*/call` 20 次/分/IP；`POST /api/runs` 10 次/分/IP；`/api/observability`（M7）GET 60 次/分/IP（进程内固定窗口，多实例需换共享存储）。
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
- **限制**：M4 的 trace 是进程内内存（`globalThis.__mcpStudioRuns__`，最多 50 条），**重启即丢**；工具结果在 trace 里截断到 8000 字符、回填模型截断到 12000 字符。M6 起已完成 run 会快照到 Postgres（见 M6 一节）。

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

> ⚠️ M5 代码在**当前版本**中，已合并；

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

- **审批状态在内存**：`globalThis.__mcpStudioApprovals__` 上的 Map（dev HMR 不丢），但**进程重启即丢**；已决定的审批单保留 30 分钟、进程内最多 200 条，超出后从最早的开始淘汰。M6 起审批单会持久化到 Postgres（pending → approved / denied / expired，见 M6 一节）。
- 不跨实例共享：多实例部署时，POST 决定必须落到持有该审批的实例，否则 404 / 一直 pending；M5 只保证单实例。
- 超时默认 5 分钟，可用 `APPROVAL_TIMEOUT_MS` 环境变量覆盖（仅供 QA / 单元测试缩短等待，生产不要设置）。
- `/runs` 页面刷新会丢失当前 SSE 流，pending 审批不会自动恢复弹窗（状态可 `GET` 查询）；SSE 断开后审批仍可通过 API 决定，否则 5 分钟后超时 deny。

## M6：Skill 打包 + 持久化

M6 把「提示词 + 工具 + 策略 + 示例」打包成可复用的 **Skill**，并把 Skill / Run / Trace / Approval 落到 Postgres（Neon）：刷新页面、重启 Studio 后仍能查到历史 run / trace（审批记录落库留档），不再像 M4 / M5 那样只存在进程内存。

> ⚠️ M6 已合并；合并后本节即为其实现契约。

### Skill 结构

```json
{
  "name": "Code Explainer",
  "description": "解释代码实现",
  "prompt": "你是一个代码讲解 Agent。先 search_code，再 read_file，最后给出带行号的解释。",
  "tools": [
    { "server": "codepilot", "name": "search_code" },
    { "server": "codepilot", "name": "read_file" }
  ],
  "policy": { "deny": [], "requireApproval": [] },
  "examples": [
    { "input": "readFileTool 在哪定义", "output": "lib/tools.ts:23" }
  ]
}
```

- `name` / `prompt` 必填，`description` / `policy` / `examples` 可选；校验：`name` 1–80 字符、`prompt` 1–8000 字符、`tools` 为 `[{ server, name }]` 数组。
- `tools` 保存时只校验 **server 已注册**（不联网探测工具是否存在，避免保存被外部 server 可用性阻塞）；`tools` 为**空数组表示不限制工具**，非空时作为工具白名单。
- `policy`：`{ deny?: string[], requireApproval?: string[] }`，叠加在 M5 内置策略之上，**只能更严格**（优先级：Skill deny > 内置 deny > Skill requireApproval > 内置规则）；`deny` 的工具直接拒绝，`requireApproval` 的工具必须人工批准后才执行。
- `examples`：`[{ input, output }]`，随 Skill 保存 / 导出；运行时拼进 system prompt 作为「参考示例」。

### 页面 `/skills`

- 列表：name / description / 工具数 / 更新时间。
- 新建 / 编辑：name、description、prompt（textarea）；工具多选（按 server 分组，数据来自 `/api/mcp/servers` + `/api/mcp/servers/[id]/tools`）；policy 的 deny / requireApproval 多选；examples JSON textarea（可选）。
- 操作：保存、删除、导出 JSON（浏览器下载）、运行（跳 `/runs?skillId=<id>`）。
- 受 middleware 保护：未登录访问 `/skills` → 307 到 `/login?next=/skills`；首页 `/` 与 `/studio` 有入口。

### `/runs?skillId=<id>`

- `/runs` 读取查询参数 `skillId`：顶部显示 Skill 名称 badge，`POST /api/runs` 的 body 带 `skillId`。
- 服务端载入 Skill 后会把 Skill 引用的 server **自动合并**进本次 run 的 `serverIds`（无需前端手动勾选）；SSE 的 `run` / `done` 事件也带 `skillId`。
- 运行结果与普通 run 相同；`Run.skillId` 记录关联，`GET /api/runs` 的列表摘要与回放都能看到关联的 Skill。
- 不带 `skillId` 时行为与 M5 完全一致；`skillId` 传了但不存在 → 400，未配置 `DATABASE_URL` → 503。

### Skill API

| 方法 / 路径 | 说明 |
|---|---|
| `GET /api/skills` | 列表 `{ skills: Skill[] }`（最近更新在前） |
| `POST /api/skills` | 创建；成功 `201 { skill }`；校验失败 400 |
| `GET /api/skills/[id]` | 详情 `{ skill }`；不存在 404 |
| `PUT /api/skills/[id]` | 部分更新（字段都可选，`description: null` 表示清空）；成功 `{ skill }`；不存在 404 |
| `DELETE /api/skills/[id]` | 删除；成功 `{ ok: true, id }`；不存在 404 |
| `GET /api/skills/[id]/export` | 导出 JSON 下载，`Content-Disposition: attachment`（含 `version` / `exportedAt` / 时间戳）；不存在 404 |

- 校验失败 400；Skill CRUD 全部需要 `DATABASE_URL`，未配置 → **503**（`{ error: "数据库未配置，Skill 功能不可用" }`）；存储异常 500。
- 全部需要登录（middleware 保护 `/skills` 与 `/api/skills*`）；`POST` / `PUT` 30 次/分/IP，`GET` 60 次/分/IP。
- `POST /api/runs` 的 body 增加**可选** `skillId`：不存在 / 非法 → 400，未配置数据库 → 503；存在时按 Skill 运行（见下）。

### 持久化（Prisma + Neon Postgres）

- **表**：统一 `Mcp` 前缀，与 CodePilot 共用同一个 Neon 库时不会撞表：`McpSkill`、`McpRun`、`McpTraceEvent`、`McpApproval`（首次迁移 `init_mcp`）。
- **运行中**：live SSE 仍读内存 trace（低延迟），M4 / M5 的 SSE 契约不变；同时后台 write-behind 落库：`createRun` 先 upsert 一条 `running` 的 Run 行，`finishRun` 再在事务里 upsert Run + 批量插入全部 TraceEvent + 审批单快照。
- **写队列**：DB 写按 `run:<id>` / `approval:<id>` 串行排队；SSE `done` / `error` 之前调用 `flushDbWrites()` 等写队列清空，保证「done 时已落库」。DB 写失败只打日志，不影响 run（内存仍可读）。
- **DB-first 读**：`GET /api/runs` 先 flush 再查 DB（最近 50 条 + 事件数），内存里刚创建、尚未落库的 run 合并到最前面；`GET /api/runs/[id]` 同样先查 DB（含 events），未命中回退内存。
- **重启**：已完成的 run / trace 从 DB 恢复，`GET /api/runs` 重启后仍返回历史；**运行中断的 run 可能残留一条 `running` 元数据行（没有 events）**，M6 不做启动清理（不会自动标成 error）；`run_<n>` / `ap_<n>` 自增序号会从 DB 最大值续号，避免覆盖历史行。
- **审批落库**：`createApproval` 后台 insert `pending`；人工决定 / 5 分钟超时后台 upsert `approved` / `denied`（超时带 `timedOut`）；进程启动时把 DB 里遗留的 `pending` 一次性标记为 `expired`。**`GET /api/approvals/[id]` 仍读内存**，重启后返回 404（落库主要用于审计）。
- **DATABASE_URL**：Neon 连接串只写 `.env.local`（模板见 [.env.example](.env.example)）；**未配置时自动降级为纯内存**（M4 / M5 行为，Skill API 返回 503，run 仍可跑但重启丢）。M6 复用 CodePilot 的库（同库不同表），生产建议独立库；Neon pooler 上迁移失败时改用去掉 `-pooler` 的直连 host。

### Skill 运行时合并（`lib/agent/runtime.ts`）

- 载入 Skill 后：system prompt 变成 `【Skill：name】+ skill.prompt + examples（参考示例）+ 默认 system`；工具集合限定为 `skill.tools`（非空白名单；为空不限制）；策略按「Skill deny > 内置 deny > Skill requireApproval > 内置规则」叠加，**只能更严格**。
- `Run.skillId` 记录关联；SSE / 回放事件类型与 M5 相同（仍是 `plan` / `tool_call` / `tool_result` / `error` / `final` / `approval_*`）。
- 审批 / 策略拒绝行为与 M5 一致：Skill 只是调整 prompt、工具集合与策略输入，不绕过 M5 的网关。

### 已知限制（M6）

- **无版本 / 审计历史**：PUT 直接覆盖 Skill；DELETE 为硬删除，已完成的 run 保留 `skillId` 但 Skill 详情可能已不存在。
- **与 CodePilot 共用 Neon 库**（同库不同表），`Mcp*` 前缀是唯一隔离；生产应拆独立数据库。
- **数据库不可用 / 未配 `DATABASE_URL`**：Skill API 返回 503；run 自动降级为纯内存（可跑，但历史重启即丢）；内存 live trace 与 M5 相同。
- **中断 run 的残留**：进程中断时可能留下 `status=running` 的 Run 行（无 events），重启后出现在历史里，M6 不会自动清理 / 标记失败。
- **审批查询仍读内存**：`GET /api/approvals/[id]` 重启后返回 404（DB 里的审批记录只用于审计，暂不提供查询接口）。
- **仍无按用户隔离**：所有已登录用户共享同一份 Skill / run / 审批记录；skill 工具跨 server 的权限边界仍按 M5 的 `allow` / `deny` / `require_approval` 处理。

## M7：Tool-use 评测 + 观测

M7 回答两个问题：**Agent 选工具 / 传参 / 走审批到底有多准**（20 条固定任务量化），以及**花了多少 token、延迟多高、工具和审批怎么分布**（`/observability` 面板）。

> ⚠️ M7 已合并。

### 评测集（20 条）

数据文件 [`eval/tool-use.json`](eval/tool-use.json)，由 `pnpm eval:tool-use` 执行；每条任务独立 run（最多 6 步），审批任务由 runner 自动决定，不会挂起等人工。

| 类型 | 条数 | 覆盖 |
|---|---|---|
| `single` 单工具 | 10 | `add`、`echo`、`status`、`search_code`、`read_file`、`list_allowed_directories`、`list_directory`、`get_file_info`、`read_text_file`、`search_files` |
| `multi` 多工具 | 5 | search+read ×2、list+read、list+info、status+deploy（staging，含审批） |
| `error` 错误 / 重试 | 3 | 读不存在文件、读失败后改搜索、`write_file` 被策略拒绝 |
| `approval` 审批 | 2 | `deploy` staging 批准、`deploy` prod 拒绝 |

任务字段（`lib/eval.ts` 的 `EvalTask`）：

| 字段 | 说明 |
|---|---|
| `id` / `type` / `prompt` | 任务标识、类型（`single` / `multi` / `error` / `approval`）、给 Agent 的指令 |
| `serverIds` | 本次 run 挂载的 server（`demo` / `ops` / `codepilot` / `filesystem`） |
| `expectedTools` | **至少**被调用一次的工具（不要求顺序 / 次数） |
| `expectedArgs` | 可选；`{ 工具: { 关键参数: 期望值 } }`，只比对列出的 key，值深比较；同工具多次调用时任一匹配即可 |
| `expectedFinalIncludes` | 可选；final 必须包含的字符串（区分大小写） |
| `expectApproval` | `"approve"` / `"deny"` / `null`（非审批任务） |
| `expectError` | 是否要求 trace 中出现 `error` 事件（工具错误 / 策略拒绝 / 审批拒绝都算） |

### 指标定义

`lib/eval.ts`（纯函数，无 IO）逐条判定，`summarize()` 汇总：

| 指标 | 定义 | 目标 |
|---|---|---|
| 工具选择准确率 `selectionAccuracy` | `expectedTools` 全部被调用过的任务 / 本次评测任务数 | ≥ 80% |
| 参数正确率 `paramAccuracy` | `expectedArgs` 全部命中的任务 / 任务数（未配置 `expectedArgs` 视为命中） | ≥ 70% |
| 任务成功率 `successRate` | 工具 + 参数 + 审批 + final / error 期望全部满足的任务 / 任务数 | ≥ 70% |
| 审批正确率 `approvalAccuracy` | 决策正确的 `type=approval` 任务 / 该类型任务数（2 条） | 100% |
| 平均 tokens `avgTokens` | 所有任务 `tokens` 的算术平均；`totalTokens` 为总和 | 记录 |
| 平均 / P95 延迟 `avgLatencyMs` / `p95LatencyMs` | run 耗时均值 / 最近秩法 P95：升序后第 `ceil(0.95 × n)` 个（索引从 1 起） | 记录 |

- **成功判定**：`success = toolHit && argsHit && approvalHit && finalHit && errorMatched`；`expectError: false` 不要求、也不禁止可恢复的中间错误。
- **审批判定**：审批任务必须出现 `approval_decision`，且与期望工具相关的决定**全部**等于 `expectApproval`（防止“先拒绝再批准”被误判）；非审批任务 `approvalHit = true`，不计入分母。
- **审批正确率只统计 `type=approval` 的 2 条**：`multi-status-deploy` 的 deploy 也会触发审批，但其决策已计入该任务的 `success`，不重复计入审批准确率（与设计文档的 2 条一致）。
- 指标逻辑集中在 [`lib/eval.ts`](lib/eval.ts)，纯函数便于 QA 单测。

### 当前结果

工作区已完成 **全量 20 条**（`generatedAt: 2026-11-28T15:03:56.178Z`，`deepseek-chat`，`limit: 20`），全部达到评测阈值：

| 指标 | 本次 | 目标 |
|---|---|---|
| 工具选择 | 20/20 = 100% | ≥ 80% |
| 参数正确 | 20/20 = 100% | ≥ 70% |
| 任务成功 | 20/20 = 100% | ≥ 70% |
| 审批正确 | 2/2 = 100%（staging 批准、prod 拒绝） | 100% |
| tokens | 113,238（avg 5,662） | 记录 |
| 延迟 | avg 2,604ms / P95 4,885ms（合计 ~52s） | 记录 |

> `multi-status-deploy` 的 deploy 审批（approve）也执行正确，已包含在 20/20 任务成功里。结果文件 [`eval/tool-use-results.json`](eval/tool-use-results.json) 每次运行覆盖写入；评测结果受模型版本 / 采样影响，只代表当次运行。

### 跑评测

```bash
# 需 Studio :3000、CodePilot :3001 已启动，.env.local 有 OPENAI_API_KEY
pnpm eval:tool-use                    # 20 条全跑（本次实测 ~52s 任务耗时 / ~113k tokens）
EVAL_LIMIT=5 pnpm eval:tool-use       # 只跑前 5 条（QA / 冒烟）
```

- 脚本 [`scripts/eval-tool-use.ts`](scripts/eval-tool-use.ts) **直连 `runAgent`**，不走 HTTP / SSE / 登录，避免网络与鉴权开销；`EVAL_LIMIT` 必须是正整数，超过任务数时按任务数截断。
- 审批任务由 runner 自动决定（`expectApproval ?? "deny"`，10ms 后 resolve），单条任务失败不中断整个评测。
- 结果写 `eval/tool-use-results.json`：`{ generatedAt, model, taskCount, limit, summary, results[] }`；每条含 `selectedTools` / `approval` / `tokens` / `latencyMs` / `status` / `final` 与四项判定（`toolHit` / `argsHit` / `approvalHit` / `success`）。
- 退出码：工具选择 < 80% 或任务成功 < 70% → 非 0，可直接接 CI / QA。
- DB 可选：配置 `DATABASE_URL` 时 run / trace 照常落库并续号，结束时 flush；未配置只影响持久化，不影响评测结果。

### `/observability`

- 页面：`/observability`；入口在首页 CTA / 卡片与 `/studio` 顶部（`/runs` 暂无入口）。
- 卡片：总 run（done / error / running 拆解）、成功率（done / total）、平均 tokens（附累计）、P95 延迟（附平均）。
- 表格：工具调用次数 Top 10（含占比条）、审批状态分布（pending / approved / denied / expired）、最近 10 条 run（id / status / tokens / 延迟 / 时间 / 任务摘要）。
- 交互：手动刷新 + 最近更新时间（不轮询）；页面未登录由 middleware 307 到 `/login?next=/observability`（页面内请求收到 401 也会 `router.replace`）；503 显示“观测服务暂不可用（数据库未配置或后端未就绪）”；空数据显示“暂无观测数据”；均不白屏。

`GET /api/observability`（最近 200 条 run，按 `createdAt` 倒序）：

```json
{
  "runs": { "total": 10, "done": 8, "error": 1, "running": 1 },
  "tokens": { "total": 32000, "avg": 3200 },
  "latency": { "avgMs": 4200, "p95Ms": 9000 },
  "tools": [{ "tool": "search_code", "count": 12 }],
  "approvals": [{ "status": "approved", "count": 2 }],
  "recent": [{ "id": "run_9", "status": "done", "tokens": 1200, "latencyMs": 4200, "createdAt": "2026-11-28T14:00:00.000Z", "task": "..." }]
}
```

- 鉴权 / 限流：middleware 保护 `/observability`（页面未登录 307）与 `/api/observability`（未登录 401 JSON），GET 60 次/分/IP。
- `DATABASE_URL` 未配置或聚合失败 → **503** + `{ error, ...空结构 }`（`Cache-Control: no-store`），页面展示提示并保留空面板。
- 聚合口径：`runs.*` 为最近 200 条内的状态计数；`tokens.total/avg` 覆盖这 200 条（含 running）；延迟只取已结束 run 的 `finishedAt - createdAt`；工具次数来自这 200 条 run 的 `tool_call` 事件；审批分布按这些 run 的 `McpApproval.status` 分组；`recent` 是额外字段（最近 10 条），页面有则渲染。
- 详见 [docs/architecture.md](docs/architecture.md) 的 M7 一节（聚合公式 / 窗口 / 限制）。

### 限制（M7）

- **模型非确定性**：只要求“期望工具至少被调用过”，不校验顺序 / 次数；同一评测集多次运行结果会波动，单次数字不等于稳定能力。
- **样本小**：20 条只够做冒烟级量化，统计置信度有限；工具 / 模型变更后需重跑对比。
- **成本 / 耗时**：全量实测任务耗时合计 ~52s、~113k tokens（设计估算 ~60k，实际偏高）；CI 默认应使用 `EVAL_LIMIT`。
- **观测窗口**：只聚合最近 200 条 run，更早数据需查 DB（后续分页 / 清理未做）。
- **依赖运行环境**：评测需要 Studio / CodePilot / 模型可用；观测需要 `DATABASE_URL` 且有持久化 run；无 DB 时两者都退化（评测仍写结果，观测返回 503）。
- 结果文件是运行产物，覆盖写入，不保留历史版本。

## 快速开始

```bash
pnpm install                  # postinstall 会跑 `prisma generate`

# 可选：配置本地环境变量（不配置 ACCESS_CODE 时开发模式放行）
# 跑 /runs 还需要 OPENAI_API_KEY（以及可选的 OPENAI_BASE_URL / MODEL）
# M6 的 Skill / 持久化还需要 DATABASE_URL（Neon，只写 .env.local，不要提交）
cp .env.example .env.local

# M6：建表（表名 Mcp*）。DATABASE_URL 从 .env.local 读取；
# Neon pooler 失败时改用去 -pooler 的直连 host 再跑。
pnpm db:migrate              # = prisma migrate deploy（共享库不要用 migrate dev）

pnpm dev                     # Studio → http://localhost:3000

# 浏览器：/login 登录 → /studio 工具检查器；/runs 跑 Agent 任务看 trace；/skills 管理 Skill；
#        /observability 看 run / token / 延迟 / 工具 / 审批聚合（M7）

# 另开终端：启动 CodePilot（独立应用，:3001）
# 再开终端跑检查：
pnpm mcp:smoke               # demo server 冒烟
pnpm mcp:stdio               # filesystem stdio 冒烟
pnpm warmup                  # servers / demo / codepilot 可用性 + 耗时
pnpm qa:m4                   # M4 端到端 smoke（需 Studio + CodePilot + 模型可用）
pnpm qa:m5                   # M5 策略 / 审批端到端 smoke（需 Studio + 模型可用）
pnpm eval:tool-use           # M7 20 条 tool-use 评测（需 Studio + CodePilot + 模型；EVAL_LIMIT=5 可限量）
```

> `pnpm warmup` 与 `pnpm eval:tool-use` 会自动加载 `.env` / `.env.local`（shell 显式导出优先）；其他 `scripts/*.ts`（smoke）不会自动加载，需先导出：
> `set -a; source .env.local; set +a; pnpm mcp:smoke`

## 命令

| 命令 | 说明 |
|---|---|
| `pnpm dev` | 启动 Studio（3000） |
| `pnpm mcp:smoke` | Streamable HTTP 冒烟：连接 `/api/mcp/demo`，`listTools` + `add(2,3)` |
| `pnpm mcp:stdio` | stdio 冒烟：拉起 filesystem server，读取 `sandbox/hello.md` |
| `pnpm warmup` | 检查 `/api/mcp/servers`、demo / codepilot 工具列表并打印耗时；设置 `ACCESS_CODE` 时先登录；任一失败退出非 0 |
| `pnpm test` | `node:test` + `tsx`（`tests/*.test.ts`：auth / rate-limit / registry / trace / runtime；M5 加 policy / approvals；M6 加 skills） |
| `pnpm qa:m4` | M4 端到端 smoke（`scripts/qa-m4.sh`，14 项检查）：登录 → `POST /api/runs` 跑一个 codepilot 任务 → 校验 SSE trace（plan / tool_call / tool_result / final）→ `GET /api/runs/[id]` 回放 → 未登录 401 / `/runs` 307；需 Studio、CodePilot 与模型可用 |
| `pnpm qa:m5` | M5 端到端 smoke（`scripts/qa-m5.sh`，当前版本）：登录 → `deploy` 任务收到 `approval_required` → 批准后继续 → 拒绝后不执行 → `write_file` 被策略 deny（无审批）→ 未登录 401 / 未知审批 404；需 Studio 与模型可用 |
| `pnpm eval:tool-use` | M7 tool-use 评测（`scripts/eval-tool-use.ts`）：读取 `eval/tool-use.json` 20 条，直连 `runAgent`（不走 HTTP），自动处理审批；`EVAL_LIMIT=N` 只跑前 N 条；结果写 `eval/tool-use-results.json`；工具选择 < 80% 或任务成功 < 70% 退出非 0；需 Studio、CodePilot 与模型可用 |
| `pnpm db:migrate` | `prisma migrate deploy`：把 `prisma/migrations`（`init_mcp`）应用到 `DATABASE_URL`；与 CodePilot 共库时**只跑 deploy**，不要跑 `prisma migrate dev` |
| `pnpm db:generate` | `prisma generate`：schema 变更后重新生成 client（`pnpm install` 的 `postinstall` 也会自动跑） |
| `pnpm db:status` | `prisma migrate status`：查看迁移是否已应用 |
| `pnpm db:studio` | `prisma studio`：本地查看 `Mcp*` 表数据（只读排障） |

`pnpm warmup` 需要 Studio 在 3000 运行；codepilot 检查需要 CodePilot 在 3001 运行。地址可用 `MCP_BASE_URL` / `CODEPILOT_MCP_URL` 覆盖。

## 目录

```
middleware.ts                         访问守卫（ACCESS_CODE cookie）+ 限流（Sprint 1；M4 加 /runs 与 /api/runs；M5 加 /api/approvals；M6 加 /skills 与 /api/skills；M7 加 /api/observability）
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
app/runs/page.tsx                     /runs Agent 控制台 + trace timeline（M4）；M5 审批弹窗 / 审批卡片；M6 读 ?skillId 并显示 Skill badge
app/skills/page.tsx                   /skills Skill 列表 / 新建 / 编辑 / 导出 / 运行（M6）
app/observability/page.tsx            /observability 观测面板：run / token / 延迟卡片 + 工具 / 审批 / 最近 run（M7）
app/observability/observability.css   观测面板样式（M7）
lib/policy.ts                         工具策略引擎：allow / deny / require_approval + risk / reason（M5）
lib/approvals.ts                      审批状态（globalThis Map + promise，5 分钟超时 deny）（M5；M6 落库 pending / approved / denied / expired）
lib/trace.ts                          Run / TraceEvent 类型 + 内存 trace 存储，最多 50 条（M4；M5 加 approval 事件；M6 finish 快照落库 + DB-first 读取）
lib/skills.ts                         Skill 校验 / 归一化 / DB 读写（M6）
lib/db.ts                             PrismaClient 单例（挂 globalThis，dev HMR 不重复建连）（M6）
prisma.config.ts                     Prisma CLI 配置：显式加载 .env.local，指定 schema / migrations（M6）
prisma/schema.prisma                  Prisma 模型：Skill / Run / TraceEvent / Approval → Mcp* 表（M6）
prisma/migrations/                    迁移（首个迁移 20261128143801_init_mcp）（M6）
lib/agent/model.ts                    OpenAI 兼容模型调用 + MCP 工具 → function schema（M4）
lib/agent/runtime.ts                  Agent 循环：plan → 策略 → tool_call → tool_result → final，最多 6 步（M4；M5 加审批挂起 / 恢复；M6 合并 Skill prompt / tools / policy）
app/api/runs/route.ts                 POST /api/runs（SSE，M5 加 approval_required，M6 加 skillId）+ GET /api/runs 历史（M4，M6 起 DB-first）
app/api/runs/[id]/route.ts            GET /api/runs/[id] 完整 trace（M4，M6 起 DB-first）
app/api/skills/route.ts               GET /api/skills 列表 + POST 创建（M6）
app/api/skills/[id]/route.ts          GET / PUT / DELETE /api/skills/[id]（M6）
app/api/skills/[id]/export/route.ts   GET 导出 Skill JSON（Content-Disposition，M6）
app/api/observability/route.ts        GET /api/observability 聚合：最近 200 条 run 的 run / token / 延迟 / 工具 / 审批（M7）
lib/eval.ts                           评测指标纯函数：evaluateTask / summarize / percentile（M7）
scripts/eval-tool-use.ts              tool-use 评测 runner（20 条，直连 runAgent，写 results JSON）（M7）
eval/tool-use.json                    M7 评测集（10 single / 5 multi / 3 error / 2 approval）
eval/tool-use-results.json            评测运行结果（脚本生成；summary + 逐条 selectedTools / 判定 / tokens / 延迟）
app/api/approvals/[id]/route.ts       POST 审批决定 / GET 审批状态（M5；M6 落库）
lib/mcp/client.ts                     MCP 工具调用门面（listTools / callTool）
lib/mcp/session.ts                    MCP Client 会话复用（idle 5min + MCP_TOKEN 透传）
lib/mcp/registry.ts                   server 注册表（4 个）
lib/mcp/types.ts                      ServerConfig / ToolInfo / CallResult
scripts/mcp-smoke.ts                  HTTP 冒烟
scripts/mcp-stdio-smoke.ts            stdio 冒烟
scripts/session-smoke.ts              会话复用冒烟（同一 Client / 子进程复用）
scripts/warmup.ts                     环境预热 / 可用性检查
scripts/qa-m4.sh                      M4 端到端 smoke（QA）
scripts/qa-m5.sh                      M5 策略 / 审批端到端 smoke（QA）
tests/                                node:test 单元测试（auth / rate-limit / registry；M4 加 trace / runtime；M5 加 policy / approvals；M6 加 skills）
docs/architecture.md                  架构说明
```

## 为什么不是“又一个 Inspector”

Inspector 解决“看/调单个 server”；MCP Studio 解决“Agent 安全地、可审计地长期使用工具”：**策略 + 审批 + trace + Skill 打包**，并把 CodePilot 包成 MCP server 做联动。M3 阶段工具检查器已可用；M4 加入 Agent Runtime + trace；M5 加入策略 + 审批；M6 加入 Skill 打包 + Postgres 持久化，让 trace / 审批记录 / Skill 落库、重启不丢；M7 加入 20 条 tool-use 评测与 `/observability` 面板，把工具选择 / 参数 / 成功率 / 成本 / 延迟量化。
