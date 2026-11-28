#!/usr/bin/env bash
#
# M7 QA smoke —— tool-use 评测指标 + /api/observability + 鉴权（bash + curl + cookie jar）。
#
# 覆盖检查（15-M7-设计.md 第二、三、四、六节；任务 T25）：
#   1. 备份 eval/tool-use-results.json → /tmp/m7-full-results.json（校验为全量 20 条）
#   2. EVAL_LIMIT=3 npx tsx scripts/eval-tool-use.ts → exit 0；
#      读取摘要：3 条任务，工具选择 / 参数 / 成功均 100%
#   3. 立即还原全量 20 条结果（与备份逐字节一致），避免 LIMIT 结果覆盖 PM 认证数据
#   4. 登录 → 200 + ms_auth cookie；GET /api/observability → 200，且含
#      runs / tokens / latency / tools / approvals / recent
#   5. 未登录：GET /api/observability → 401；
#      GET /observability → 307 且 Location 指向 /login?next=%2Fobservability
#
# 重要（数据安全）：
#   - 全量 20 条结果是已认证数据，本脚本只允许在「当前文件是全量 20 条」时开跑；
#     跑完 LIMIT 后立刻还原，EXIT trap 再兜底还原一次（含 Ctrl-C / 失败退出）。
#   - 若当前文件不是全量，但 /tmp/m7-full-results.json 是全量，会先自动还原再继续；
#     两者都不是全量时直接退出 2，绝不写入 LIMIT 结果。
#
# 前置：
#   - Studio 在 3000 运行（本脚本默认 BASE_URL=http://localhost:3000）；
#   - .env.local 提供 ACCESS_CODE / OPENAI_API_KEY / DATABASE_URL（shell 同名变量优先）；
#   - demo / ops MCP server 可用（LIMIT 前 3 条只用 demo 与 ops，不依赖 CodePilot）；
#   - 网络可用：第 2 步会真实调用模型跑 3 条评测（约 3–5k tokens，计费）。
#
# 用法：
#   bash scripts/qa-m7.sh
#   BASE_URL=http://localhost:3000 bash scripts/qa-m7.sh
#   QA_M7_KEEP=1 bash scripts/qa-m7.sh    # 保留临时目录（排查用；cookie / 登录体仍会删除）
#
# 退出码：0 = 全部通过；1 = 有 FAIL；2 = 环境 / 数据前置不满足。
# 本脚本不打印 ACCESS_CODE / cookie / 模型密钥明文；临时目录结束时清理。

set -u
set -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

BASE_URL="${BASE_URL:-http://localhost:3000}"
BASE_URL="${BASE_URL%/}"
HTTP_TIMEOUT="${HTTP_TIMEOUT:-30}"

FULL_RESULTS="$ROOT/eval/tool-use-results.json"
TASKS_PATH="$ROOT/eval/tool-use.json"
EVAL_SCRIPT="$ROOT/scripts/eval-tool-use.ts"
BACKUP_PATH="/tmp/m7-full-results.json"

# ── 读取本地访问口令（只解析 ACCESS_CODE，不 source 整个 .env.local）──────────
# 注意：.env.local 的 DATABASE_URL 含 `&`，直接 `. .env.local` 会被 shell 当成
# 后台运算符，导致变量丢失（甚至执行意外命令）。这里只按 KEY=VALUE 解析一行；
# 其余变量（OPENAI_API_KEY / DATABASE_URL 等）由评测脚本自己用 dotenv 加载。
# shell 里显式 ACCESS_CODE 优先（与 dev server 启动时一致）。
SHELL_ACCESS_CODE="${ACCESS_CODE:-}"
FILE_ACCESS_CODE=""
if [ -f "$ROOT/.env.local" ]; then
  FILE_ACCESS_CODE="$(cd "$ROOT" && node -e '
    const fs = require("fs");
    let text = "";
    try { text = fs.readFileSync(".env.local", "utf8"); } catch { process.exit(0); }
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*ACCESS_CODE\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      let value = match[1];
      if (
        (value.startsWith("\"") && value.endsWith("\"")) ||
        (value.startsWith("\x27") && value.endsWith("\x27"))
      ) {
        value = value.slice(1, -1);
      }
      process.stdout.write(value);
    }
  ' 2>/dev/null || true)"
