/**
 * lib/trace 内存 trace 存储测试（node:test + tsx）。
 *
 * 覆盖 M4 契约（09-M4-设计.md 第二节）：
 * - createRun / appendEvent（seq 自增）/ getRun / listRuns（新的在前、最多 50 条）/ finishRun
 *
 * 存储挂在 globalThis 上（Next dev HMR 不丢），用例之间用 clearRuns 重置，
 * 否则前一个用例的 run 会污染 listRuns / 50 条上限断言。
 *
 * 运行：npx tsx --test tests/*.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  MAX_RUNS,
  appendEvent,
  clearRuns,
  createRun,
  finishRun,
  getRun,
  listRuns,
  summarizeRun,
} from "../lib/trace";

beforeEach(() => {
  clearRuns();
});

function isIsoString(value: string): boolean {
  return typeof value === "string" && new Date(value).toISOString() === value;
}

test("MAX_RUNS 为 50（契约上限）", () => {
  assert.equal(MAX_RUNS, 50);
});

test("createRun 创建 running 状态的 run，字段符合契约", () => {
  const run = createRun({ task: "用 search_code 找 readFileTool", serverIds: ["codepilot"] });

  assert.match(run.id, /^run_\d+$/, "run id 应为 run_<n>");
  assert.equal(run.task, "用 search_code 找 readFileTool");
  assert.deepEqual(run.serverIds, ["codepilot"]);
  assert.equal(run.status, "running");
  assert.deepEqual(run.events, [], "新 run 不应有事件");
  assert.equal(run.tokens, 0);
  assert.equal(run.final, undefined);
  assert.equal(run.finishedAt, undefined);
  assert.ok(isIsoString(run.createdAt), "createdAt 应为 ISO 字符串");
});

test("createRun 复制 serverIds，外部修改入参数组不影响已创建的 run", () => {
  const serverIds = ["codepilot", "demo"];
  const run = createRun({ task: "t", serverIds });

  serverIds.push("ops");
  assert.deepEqual(getRun(run.id)?.serverIds, ["codepilot", "demo"]);
});

test("appendEvent 在同一 run 内 seq 从 1 连续递增，并补齐 id / runId / createdAt", () => {
  const run = createRun({ task: "trace 测试", serverIds: ["codepilot"] });

  const plan = appendEvent(run.id, { type: "plan", text: "先搜索再读文件" });
  const call = appendEvent(run.id, {
    type: "tool_call",
    tool: "search_code",
    args: { query: "readFileTool" },
  });
  const result = appendEvent(run.id, {
    type: "tool_result",
    tool: "search_code",
    result: "lib/tools.ts:12",
    latencyMs: 19,
  });

  assert.ok(plan && call && result, "run 存在时应返回事件");
  assert.deepEqual(
    [plan.seq, call.seq, result.seq],
    [1, 2, 3],
    "seq 应按追加顺序从 1 递增",
  );
  assert.equal(call.runId, run.id, "事件应回填 runId");
  assert.equal(plan.id, "evt_1", "event id 应全局自增");
  assert.notEqual(plan.id, call.id);
  assert.ok(isIsoString(plan.createdAt));

  const stored = getRun(run.id);
  assert.ok(stored);
  assert.deepEqual(stored.events.map((e) => e.type), ["plan", "tool_call", "tool_result"]);
  assert.deepEqual(stored.events[1].args, { query: "readFileTool" });
  assert.equal(stored.events[2].latencyMs, 19);
});

test("appendEvent 累加 tokens；未带 tokens 的事件不改变 run.tokens", () => {
  const run = createRun({ task: "tokens", serverIds: ["codepilot"] });

  appendEvent(run.id, { type: "plan", text: "计划", tokens: 10 });
  appendEvent(run.id, { type: "tool_call", tool: "search_code", args: {} });
  appendEvent(run.id, { type: "final", text: "答案", tokens: 5 });

  const stored = getRun(run.id);
  assert.ok(stored);
  assert.equal(stored.tokens, 15, "tokens 应为事件 tokens 之和");
});

test("appendEvent 对不存在的 run 返回 undefined（不抛错）", () => {
  assert.equal(appendEvent("run_missing", { type: "plan", text: "x" }), undefined);
});

test("getRun 返回副本，修改返回值不影响内存里的 run", () => {
  const run = createRun({ task: "副本", serverIds: ["codepilot"] });
  appendEvent(run.id, { type: "plan", text: "原始计划" });

  const first = getRun(run.id);
  assert.ok(first);
  first.task = "被改掉的任务";
  first.status = "error";
  first.serverIds.push("ops");
  first.events[0].text = "被改掉的事件";
  first.events.push({ ...first.events[0], seq: 99 });

  const second = getRun(run.id);
  assert.ok(second);
  assert.equal(second.task, "副本");
  assert.equal(second.status, "running");
  assert.deepEqual(second.serverIds, ["codepilot"]);
  assert.equal(second.events.length, 1, "外部 push 不应写回存储");
  assert.equal(second.events[0].text, "原始计划");
});

test("getRun 对不存在的 run 返回 undefined", () => {
  assert.equal(getRun("run_missing"), undefined);
});

test("listRuns 新的在前（按创建顺序倒序）", () => {
  const first = createRun({ task: "第一个", serverIds: ["demo"] });
  const second = createRun({ task: "第二个", serverIds: ["demo"] });
  const third = createRun({ task: "第三个", serverIds: ["demo"] });

  const runs = listRuns();
  assert.deepEqual(
    runs.map((run) => run.id),
    [third.id, second.id, first.id],
    "listRuns 应最新创建的在最前",
  );
  assert.deepEqual(runs.map((run) => run.task), ["第三个", "第二个", "第一个"]);
});

test(`listRuns 最多保留 ${MAX_RUNS} 条，超出后淘汰最早创建的 run`, () => {
  const created: string[] = [];
  for (let i = 0; i < MAX_RUNS + 5; i += 1) {
    created.push(createRun({ task: `任务 ${i + 1}`, serverIds: ["demo"] }).id);
  }

  const runs = listRuns();
  assert.equal(runs.length, MAX_RUNS, `内存中最多保留 ${MAX_RUNS} 条`);
  assert.equal(runs[0].task, `任务 ${MAX_RUNS + 5}`, "最新一条应仍在最前");
  assert.equal(runs[runs.length - 1].task, "任务 6", "最旧的 5 条应被淘汰");

  // 被淘汰的 run：getRun 读不到，appendEvent 也返回 undefined（不抛错）。
  for (const evictedId of created.slice(0, 5)) {
    assert.equal(getRun(evictedId), undefined, `${evictedId} 应已被淘汰`);
    assert.equal(appendEvent(evictedId, { type: "plan", text: "x" }), undefined);
  }
});

test("finishRun 写入终态 / final / finishedAt，并返回副本", () => {
  const run = createRun({ task: "结束", serverIds: ["codepilot"] });
  appendEvent(run.id, { type: "plan", text: "计划", tokens: 7 });

  const finished = finishRun(run.id, { status: "done", final: "最终答案" });
  assert.ok(finished);
  assert.equal(finished.status, "done");
  assert.equal(finished.final, "最终答案");
  assert.ok(finished.finishedAt, "终态应写入 finishedAt");
  assert.ok(isIsoString(finished.finishedAt));
  assert.equal(finished.tokens, 7, "finishRun 不应重置 tokens");
  assert.equal(finished.events.length, 1);

  // 返回值是副本：外部修改不影响存储。
  finished.status = "error";
  finished.final = "被改掉的答案";
  assert.equal(getRun(run.id)?.status, "done");
  assert.equal(getRun(run.id)?.final, "最终答案");
});

test("finishRun 对已终态的 run 不覆盖 status，但仍可按 patch 更新 final", () => {
  const run = createRun({ task: "重复结束", serverIds: ["demo"] });
  const first = finishRun(run.id, { status: "done", final: "第一次答案" });
  assert.ok(first);
  const firstFinishedAt = first.finishedAt;

  const second = finishRun(run.id, { status: "error" });
  assert.ok(second);
  assert.equal(second.status, "done", "已终态时保持第一次的 status");
  assert.equal(second.final, "第一次答案", "未传 final 时不应清空");
  assert.equal(second.finishedAt, firstFinishedAt, "finishedAt 不应被重复覆盖");

  const third = finishRun(run.id, { status: "error", final: "新答案" });
  assert.ok(third);
  assert.equal(third.status, "done", "status 仍保持第一次终态");
  assert.equal(third.final, "新答案", "显式传 final 时允许更新");
});

test("finishRun 对不存在的 run 返回 undefined", () => {
  assert.equal(finishRun("run_missing", { status: "done" }), undefined);
});

test("summarizeRun 输出列表摘要，不含 events 且 eventCount 正确", () => {
  const run = createRun({ task: "摘要", serverIds: ["demo"] });
  appendEvent(run.id, { type: "plan", text: "p", tokens: 3 });
  appendEvent(run.id, { type: "final", text: "f", tokens: 2 });
  finishRun(run.id, { status: "done", final: "f" });

  const stored = getRun(run.id);
  assert.ok(stored);
  const summary = summarizeRun(stored);

  assert.deepEqual(Object.keys(summary).sort(), [
    "createdAt",
    "eventCount",
    "id",
    "status",
    "task",
    "tokens",
  ]);
  assert.equal(summary.id, run.id);
  assert.equal(summary.status, "done");
  assert.equal(summary.tokens, 5);
  assert.equal(summary.eventCount, 2);
  assert.equal("events" in summary, false, "摘要不应包含 events");
});
