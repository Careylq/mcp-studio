# MCP Studio

让 Agent 安全地使用 MCP 工具的工作台：接入 server → 发现工具 → 策略 / 审批 → trace → Skill 打包。

## 当前进度

- **W1**：Streamable HTTP MCP server（`/api/mcp/demo`）+ smoke 客户端
- 下一步：CodePilot `/api/mcp`、工具检查器、策略/审批、trace

## 快速开始

```bash
pnpm install
pnpm dev
pnpm mcp:smoke   # 另开一个终端
```

## 目录

```
app/api/mcp/demo/route.ts   demo MCP server（echo / add）
scripts/mcp-smoke.ts        Streamable HTTP 客户端冒烟测试
docs/architecture.md        架构说明
```

## 为什么不是“又一个 Inspector”

差异在 **策略 + 审批 + trace + Skill 打包**，以及把 CodePilot 包成 MCP server 做联动。
