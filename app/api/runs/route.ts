/**
 * POST /api/runs：发起一次 Agent run，SSE 实时推送 trace。
 * GET  /api/runs：列出历史 run 摘要。
 *
 * 契约（09-M4-设计.md / 11-M5-设计.md）：
 *   POST body: { task: string(1..2000), serverIds?: string[] }
 *   SSE: event: run | step | approval_required | done | error
 *
 * M5：策略判定 require_approval 时推送 `approval_required`，等前端
 * POST /api/approvals/[id] 决定后流继续（批准执行 / 拒绝记 error）。
 *
 * 认证 / 限流由 middleware 统一处理（未登录 → 401，10 次/分钟）。
 */

import {
  createRun,
  finishRun,
  getRun,
  listRuns,
  summarizeRun,
} from "@/lib/trace";
import { appendEvent } from "@/lib/trace";
import { normalizeServerIds, runAgent } from "@/lib/agent/runtime";
import { connection } from "next/server";

/**
 * SSE 可能跑几分钟（每步工具最多 60s）；本地不限制，部署时由平台按这个值设上限。
 * 注意（Next 16）：本项目开了 cacheComponents，路由段配置不能再写 runtime / dynamic，
 * Node.js 是默认运行时；GET 里用 connection() 标记为请求时执行。
 */
export const maxDuration = 300;

export const MAX_TASK_LENGTH = 2000;

type RunRequestBody = {
  task?: unknown;
  serverIds?: unknown;
};

/** GET /api/runs：历史 run 摘要（新的在前），不含 events。 */
export async function GET() {
  // trace 在进程内存里，必须请求时执行（cacheComponents 下避免被预渲染成空列表）。
  await connection();
  return Response.json({ runs: listRuns().map(summarizeRun) });
}

/** 把一条 SSE 消息编码成 `event: x\ndata: {...}\n\n`。 */
function sseChunk(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

export async function POST(req: Request) {
  let body: RunRequestBody;
  try {
    body = (await req.json()) as RunRequestBody;
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return Response.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
  }

  const task = typeof body.task === "string" ? body.task.trim() : "";
  if (task.length < 1 || task.length > MAX_TASK_LENGTH) {
    return Response.json(
      { error: `task 长度必须在 1..${MAX_TASK_LENGTH} 字符之间` },
      { status: 400 },
    );
  }

  const normalized = normalizeServerIds(body.serverIds);
  if (normalized.error) {
    return Response.json({ error: normalized.error }, { status: 400 });
  }
  if (normalized.unknown.length > 0) {
    return Response.json(
      { error: `server 不存在：${normalized.unknown.join(", ")}` },
      { status: 400 },
    );
  }

  const serverIds = normalized.serverIds;
  const run = createRun({ task, serverIds });

  let clientGone = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        if (clientGone) return;
        try {
          controller.enqueue(sseChunk(event, data));
        } catch {
          // 客户端断开或 stream 已关闭：trace 仍继续写，只是不再推送。
          clientGone = true;
        }
      };

      // 1) run：告诉客户端 runId，前端可以先渲染 running 状态。
      send("run", {
        runId: run.id,
        task: run.task,
        serverIds: run.serverIds,
        status: "running",
        createdAt: run.createdAt,
      });

      try {
        // 2) step：runtime 每产生一个 trace 事件就推送一次。
        //    approval_request / approval_decision 也在 step 里（done.events 可回放）；
        //    另外单独推 approval_required，前端据此弹审批框。
        const result = await runAgent({
          runId: run.id,
          task,
          serverIds,
          onEvent: (event) => send("step", event),
          onApprovalRequired: (approval) => send("approval_required", approval),
        });

        if (result.status === "done") {
          const latest = getRun(run.id);
          // 3a) done：带完整 events，前端刷新/回放都用同一份数据。
          send("done", {
            id: run.id,
            status: "done",
            final: latest?.final ?? result.final,
            tokens: latest?.tokens ?? result.tokens,
            events: latest?.events ?? [],
          });
        } else {
          // 3b) error：runtime 已经把 error 事件写进 trace。
          send("error", {
            runId: run.id,
            message: result.error ?? "运行失败",
          });
        }
      } catch (err) {
        // 兜底：runtime 理论上不抛错，这里防止意外导致 SSE 挂住。
        const message = err instanceof Error ? err.message : String(err);
        appendEvent(run.id, { type: "error", error: `内部错误：${message}` });
        finishRun(run.id, { status: "error" });
        send("error", { runId: run.id, message: `内部错误：${message}` });
      } finally {
        try {
          controller.close();
        } catch {
          // stream 可能已被客户端取消。
        }
      }
    },
    cancel() {
      // 客户端断开（例如关闭页面）：不再推送；run 仍会跑完并留在 trace 里。
      clientGone = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      // 反向代理（nginx 等）不缓冲 SSE。
      "X-Accel-Buffering": "no",
    },
  });
}
