"use client";

import { Suspense, useState, type FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";

/**
 * 只允许站内相对路径，避免 ?next=https://evil.example 造成的开放重定向。
 */
function safeNextPath(raw: string | null): string {
  if (!raw) return "/studio";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/studio";
  return raw;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = safeNextPath(searchParams.get("next"));

  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const value = code.trim();
    if (!value || loading) return;

    setLoading(true);
    setError("");

    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: value }),
      });

      if (!res.ok) {
        setError(res.status === 401 ? "口令错误" : "登录失败，请重试");
        return;
      }

      router.push(nextPath);
      router.refresh();
    } catch {
      setError("请求失败，请重试");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="page">
      <h1>MCP Studio</h1>
      <p className="sub">让 Agent 安全地使用 MCP 工具 · 请输入访问口令</p>

      <form className="card" onSubmit={handleSubmit}>
        <div className="field">
          <span>访问口令</span>
          <input
            type="password"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="ACCESS_CODE"
            autoComplete="current-password"
            autoFocus
            disabled={loading}
          />
        </div>

        <button
          type="submit"
          className="call"
          disabled={loading || !code.trim()}
          style={{ marginTop: 12 }}
        >
          {loading ? "验证中…" : "进入 Studio"}
        </button>

        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
      </form>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <main className="page">
          <p className="sub">加载中…</p>
        </main>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
