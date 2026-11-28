import Link from "next/link";

export default function Home() {
  return (
    <main className="page">
      <h1>MCP Studio</h1>
      <p className="sub">
        让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略 / 审批 →
        trace → Skill 打包。
      </p>

      <Link className="cta" href="/studio">
        打开工具检查器 →
      </Link>

      <div className="card">
        <h2>W1 状态</h2>
        <ul>
          <li>
            Demo MCP server：<code>/api/mcp/demo</code>（tools: echo / add）
          </li>
          <li>
            Smoke 客户端：<code>pnpm mcp:smoke</code>
          </li>
          <li>传输：Streamable HTTP（Web Standard）</li>
        </ul>
      </div>

      <div className="card">
        <h2>下一步</h2>
        <ol>
          <li>接入 CodePilot 的 `/api/mcp`</li>
          <li>工具检查器（schema 表单）</li>
          <li>策略 + 审批 + trace</li>
        </ol>
      </div>
    </main>
  );
}