fi
if [ -n "$SHELL_ACCESS_CODE" ]; then
  ACCESS_CODE="$SHELL_ACCESS_CODE"
elif [ -n "$FILE_ACCESS_CODE" ]; then
  ACCESS_CODE="$FILE_ACCESS_CODE"
else
  # 本仓库约定的本地开发口令；缺失时回退，仅供本地 QA。
  ACCESS_CODE="dev-code"
fi
unset FILE_ACCESS_CODE SHELL_ACCESS_CODE

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mcp-qa-m7.XXXXXX")"
COOKIE_JAR="$TMP_DIR/cookies.txt"
BODY="$TMP_DIR/body.json"
HEADERS="$TMP_DIR/headers.txt"
CURL_ERR="$TMP_DIR/curl.err"
LOGIN_BODY="$TMP_DIR/login.json"
EVAL_LOG="$TMP_DIR/eval.log"

BACKUP_OK=0
RESTORED=0

# 还原全量结果（成功返回 0）。备份不存在 / 复制失败 / 内容不一致均返回非 0。
restore_full_results() {
  [ "$BACKUP_OK" = "1" ] || return 1
  cp "$BACKUP_PATH" "$FULL_RESULTS" 2>/dev/null || return 1
  cmp -s "$BACKUP_PATH" "$FULL_RESULTS" || return 1
  RESTORED=1
  return 0
}

# 无论成功 / 失败 / Ctrl-C 都还原并清理临时文件。
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [ "$BACKUP_OK" = "1" ] && [ "$RESTORED" != "1" ]; then
    if restore_full_results; then
      printf '\n  ! 退出兜底：已把全量 20 条结果还原到 eval/tool-use-results.json\n'
    else
      printf '\n  ✗ 退出兜底：全量结果还原失败！备份仍在 %s，请手动执行：\n' "$BACKUP_PATH" >&2
      printf '     cp %s %s\n' "$BACKUP_PATH" "$FULL_RESULTS" >&2
    fi
  fi
  if [ "${QA_M7_KEEP:-0}" = "1" ]; then
    # 保留日志用于排查，但 cookie / Set-Cookie / 登录请求体必须删除。
    rm -f "$COOKIE_JAR" "$HEADERS" "$LOGIN_BODY"
    printf '  (临时目录已保留：%s；cookie / 登录体已删除)\n' "$TMP_DIR"
  else
    rm -rf "$TMP_DIR"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

RESULT_IDS=()
RESULT_LABELS=()
RESULT_STATUSES=()
RESULT_EVIDENCES=()
PASS_COUNT=0
FAIL_COUNT=0

section() {
  printf '\n── %s\n' "$1"
}

record() {
  local id="$1" label="$2" status="$3" evidence="$4" mark
  case "$status" in
    PASS) mark='✓'; PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) mark='✗'; FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    *) mark='…' ;;
  esac
  RESULT_IDS+=("$id")
  RESULT_LABELS+=("$label")
  RESULT_STATUSES+=("$status")
  RESULT_EVIDENCES+=("$evidence")
  printf '%s %-4s %-64s [%-4s] %s\n' "$mark" "$id" "$label" "$status" "$evidence"
}

pass() { record "$1" "$2" "PASS" "$3"; }
fail() { record "$1" "$2" "FAIL" "$3"; }

# 发起普通请求：响应体 → $BODY，响应头 → $HEADERS，返回 HTTP 状态码（连接失败为 000）。
http() {
  local method="$1" url="$2" code rc
  shift 2
  : > "$HEADERS"
  : > "$CURL_ERR"
  code="$(curl -sS --max-time "$HTTP_TIMEOUT" -o "$BODY" -D "$HEADERS" -w '%{http_code}' -X "$method" "$@" "$url" 2>"$CURL_ERR")"
  rc=$?
  if [ "$rc" -ne 0 ] && [ -z "$code" ]; then
    printf '000'
    return 0
  fi
  printf '%s' "${code:-000}"
}

# 读取响应头文件里的第一个同名头的值：header_value <file> <name>。
header_value() {
  awk -v name="$2" '
    tolower(substr($0, 1, length(name) + 1)) == tolower(name) ":" {
      sub(/^[^:]*:[[:space:]]*/, "")
      sub(/\r$/, "")
      print
      exit
    }' "$1"
}

