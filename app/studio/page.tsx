"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

type Server = { id: string; name: string; transport: string };
type JsonSchema = {
  type?: string;
  properties?: Record<
    string,
    {
      type?: string;
      description?: string;
      enum?: string[];
    }
  >;
  required?: string[];
};
type Tool = {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
};
type CallResult = {
  ok: boolean;
  content?: unknown;
  error?: string;
  latencyMs: number;
};

function coerce(value: string, prop: { type?: string }) {
  if (prop.type === "number") return Number(value);
  if (prop.type === "boolean") return value === "true";
  if (prop.type === "array" || prop.type === "object") {
    return value.trim() ? JSON.parse(value) : prop.type === "array" ? [] : {};
  }
  return value;
}

export default function StudioPage() {
  const [servers, setServers] = useState<Server[]>([]);
  const [serverId, setServerId] = useState("");
  const [tools, setTools] = useState<Tool[]>([]);
  const [toolName, setToolName] = useState("");
  const [args, setArgs] = useState<Record<string, string>>({});
  const [result, setResult] = useState<CallResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/mcp/servers")
      .then((r) => r.json())
      .then((data: Server[]) => {
        setServers(data);
        if (data[0]) setServerId(data[0].id);
      })
      .catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (!serverId) return;

    setTools([]);
    setToolName("");
    setResult(null);
    setError("");

    fetch(`/api/mcp/servers/${serverId}/tools`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) setError(data.error);
        else setTools(data.tools ?? []);
      })
      .catch((e) => setError(String(e)));
  }, [serverId]);

  useEffect(() => {
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      setArgs({});
      return;
    }

    const init: Record<string, string> = {};
    for (const [key, prop] of Object.entries(tool.inputSchema?.properties ?? {})) {
      init[key] = prop.enum?.[0] ?? (prop.type === "boolean" ? "false" : "");
    }
    setArgs(init);
    setResult(null);
  }, [toolName, tools]);

  async function call() {
    const tool = tools.find((t) => t.name === toolName);
    if (!tool || loading) return;

    setLoading(true);
    setError("");
    setResult(null);

    try {
      const payload: Record<string, unknown> = {};
      const required = tool.inputSchema?.required ?? [];

      for (const [key, prop] of Object.entries(tool.inputSchema?.properties ?? {})) {
        const raw = args[key] ?? "";
        if (raw === "" && !required.includes(key)) continue;
        payload[key] = coerce(raw, prop);
      }

      const res = await fetch(`/api/mcp/servers/${serverId}/call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: toolName, args: payload }),
      });

      setResult(await res.json());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }

  const tool = tools.find((t) => t.name === toolName);
  const properties = tool?.inputSchema?.properties ?? {};
  const required = tool?.inputSchema?.required ?? [];

  return (
    <main className="studio-page">
      <header className="studio-head">
        <div>
          <Link href="/" className="back">
            ← 返回
          </Link>
          <h1>MCP Studio</h1>
        </div>
        <div className="studio-head-actions">
          <Link href="/runs" className="back">
            Agent Runs →
          </Link>
          <Link href="/skills" className="back">
            Skills →
          </Link>
          <Link href="/observability" className="back">
            观测 →
          </Link>
          <span className="muted">工具检查器 · M2</span>
        </div>
      </header>

      <div className="studio">
        <aside className="panel">
          <h2>Servers</h2>
          {servers.map((s) => (
            <button
              key={s.id}
              className={`item ${s.id === serverId ? "active" : ""}`}
              onClick={() => setServerId(s.id)}
            >
              <span>{s.name}</span>
              <small>{s.transport}</small>
            </button>
          ))}
        </aside>

        <section className="panel">
          <h2>Tools</h2>
          {tools.length === 0 && !error && <div className="muted">加载中…</div>}
          {tools.map((t) => (
            <button
              key={t.name}
              className={`item ${t.name === toolName ? "active" : ""}`}
              onClick={() => setToolName(t.name)}
            >
              <span>{t.name}</span>
              {t.description && <small>{t.description}</small>}
            </button>
          ))}
        </section>

        <section className="panel">
          <h2>{tool ? tool.name : "选择一个工具"}</h2>

          {tool?.description && <p className="muted">{tool.description}</p>}

          <div className="fields">
            {Object.entries(properties).map(([key, prop]) => (
              <label key={key} className="field">
                <span>
                  {key}
                  {required.includes(key) ? " *" : ""}
                </span>

                {prop.enum ? (
                  <select
                    value={args[key] ?? ""}
                    onChange={(e) =>
                      setArgs((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                  >
                    {prop.enum.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                ) : prop.type === "boolean" ? (
                  <select
                    value={args[key] ?? "false"}
                    onChange={(e) =>
                      setArgs((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                  >
                    <option value="false">false</option>
                    <option value="true">true</option>
                  </select>
                ) : prop.type === "array" || prop.type === "object" ? (
                  <textarea
                    rows={3}
                    value={args[key] ?? ""}
                    onChange={(e) =>
                      setArgs((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                    placeholder={prop.type === "array" ? "[]" : "{}"}
                  />
                ) : (
                  <input
                    type={prop.type === "number" ? "number" : "text"}
                    value={args[key] ?? ""}
                    onChange={(e) =>
                      setArgs((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                  />
                )}

                {prop.description && <small>{prop.description}</small>}
              </label>
            ))}
          </div>

          <button className="call" onClick={call} disabled={!tool || loading}>
            {loading ? "调用中…" : "调用工具"}
          </button>

          {error && <div className="error">{error}</div>}

          {result && (
            <div className="result">
              <div className="result-head">
                <span className={result.ok ? "ok" : "bad"}>
                  {result.ok ? "成功" : "失败"}
                </span>
                <span className="muted">{result.latencyMs}ms</span>
              </div>
              <pre>{JSON.stringify(result.ok ? result.content : result.error, null, 2)}</pre>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
