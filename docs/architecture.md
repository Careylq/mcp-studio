# MCP Studio 架构（W1）

## 目标

让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略/审批 → trace → Skill 打包。

## 当前模块

| 模块 | 文件 | 职责 |
|---|---|---|
| MCP server（demo） | `app/api/mcp/demo/route.ts` | Streamable HTTP，暴露 echo / add |
| Smoke client | `scripts/mcp-smoke.ts` | 连接、listTools、callTool |
| 首页 | `app/page.tsx` | 项目状态 |

## 传输

- **Streamable HTTP**：`WebStandardStreamableHTTPServerTransport`（Next.js App Router）
- **stdio**：W2 接入

## 下一步

1. `lib/mcp/client.ts`：封装 Client + 多 server 注册
2. `lib/mcp/registry.ts`：server / tool 元数据
3. 工具检查器：schema → 表单 → 调用
4. 策略/审批 + trace
5. Skill 打包