# 响应体摘要（截断成一行，用于失败证据）。
body_snippet() {
  tr '\n' ' ' < "$BODY" 2>/dev/null | cut -c1-"${1:-160}"
}

# 失败证据：连接失败时优先给出 curl 错误，否则给出响应体摘要。
http_detail() {
  if [ "$1" = "000" ] && [ -s "$CURL_ERR" ]; then
    head -n 1 "$CURL_ERR" | cut -c1-120
    return 0
  fi
  body_snippet 160
}

# 从 JSON 文件里按点路径取值（字符串 / 数字 / 对象 JSON）；解析失败退出码非 0。
json_get() {
  node -e '
    const fs = require("fs");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (error) {
      process.stderr.write(String(error && error.message ? error.message : error));
      process.exit(3);
    }
    const path = process.argv[2].split(".");
    let value = data;
    for (const key of path) {
      if (value === null || value === undefined) { value = undefined; break; }
      value = value[key];
    }
    if (value === undefined) process.exit(4);
    process.stdout.write(typeof value === "object" ? JSON.stringify(value) : String(value));
  ' "$1" "$2"
}

# 校验 JSON 文件是认证过的全量 20 条；成功打印一行摘要。
full_results_guard() {
  node -e '
    const fs = require("fs");
    let d;
    try {
      d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (error) {
      console.error("解析失败：" + String(error && error.message ? error.message : error));
      process.exit(1);
    }
    const taskCount = d.taskCount;
    const total = d.summary && d.summary.totalTasks;
    if (taskCount !== 20 || total !== 20) {
      console.error("taskCount=" + taskCount + " summary.totalTasks=" + total + "（期望 20）");
      process.exit(1);
    }
    console.log("taskCount=" + taskCount + " summary.totalTasks=" + total);
  ' "$1"
}

# 校验 LIMIT 结果：limit=3、3 条任务、选择 / 参数 / 成功均 100%；成功打印摘要。
limit_summary() {
  node -e '
    const fs = require("fs");
    let d;
    try {
      d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (error) {
      console.error("解析失败：" + String(error && error.message ? error.message : error));
      process.exit(1);
    }
    const s = d.summary || {};
    const pct = (n) => (n * 100).toFixed(1) + "%";
    const checks = [
      ["limit", d.limit, 3],
      ["totalTasks", s.totalTasks, 3],
      ["selectionAccuracy", s.selectionAccuracy, 1],
      ["paramAccuracy", s.paramAccuracy, 1],
      ["successRate", s.successRate, 1],
    ];
    const bad = checks.filter(([, actual, expected]) => actual !== expected);
    if (bad.length > 0) {
      console.error(bad.map(([key, actual, expected]) => key + "=" + actual + "（期望 " + expected + "）").join(" · "));
      process.exit(1);
    }
    console.log(
      "limit=" + d.limit +
      " · total=" + s.totalTasks +
      " · selection=" + s.toolHitCount + "/" + s.totalTasks + " (" + pct(s.selectionAccuracy) + ")" +
      " · param=" + s.argsHitCount + "/" + s.totalTasks + " (" + pct(s.paramAccuracy) + ")" +
      " · success=" + s.successCount + "/" + s.totalTasks + " (" + pct(s.successRate) + ")" +
      " · tokens=" + s.totalTokens + " · p95=" + s.p95 + "ms"
    );
  ' "$1"
}

# 校验 GET /api/observability 响应结构；成功打印一行数据摘要。
observability_shape() {
  node -e '
    const fs = require("fs");
    let d;
    try {
      d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (error) {
      console.error("JSON 解析失败：" + String(error && error.message ? error.message : error));
      process.exit(1);
    }
    const problems = [];
    const isNum = (v) => typeof v === "number" && Number.isFinite(v);
    const needObject = (name, keys) => {
      const value = d[name];
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        problems.push(name + " 缺失或不是对象");
        return;
      }
      for (const key of keys) {
        if (!isNum(value[key])) problems.push(name + "." + key + " 不是数字");
      }
    };
    needObject("runs", ["total", "done", "error", "running"]);
    needObject("tokens", ["total", "avg"]);
    needObject("latency", ["avgMs", "p95Ms"]);

    if (!Array.isArray(d.tools)) {
      problems.push("tools 不是数组");
    } else {
      d.tools.forEach((item, index) => {
        if (!item || typeof item.tool !== "string" || !isNum(item.count)) {
          problems.push("tools[" + index + "] 应为 { tool, count }");
        }
      });
    }

    if (!Array.isArray(d.approvals)) {
      problems.push("approvals 不是数组");
    } else {
      d.approvals.forEach((item, index) => {
        if (!item || typeof item.status !== "string" || !isNum(item.count)) {
          problems.push("approvals[" + index + "] 应为 { status, count }");
        }
      });
    }

    if (!Array.isArray(d.recent)) {
      problems.push("recent 不是数组");
    } else {
      d.recent.forEach((item, index) => {
        if (!item || typeof item.id !== "string" || typeof item.status !== "string") {
          problems.push("recent[" + index + "] 缺少 id / status");
        }
      });
    }

    if (problems.length > 0) {
      console.error(problems.join("；"));
      process.exit(1);
    }

    const runs = d.runs;
    const tokens = d.tokens;
    const latency = d.latency;
    const tools = d.tools.slice(0, 3).map((item) => item.tool + "×" + item.count).join(",") || "-";
    const approvals = d.approvals.map((item) => item.status + "×" + item.count).join(",") || "-";
    console.log(
      "runs.total=" + runs.total + " (done=" + runs.done + "/error=" + runs.error + "/running=" + runs.running + ")" +
      " · tokens.total=" + tokens.total + " avg=" + tokens.avg +
      " · latency.avgMs=" + latency.avgMs + " p95Ms=" + latency.p95Ms +
      " · tools=" + d.tools.length + " [" + tools + "]" +
      " · approvals=" + d.approvals.length + " [" + approvals + "]" +
      " · recent=" + d.recent.length
    );
  ' "$1"
}

# ── 0. Preflight（不满足则 exit 2，不做任何写操作）────────────────────────────
preflight() {
  section "0. Preflight"

  local missing=0
  local file
  for file in "$TASKS_PATH" "$EVAL_SCRIPT" "$FULL_RESULTS"; do
    if [ ! -f "$file" ]; then
      echo "✗ 缺少文件：$file" >&2
      missing=1
    fi
  done
  [ "$missing" -eq 0 ] || exit 2

  # 数据保护：当前结果必须是全量 20 条，否则先尝试从上次备份还原。
  local guard_out
  if ! guard_out="$(full_results_guard "$FULL_RESULTS" 2>&1)"; then
    if [ -f "$BACKUP_PATH" ] && full_results_guard "$BACKUP_PATH" >/dev/null 2>&1; then
      cp "$BACKUP_PATH" "$FULL_RESULTS" || { echo "✗ 从备份还原失败" >&2; exit 2; }
      echo "  · 当前结果不是全量（${guard_out}），已从上次备份还原：$BACKUP_PATH"
    else
      echo "✗ eval/tool-use-results.json 不是全量 20 条（${guard_out}），且 /tmp 备份也不是全量。" >&2
      echo "  为避免 LIMIT 结果覆盖认证数据，脚本终止。请先恢复全量结果再跑 QA。" >&2
      exit 2
    fi
  fi

  local studio_code
  studio_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/login" 2>/dev/null || true)"
  if [ -z "$studio_code" ] || [ "$studio_code" = "000" ]; then
    echo "✗ Studio 不可达：${BASE_URL}（请先启动 3000）" >&2
    exit 2
  fi

  echo "  base=${BASE_URL}（/login → HTTP ${studio_code}）"
  echo "  auth=ACCESS_CODE 已加载（值隐藏）"
  echo "  eval=tool-use.json $(json_get "$TASKS_PATH" length 2>/dev/null || echo '?') 条任务；本次只跑前 3 条"
  echo "  数据保护=全量结果备份到 ${BACKUP_PATH}，跑完立即还原"
  echo "  说明：第 2 步会真实调用模型（约 3–5k tokens，计费）。"
}

# ── 1. 备份全量结果 ─────────────────────────────────────────────────────────
backup_results() {
  section "1. 备份全量评测结果"

  if ! cp -p "$FULL_RESULTS" "$BACKUP_PATH"; then
    fail "1" "备份 eval/tool-use-results.json → /tmp/m7-full-results.json" "cp 失败，跳过评测（不覆盖当前结果）"
    return 0
  fi

  local count size
  count="$(json_get "$BACKUP_PATH" taskCount 2>/dev/null || echo '?')"
  size="$(wc -c < "$BACKUP_PATH" | tr -d ' ')"
  if [ "$count" = "20" ] && cmp -s "$FULL_RESULTS" "$BACKUP_PATH"; then
    BACKUP_OK=1
    pass "1" "备份全量结果 → /tmp/m7-full-results.json（20 条，逐字节一致）" "taskCount=20 · ${size} bytes · cmp OK"
  else
    # 备份不可信时绝不跑 LIMIT，避免覆盖当前全量结果。
    fail "1" "备份全量结果 → /tmp/m7-full-results.json（20 条，逐字节一致）" "taskCount=${count} · ${size} bytes · cmp FAIL，跳过评测"
  fi
}

# ── 2. EVAL_LIMIT=3 + 读取摘要 ─────────────────────────────────────────────
eval_limit_checks() {
  section "2. EVAL_LIMIT=3 评测（真实模型调用）"

  if [ "$BACKUP_OK" != "1" ]; then
    fail "2a" "EVAL_LIMIT=3 npx tsx scripts/eval-tool-use.ts → exit 0" "跳过：全量结果没有备份成功"
    fail "2b" "LIMIT 摘要：3 条任务，选择 / 参数 / 成功 100%" "跳过：未运行评测"
    return 0
  fi

  local rc
  EVAL_LIMIT=3 npx tsx scripts/eval-tool-use.ts > "$EVAL_LOG" 2>&1
  rc=$?

  echo "  · 命令退出码：$rc"
  # 只打印关键行（任务结果 / 汇总），不打印完整日志，避免噪音。
  grep -E "本次运行|^\[[0-9]+/3\]|工具选择准确率|参数正确率|任务成功率|审批正确率|Tokens|延迟|结果已写入|达到验收|未达验收|eval 运行失败" "$EVAL_LOG" 2>/dev/null | sed 's/^/  /' || true
  # 暴露评测进程的 DB 警告：ensureTraceStoreSeeded 首次查询失败会被静默吞掉，
  # 导致 run / event 序号从 0 开始并覆盖历史行（数据完整性风险）。
  grep -E "\[mcp-studio\]\[db\]" "$EVAL_LOG" 2>/dev/null | sed 's/^/  ! /' || true

  if [ "$rc" -eq 0 ]; then
    pass "2a" "EVAL_LIMIT=3 npx tsx scripts/eval-tool-use.ts → exit 0" "exit=0"
  else
    local detail
    detail="$(tail -n 5 "$EVAL_LOG" 2>/dev/null | tr '\n' ' ' | cut -c1-180)"
    fail "2a" "EVAL_LIMIT=3 npx tsx scripts/eval-tool-use.ts → exit 0" "exit=${rc} · ${detail}"
  fi

  local summary
  if summary="$(limit_summary "$FULL_RESULTS" 2>&1)"; then
    pass "2b" "LIMIT 摘要：3 条任务，选择 / 参数 / 成功 100%" "$summary"
  else
    fail "2b" "LIMIT 摘要：3 条任务，选择 / 参数 / 成功 100%" "$summary"
  fi
}

# ── 3. 还原全量结果 ─────────────────────────────────────────────────────────
restore_checks() {
  section "3. 还原全量 20 条结果"

  if [ "$BACKUP_OK" != "1" ]; then
    fail "3" "还原 eval/tool-use-results.json（全量 20 条，与备份一致）" "没有备份，无法还原"
    return 0
  fi

  if restore_full_results; then
    local guard_out
    if guard_out="$(full_results_guard "$FULL_RESULTS" 2>&1)"; then
      pass "3" "还原 eval/tool-use-results.json（全量 20 条，与备份逐字节一致）" "cmp OK · ${guard_out}"
    else
      fail "3" "还原 eval/tool-use-results.json（全量 20 条，与备份逐字节一致）" "cmp OK 但内容校验失败：${guard_out}"
    fi
  else
    fail "3" "还原 eval/tool-use-results.json（全量 20 条，与备份逐字节一致）" "cp/cmp 失败，备份在 ${BACKUP_PATH}"
  fi
}

# ── 4. 登录 + 观测 API ─────────────────────────────────────────────────────
login_and_observability() {
  section "4. 登录 + GET /api/observability"

  : > "$COOKIE_JAR"
  # 用 node 生成 JSON body（口令经环境变量传入，不落 argv / 输出）。
  if ! ACCESS_CODE="$ACCESS_CODE" node -e 'process.stdout.write(JSON.stringify({ code: process.env.ACCESS_CODE || "" }))' > "$LOGIN_BODY" 2>/dev/null; then
    fail "4a" "POST /api/login（正确口令）→ 200 + ms_auth cookie" "登录请求体生成失败"
    return 0
  fi

  local code
  code="$(http POST "$BASE_URL/api/login" -H 'Content-Type: application/json' -d "@$LOGIN_BODY" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  if [ "$code" = "200" ] && grep -q '"ok":true' "$BODY" && grep -q 'ms_auth' "$COOKIE_JAR"; then
    pass "4a" "POST /api/login（正确口令）→ 200 + ms_auth cookie" "HTTP 200 · cookie=ms_auth"
  else
    fail "4a" "POST /api/login（正确口令）→ 200 + ms_auth cookie" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http GET "$BASE_URL/api/observability" -b "$COOKIE_JAR")"
  if [ "$code" = "200" ]; then
    pass "4b" "GET /api/observability（已登录）→ 200" "HTTP 200 · $(body_snippet 60)"
  else
    fail "4b" "GET /api/observability（已登录）→ 200" "HTTP $code · $(http_detail "$code")"
  fi

  local shape
  if shape="$(observability_shape "$BODY" 2>&1)"; then
    pass "4c" "响应含 runs/tokens/latency/tools/approvals/recent 且类型正确" "$shape"
  else
    fail "4c" "响应含 runs/tokens/latency/tools/approvals/recent 且类型正确" "$shape"
  fi

  # 附加证据（非验收项）：已登录页面可访问（客户端渲染，不校验内容）。
  code="$(http GET "$BASE_URL/observability" -b "$COOKIE_JAR")"
  echo "  · 附加：GET /observability（已登录）→ HTTP $code"
}

# ── 5. 未登录鉴权 ──────────────────────────────────────────────────────────
unauthenticated_checks() {
  section "5. 未登录鉴权"

  local code
  code="$(http GET "$BASE_URL/api/observability")"
  if [ "$code" = "401" ] && grep -q '"error"' "$BODY"; then
    pass "5a" "未登录 GET /api/observability → 401" "HTTP 401 · $(body_snippet 50)"
  else
    fail "5a" "未登录 GET /api/observability → 401" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http GET "$BASE_URL/observability")"
  local location
  location="$(header_value "$HEADERS" Location)"
  case "${code}:${location}" in
    307:*"/login"*"next="*"observability"*)
      pass "5b" "未登录 GET /observability → 307 到 /login?next=..." "HTTP 307 · Location=${location}"
      ;;
    *)
      fail "5b" "未登录 GET /observability → 307 到 /login?next=..." "HTTP ${code} · Location=${location:-（无）}"
      ;;
  esac
}

