/**
 * POST /api/runs：发起一次 Agent run，SSE 实时推送 trace。
 * GET  /api/runs：列出历史 run 摘要（M6：DB 优先，重启不丢）。
 *
 * 契约（09-M4-设计.md / 11-M5-设计.md / 13-M6-设计.md）：
 *   POST body: { task: string(1..2000), serverIds?: string[], skillId?: string }
 *   SSE: event: run | step | approval_required | done | error
 *
 * M5：策略判定 require_approval 时推送 `approval_required`，等前端
 * POST /api/approvals/[id] 决定后流继续（批准执行 / 拒绝记 error）。
 *
 * M6：
 * - body 可选 `skillId`：载入 Skill，用它的 prompt 作为 system 前缀、tools 限定
 *   可用工具、policy 叠加到默认策略；run 记录 skillId（持久化到 `McpRun.skillId`）。
 * - `GET /api/runs` 从 DB 读历史（DB 不可用时回退内存）。
 * - SSE `done` / `error` 之前等待后台写队列 flush，保证「客户端收到 done 时已落库」。
 *
 * 认证 / 限流由 middleware 统一处理（未登录 → 401，10 次/分钟）。
 */

import {
  createRun,
  ensureTraceStoreSeeded,
  finishRun,
  getRun,
  listRunSummariesPersisted,
} from "@/lib/trace";
import { appendEvent } from "@/lib/trace";
import { flushDbWrites, isDatabaseConfigured } from "@/lib/db";
import {
  getSkill,
  skillServerIds,
  SkillStoreUnavailableError,
  type Skill,
} from "@/lib/skills";
import { normalizeServerIds, runAgent } from "@/lib/agent/runtime";
import { connection } from "next/server";

/**
 * SSE 可能跑几分钟（每步工具最多 60s）；本地不限制，部署时由平台按这个值设上限。
 * 注意（Next 16）：本项目开了 cacheComponents，路由段配置不能再写 runtime / dynamic，
 * Node.js 是默认运行时；GET 里用 connection() 标记为请求时执行。
 */
// Vercel Hobby 上限 60s；本地/Pro 可调高。
export const maxDuration = 60;

export const MAX_TASK_LENGTH = 2000;

type RunRequestBody = {
  task?: unknown;
  serverIds?: unknown;
  /** M6：可选 Skill id。 */
  skillId?: unknown;
};

/** GET /api/runs：历史 run 摘要（新的在前），不含 events；DB 优先、回退内存。 */
export async function GET() {
  // trace 在进程内存 / DB 里，必须请求时执行（cacheComponents 下避免被预渲染）。
  await connection();
  return Response.json({ runs: await listRunSummariesPersisted() });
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

  // M6：可选 skillId。先载入校验（404 语义用 400 返回，前端更易区分），
  // 再把 Skill 引用的 server 合并进本次 run。
  let skillId: string | undefined;
  if (body.skillId !== undefined && body.skillId !== null) {
    if (typeof body.skillId !== "string" || body.skillId.trim().length === 0) {
      return Response.json(
        { error: "skillId 必须是非空字符串" },
        { status: 400 },
      );
    }
    skillId = body.skillId.trim();
  }

  let skill: Skill | null = null;
  if (skillId) {
    if (!isDatabaseConfigured()) {
      return Response.json(
        { error: "数据库未配置，无法使用 Skill" },
        { status: 503 },
      );
    }
    try {
      skill = await getSkill(skillId);
    } catch (error) {
      if (error instanceof SkillStoreUnavailableError) {
        return Response.json(
          { error: "数据库未配置，无法使用 Skill" },
          { status: 503 },
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[mcp-studio][runs] 载入 Skill ${skillId} 失败：${message}`);
      return Response.json({ error: "载入 Skill 失败" }, { status: 500 });
    }
    if (!skill) {
      return Response.json(
        { error: `skill 不存在：${skillId}` },
        { status: 400 },
      );
    }
  }

  const serverIds = [...normalized.serverIds];
  if (skill) {
    for (const serverId of skillServerIds(skill)) {
      if (!serverIds.includes(serverId)) serverIds.push(serverId);
    }
  }

  // M6：重启后 run id 从 DB 续号，避免覆盖历史 run（DB 未配置时立即返回）。
  try {
    await ensureTraceStoreSeeded();
  } catch {
    return Response.json(
      { error: "数据库暂不可用，请稍后重试" },
      { status: 503 },
    );
  }

  const run = createRun({ task, serverIds, skillId: skill?.id });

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
        skillId: run.skillId,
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
          skillId: skill?.id,
          skill,
          onEvent: (event) => send("step", event),
          onApprovalRequired: (approval) => send("approval_required", approval),
        });

        // M6：确保 run / events / approval 在 done 之前写完（客户端拿到 done 即可查 DB）。
        await flushDbWrites();

        if (result.status === "done") {
          const latest = getRun(run.id);
          // 3a) done：带完整 events，前端刷新/回放都用同一份数据。
          send("done", {
            id: run.id,
            status: "done",
            final: latest?.final ?? result.final,
            tokens: latest?.tokens ?? result.tokens,
            events: latest?.events ?? [],
            skillId: run.skillId,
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
        await flushDbWrites();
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
