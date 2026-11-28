import Link from "next/link";

export default function Home() {
  return (
    <main className="page">
      <h1>MCP Studio</h1>
      <p className="sub">
        让 Agent 安全地使用 MCP 工具：接入 server → 发现工具 → 策略 / 审批 →
        trace → Skill 打包。
      </p>

      <div className="cta-row">
        <Link className="cta" href="/studio">
          打开工具检查器 →
        </Link>
        <Link className="cta" href="/runs">
          运行 Agent →
        </Link>
        <Link className="cta" href="/skills">
          Skill 打包 →
        </Link>
        <Link className="cta" href="/observability">
          观测面板 →
        </Link>
      </div>

      <div className="card">
        <h2>M4 状态</h2>
        <ul>
          <li>4 个 MCP server：demo / ops / codepilot / filesystem</li>
          <li>
            Agent Runtime + trace：<Link href="/runs">/runs</Link>
          </li>
          <li>
            Skill 打包 + 运行：<Link href="/skills">/skills</Link>
          </li>
          <li>
            观测面板（M7）：<Link href="/observability">/observability</Link>
          </li>
          <li>认证 / 限流 / 会话复用（Sprint 1）</li>
        </ul>
      </div>

      <div className="card">
        <h2>下一步</h2>
        <ol>
          <li>M5：策略 + 审批（危险工具）</li>
          <li>
            M6：Skill 打包 → <Link href="/skills">/skills</Link>
          </li>
          <li>
            M7：评测 + 观测 → <Link href="/observability">/observability</Link>
          </li>
        </ol>
      </div>
    </main>
  );
}