# ── 汇总 ────────────────────────────────────────────────────────────────────
summary() {
  section "结果汇总"
  printf '%-4s %-64s %-6s %s\n' "#" "检查项" "结果" "证据"
  printf '%s\n' "-----------------------------------------------------------------------------------------------------------------------------------"
  local i=0
  while [ "$i" -lt "${#RESULT_IDS[@]}" ]; do
    printf '%-4s %-64s %-6s %s\n' "${RESULT_IDS[$i]}" "${RESULT_LABELS[$i]}" "${RESULT_STATUSES[$i]}" "${RESULT_EVIDENCES[$i]}"
    i=$((i + 1))
  done
  printf '\nPASS=%d FAIL=%d\n' "$PASS_COUNT" "$FAIL_COUNT"

  if [ "$FAIL_COUNT" -gt 0 ]; then
    echo "结果：FAIL —— 逐项证据见上表（提示：Studio 3000 在线、.env.local 的模型/DB 配置、评测用量均会影响结果）。"
    exit 1
  fi

  echo "结果：PASS —— M7 评测指标 / LIMIT 冒烟 / 全量结果还原 / 观测 API / 鉴权全部通过。"
  echo "数据状态：eval/tool-use-results.json 已还原为全量 20 条（${BACKUP_PATH} 保留副本）。"
  exit 0
}

preflight
backup_results
eval_limit_checks
restore_checks
login_and_observability
unauthenticated_checks
summary
