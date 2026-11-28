#!/usr/bin/env bash
#
# M4 QA smoke —— Agent Runtime + Trace（SSE）端到端冒烟。
#
# 覆盖检查：
#   1.  POST /api/login 正确口令 → 200 + ms_auth cookie（错误口令 → 401）
#   2.  POST /api/runs 发起 Agent run → 200 + text/event-stream（SSE 落盘）
#   3.  SSE `event: run`（含 runId）
#   4.  SSE ≥1 个 `event: step` 且其中 type=plan
#   5.  SSE ≥2 个 tool_call 事件（search_code + read_file）
#   6.  SSE ≥1 个 tool_result 事件（带 latencyMs）
#   7.  SSE `event: done` 且 status=done（含完整 events / tokens）
#   8.  final 文本包含 `lib/tools.ts`
#   9.  GET /api/runs/[id] → 200 + 完整 events（回放）
#   10. GET /api/runs → 200 + 历史摘要
#   11. POST /api/runs 无 cookie → 401
#   12. GET  /runs 无 cookie → 307 跳转 /login
#   13. （T12，可跳过）读取不存在的文件 → trace 出现 error 事件；若尚未出现记 PENDING
#
# 前置：
#   - Studio 在 3000 运行（pnpm dev），CodePilot 在 3001 运行（run 依赖 codepilot 工具）；
#   - .env.local 提供 ACCESS_CODE / OPENAI_API_KEY（与 dev server 启动时一致）。
#
# 用法：
#   bash scripts/qa-m4.sh
#   BASE_URL=http://localhost:3000 RUN_TIMEOUT=300 bash scripts/qa-m4.sh
#   QA_M4_SKIP_T12=1 bash scripts/qa-m4.sh    # 跳过第 13 项（省一次模型调用）
#
# 退出码：0 = 全部通过（或仅 T12 为已知 PENDING）；1 = 有 FAIL；2 = 环境前置不满足。
# 本脚本不打印 ACCESS_CODE / cookie / 模型密钥明文。

set -u
set -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

BASE_URL="${BASE_URL:-http://localhost:3000}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL:-http://localhost:3001/api/mcp}"
# 普通 API（登录 / 列表 / 回放）超时。
HTTP_TIMEOUT="${HTTP_TIMEOUT:-30}"
# 一次 Agent run 的 SSE 超时（模型多步 + 工具调用，参考 run_4 约 15s，这里留足余量）。
RUN_TIMEOUT="${RUN_TIMEOUT:-240}"
BASE_URL="${BASE_URL%/}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL%/}"

# ── 加载本地环境变量（与 Next.js dev 同样读取 .env.local；显式 shell 变量优先）──
SHELL_ACCESS_CODE="${ACCESS_CODE:-}"
if [ -f "$ROOT/.env.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env.local"
  set +a
fi
if [ -n "$SHELL_ACCESS_CODE" ]; then ACCESS_CODE="$SHELL_ACCESS_CODE"; fi
# 本仓库约定的本地开发口令（见 .env.local）；缺失时回退，仅供本地 QA。
ACCESS_CODE="${ACCESS_CODE:-dev-code}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mcp-qa-m4.XXXXXX")"
COOKIE_JAR="$TMP_DIR/cookies.txt"
BODY="$TMP_DIR/body.json"
HEADERS="$TMP_DIR/headers.txt"
CURL_ERR="$TMP_DIR/curl.err"
SSE_RAW="$TMP_DIR/run.sse.raw"
SSE="$TMP_DIR/run.sse"
STEP_DATA="$TMP_DIR/steps.jsonl"
ERR_RAW="$TMP_DIR/error-run.sse.raw"
ERR_SSE="$TMP_DIR/error-run.sse"
ERR_STEPS="$TMP_DIR/error-steps.jsonl"
trap 'rm -rf "$TMP_DIR"' EXIT

RESULT_IDS=()
RESULT_LABELS=()
RESULT_STATUSES=()
RESULT_EVIDENCES=()
PASS_COUNT=0
FAIL_COUNT=0
PENDING_COUNT=0

section() {
  printf '\n── %s\n' "$1"
}

record() {
  local id="$1" label="$2" status="$3" evidence="$4" mark
  case "$status" in
    PASS) mark='✓'; PASS_COUNT=$((PASS_COUNT + 1)) ;;
    FAIL) mark='✗'; FAIL_COUNT=$((FAIL_COUNT + 1)) ;;
    *) mark='…'; PENDING_COUNT=$((PENDING_COUNT + 1)) ;;
  esac
  RESULT_IDS+=("$id")
  RESULT_LABELS+=("$label")
  RESULT_STATUSES+=("$status")
  RESULT_EVIDENCES+=("$evidence")
  printf '%s %-4s %-58s [%-7s] %s\n' "$mark" "$id" "$label" "$status" "$evidence"
}

pass() { record "$1" "$2" "PASS" "$3"; }
fail() { record "$1" "$2" "FAIL" "$3"; }
pending() { record "$1" "$2" "PENDING" "$3"; }

# 发起请求：响应体 → $BODY，响应头 → $HEADERS，返回 HTTP 状态码（连接失败为 000）。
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

# 读取响应头（第一个同名头的值）。
header_value() {
  awk -v name="$1" '
    tolower(substr($0, 1, length(name) + 1)) == tolower(name) ":" {
      sub(/^[^:]*:[[:space:]]*/, "")
      sub(/\r$/, "")
      print
      exit
    }' "$HEADERS"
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

# 从 SSE 文件里取某个 event 的 data（data 为单行 JSON）。
sse_data_after() {
  local file="$1" target="$2"
  awk -v target="$target" '$0 == "event: " target { getline; sub(/^data: /, ""); print; exit }' "$file"
}

# 统计 SSE 里 `event: xxx` 的条数。
sse_event_count() {
  local file="$1" target="$2"
  awk -v target="$target" '$0 == "event: " target { count += 1 } END { print count + 0 }' "$file"
}

# 把 `event: step` 的 data 单独抽成 jsonl，避免 done 里的 events 重复计数。
sse_step_lines() {
  local file="$1"
  awk '$0 == "event: step" { getline; sub(/^data: /, ""); print }' "$file"
}

# 统计 step 事件里某个 type 的条数。
count_step_type() {
  local file="$1" type="$2"
  grep -o "\"type\":\"$type\"" "$file" 2>/dev/null | wc -l | tr -d ' '
}

# 提取 tool_call 的工具名（按出现顺序）。
tool_call_names() {
  local file="$1"
  grep '"type":"tool_call"' "$file" 2>/dev/null | grep -o '"tool":"[^"]*"' | cut -d'"' -f4 | tr '\n' ' ' || true
}

# 提取 tool_result 的 latencyMs（按出现顺序）。
tool_result_latencies() {
  local file="$1"
  grep '"type":"tool_result"' "$file" 2>/dev/null | grep -o '"latencyMs":[0-9]*' | cut -d: -f2 | tr '\n' ' ' || true
}

# 从 done data 里取 token 总数（顶层字段，第一个匹配）。
done_tokens() {
  local file="$1" data
  data="$(sse_data_after "$file" done)"
  printf '%s' "$data" | grep -o '"tokens":[0-9]*' | head -n 1 | cut -d: -f2
}

# 从 done data 里取 final 文本摘要（转义字符会被截断，仅用于证据展示）。
done_final_snippet() {
  local file="$1" data
  data="$(sse_data_after "$file" done)"
  printf '%s' "$data" | sed -n 's/.*"final":"\([^"]*\)".*/\1/p' | tr '\n' ' ' | cut -c1-"${2:-160}"
}

# ── Preflight ────────────────────────────────────────────────────────────────
section "Preflight"
if ! curl -sS --max-time 5 -o /dev/null "$BASE_URL/" >/dev/null 2>&1; then
  echo "✗ Studio 不可达：${BASE_URL}（请先运行 pnpm dev）" >&2
  exit 2
fi
if ! curl -sS --max-time 5 -o /dev/null "$CODEPILOT_MCP_URL" >/dev/null 2>&1; then
  echo "! CodePilot 不可达：${CODEPILOT_MCP_URL}（Agent run 需要 codepilot 工具，检查 2-9 将失败；请在 3001 启动 CodePilot）" >&2
fi
echo "  base=$BASE_URL"
echo "  codepilot=$CODEPILOT_MCP_URL"
echo "  auth=ACCESS_CODE 已配置（值隐藏）"
echo "  run_timeout=${RUN_TIMEOUT}s"
echo "  skip_t12=${QA_M4_SKIP_T12:-0}"

# ── 1. 登录 ──────────────────────────────────────────────────────────────────
section "1. POST /api/login 错误口令 → 401；正确口令 → 200 + cookie"
: > "$COOKIE_JAR"
code="$(http POST "$BASE_URL/api/login" -H 'Content-Type: application/json' -d '{"code":"qa-m4-wrong-code"}')"
if [ "$code" = "401" ]; then
  pass "1a" "POST /api/login（错误口令）→ 401" "HTTP 401"
else
  fail "1a" "POST /api/login（错误口令）→ 401" "HTTP $code · $(http_detail "$code")"
fi

# 正确口令经 stdin 传给 curl，避免口令出现在进程 argv / 日志里。
: > "$HEADERS"
: > "$CURL_ERR"
code="$(printf '{"code":"%s"}' "$ACCESS_CODE" | curl -sS --max-time "$HTTP_TIMEOUT" \
  -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -c "$COOKIE_JAR" -X POST "$BASE_URL/api/login" \
  -H 'Content-Type: application/json' --data-binary @- 2>"$CURL_ERR")" || code="000"
cookie_lines=0
if [ -f "$COOKIE_JAR" ]; then
  cookie_lines="$(grep -c 'ms_auth' "$COOKIE_JAR" 2>/dev/null || true)"
fi
AUTH_OK=0
if [ "$code" = "200" ] && [ "${cookie_lines:-0}" -gt 0 ]; then
  AUTH_OK=1
  pass "1b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP 200 · ms_auth 已写入 jar（值隐藏）"
else
  fail "1b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP $code · jar ms_auth 行数=${cookie_lines:-0}"
fi

# ── 2. 发起 Agent run（SSE）──────────────────────────────────────────────────
section "2. POST /api/runs → SSE（Agent run）"
RUN_BODY='{"task":"用 search_code 找 readFileTool 在哪定义，并读 lib/tools.ts","serverIds":["codepilot"]}'
: > "$SSE_RAW"
: > "$HEADERS"
: > "$CURL_ERR"
SSE_CODE="$(curl -sS -N --max-time "$RUN_TIMEOUT" \
  -o "$SSE_RAW" -D "$HEADERS" -w '%{http_code}' \
  -b "$COOKIE_JAR" -c "$COOKIE_JAR" -X POST "$BASE_URL/api/runs" \
  -H 'Content-Type: application/json' -d "$RUN_BODY" 2>"$CURL_ERR")"
SSE_RC=$?
if [ -z "$SSE_CODE" ]; then SSE_CODE="000"; fi
# 统一 CRLF，后续 awk/grep 按行精确匹配 event 名。
tr -d '\r' < "$SSE_RAW" > "$SSE"
sse_step_lines "$SSE" > "$STEP_DATA"
SSE_BYTES="$(wc -c < "$SSE" | tr -d ' ')"
ctype="$(header_value content-type)"

if [ "$SSE_CODE" = "200" ] && [[ "$ctype" == text/event-stream* ]]; then
  pass "2" "POST /api/runs → 200 + text/event-stream" "HTTP 200 · ${ctype} · SSE ${SSE_BYTES}B"
else
  fail "2" "POST /api/runs → 200 + text/event-stream" "HTTP $SSE_CODE · ctype=${ctype:-无} · curl_rc=$SSE_RC · $(http_detail "$SSE_CODE")"
fi

# ── 3. event: run + runId ────────────────────────────────────────────────────
RUN_DATA="$(sse_data_after "$SSE" run)"
RUN_ID="$(printf '%s' "$RUN_DATA" | grep -o '"runId":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
RUN_EVENT_COUNT="$(sse_event_count "$SSE" run)"
if [ -n "$RUN_ID" ] && [ "$RUN_EVENT_COUNT" -ge 1 ]; then
  pass "3" "SSE event: run（含 runId）" "event=run ×${RUN_EVENT_COUNT} · runId=${RUN_ID}"
else
  fail "3" "SSE event: run（含 runId）" "event=run ×${RUN_EVENT_COUNT} · runId=${RUN_ID:-未解析} · SSE ${SSE_BYTES}B"
fi

# ── 4-8. trace 事件断言 ──────────────────────────────────────────────────────
PLAN_COUNT="$(count_step_type "$STEP_DATA" plan)"
TOOL_CALL_COUNT="$(count_step_type "$STEP_DATA" tool_call)"
TOOL_RESULT_COUNT="$(count_step_type "$STEP_DATA" tool_result)"
ERROR_COUNT="$(count_step_type "$STEP_DATA" error)"
STEP_COUNT="$(wc -l < "$STEP_DATA" | tr -d ' ')"
TOOL_NAMES="$(tool_call_names "$STEP_DATA")"
LATENCIES="$(tool_result_latencies "$STEP_DATA")"
DONE_DATA="$(sse_data_after "$SSE" done)"
DONE_EVENT_COUNT="$(sse_event_count "$SSE" done)"
TOP_ERROR_COUNT="$(sse_event_count "$SSE" error)"
TOKENS="$(done_tokens "$SSE")"
FINAL_SNIPPET="$(done_final_snippet "$SSE" 160)"

if [ "$PLAN_COUNT" -ge 1 ]; then
  pass "4" "SSE step:type=plan ≥1" "plan=${PLAN_COUNT} · step 事件合计=${STEP_COUNT}"
else
  fail "4" "SSE step:type=plan ≥1" "plan=0 · step 事件合计=${STEP_COUNT} · SSE ${SSE_BYTES}B"
fi

if [ "$TOOL_CALL_COUNT" -ge 2 ]; then
  pass "5" "SSE tool_call ≥2" "tool_call=${TOOL_CALL_COUNT} · tools=${TOOL_NAMES:-（未解析）}"
else
  fail "5" "SSE tool_call ≥2" "tool_call=${TOOL_CALL_COUNT} · tools=${TOOL_NAMES:-（未解析）}"
fi

if [ "$TOOL_RESULT_COUNT" -ge 1 ]; then
  pass "6" "SSE tool_result ≥1" "tool_result=${TOOL_RESULT_COUNT} · latencyMs=${LATENCIES:-（未记录）}"
else
  fail "6" "SSE tool_result ≥1" "tool_result=0 · tools=${TOOL_NAMES:-（未解析）}"
fi

if [ "$DONE_EVENT_COUNT" -ge 1 ] && printf '%s' "$DONE_DATA" | grep -q '"status":"done"'; then
  pass "7" "SSE event: done + status=done" "done ×${DONE_EVENT_COUNT} · tokens=${TOKENS:-未解析} · step=${STEP_COUNT}"
else
  fail "7" "SSE event: done + status=done" "done ×${DONE_EVENT_COUNT} · curl_rc=$SSE_RC · SSE ${SSE_BYTES}B · $(body_snippet 120)"
fi

if printf '%s' "$DONE_DATA" | grep -q 'lib/tools\.ts'; then
  pass "8" "final 包含 lib/tools.ts" "final: ${FINAL_SNIPPET:-（无法解析）}"
else
  fail "8" "final 包含 lib/tools.ts" "final: ${FINAL_SNIPPET:-（无法解析）} · SSE ${SSE_BYTES}B"
fi

# ── SSE 摘要 + 告警 ─────────────────────────────────────────────────────────
section "SSE 摘要"
echo "  runId: ${RUN_ID:-未解析}"
echo "  SSE 事件: run=$(sse_event_count "$SSE" run) step=${STEP_COUNT} done=$(sse_event_count "$SSE" done) error=${TOP_ERROR_COUNT}"
echo "  trace 事件: plan=${PLAN_COUNT} tool_call=${TOOL_CALL_COUNT} tool_result=${TOOL_RESULT_COUNT} error(step)=${ERROR_COUNT} final=$([ "$DONE_EVENT_COUNT" -ge 1 ] && echo 是 || echo 否)"
echo "  工具调用: ${TOOL_NAMES:-（无）}"
echo "  工具耗时: ${LATENCIES:-（无）} (ms)"
echo "  tokens: ${TOKENS:-未解析}"
echo "  final 摘要: ${FINAL_SNIPPET:-（无）}"
if [ "$ERROR_COUNT" -gt 0 ] || [ "$TOP_ERROR_COUNT" -gt 0 ]; then
  echo "  注意: 本次 run 出现 error 事件（工具重试属正常；若 run 最终 done 则模型已继续）。"
fi
if [ -s "$CURL_ERR" ]; then
  echo "  curl: $(head -n 1 "$CURL_ERR" | cut -c1-120)"
fi

# ── 9. GET /api/runs/[id] 回放 ──────────────────────────────────────────────
section "9. GET /api/runs/[id] → 200 + 完整 events"
if [ -n "$RUN_ID" ]; then
  code="$(http GET "$BASE_URL/api/runs/$RUN_ID" -b "$COOKIE_JAR")"
  event_seqs="$(grep -o '"seq":[0-9]*' "$BODY" 2>/dev/null | cut -d: -f2 | tr '\n' ',' || true)"
  replay_events="$(grep -o '"seq":[0-9]*' "$BODY" 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$code" = "200" ] && grep -q '"events":\[' "$BODY" && [ "$replay_events" -ge 1 ] && grep -q "\"id\":\"$RUN_ID\"" "$BODY"; then
    pass "9" "GET /api/runs/[id] → 200 + events" "HTTP 200 · events=${replay_events} · seq=${event_seqs%,} · runId=$RUN_ID"
  else
    fail "9" "GET /api/runs/[id] → 200 + events" "HTTP $code · events=${replay_events} · $(http_detail "$code")"
  fi
else
  fail "9" "GET /api/runs/[id] → 200 + events" "runId 未解析，无法回放"
fi

# ── 10. GET /api/runs 列表 ──────────────────────────────────────────────────
section "10. GET /api/runs → 200 + 历史摘要"
code="$(http GET "$BASE_URL/api/runs" -b "$COOKIE_JAR")"
run_summaries="$(grep -o '"id":"run_[0-9]*"' "$BODY" 2>/dev/null | wc -l | tr -d ' ')"
if [ "$code" = "200" ] && grep -q '"runs":\[' "$BODY"; then
  pass "10" "GET /api/runs → 200 + runs 摘要" "HTTP 200 · runs=${run_summaries}${RUN_ID:+ · 含 $RUN_ID}"
else
  fail "10" "GET /api/runs → 200 + runs 摘要" "HTTP $code · $(http_detail "$code")"
fi

# ── 11-12. 未登录守卫 ───────────────────────────────────────────────────────
section "11. 未登录守卫：POST /api/runs → 401；GET /runs → 307 /login"
code="$(http POST "$BASE_URL/api/runs" -H 'Content-Type: application/json' -d "$RUN_BODY")"
if [ "$code" = "401" ]; then
  pass "11" "POST /api/runs（无 cookie）→ 401" "HTTP 401 · $(body_snippet 40)"
else
  fail "11" "POST /api/runs（无 cookie）→ 401" "HTTP $code · $(http_detail "$code")"
fi

code="$(http GET "$BASE_URL/runs")"
location="$(header_value location)"
if { [ "$code" = "307" ] || [ "$code" = "302" ]; } && [[ "$location" == *"/login"* ]]; then
  pass "12" "GET /runs（无 cookie）→ 307 /login" "HTTP $code → ${location:-（无 Location）}"
else
  fail "12" "GET /runs（无 cookie）→ 307 /login" "HTTP $code · Location=${location:-无} · $(http_detail "$code")"
fi

# ── 13. T12：工具级错误（isError）进入 trace ────────────────────────────────
section "13. （T12）读取不存在的文件 → trace error 事件"
if [ "${QA_M4_SKIP_T12:-0}" = "1" ]; then
  pending "13" "（T12）读取不存在文件 → trace error" "已按 QA_M4_SKIP_T12=1 跳过（T12 覆盖未验证）"
else
  ERR_TASK='请用 read_file 读取 lib/__qa_m4_missing_file__.ts。如果文件不存在，请直接说明原因，不要编造文件内容。'
  ERR_BODY="$(printf '{"task":"%s","serverIds":["codepilot"]}' "$ERR_TASK")"
  : > "$ERR_RAW"
  : > "$HEADERS"
  : > "$CURL_ERR"
  ERR_CODE="$(curl -sS -N --max-time "$RUN_TIMEOUT" \
    -o "$ERR_RAW" -D "$HEADERS" -w '%{http_code}' \
    -b "$COOKIE_JAR" -c "$COOKIE_JAR" -X POST "$BASE_URL/api/runs" \
    -H 'Content-Type: application/json' -d "$ERR_BODY" 2>"$CURL_ERR")"
  ERR_RC=$?
  if [ -z "$ERR_CODE" ]; then ERR_CODE="000"; fi
  tr -d '\r' < "$ERR_RAW" > "$ERR_SSE"
  sse_step_lines "$ERR_SSE" > "$ERR_STEPS"
  ERR_STEP_ERRORS="$(count_step_type "$ERR_STEPS" error)"
  ERR_TOP_ERRORS="$(sse_event_count "$ERR_SSE" error)"
  ERR_DONE="$(sse_event_count "$ERR_SSE" done)"
  ERR_TOOLS="$(tool_call_names "$ERR_STEPS")"
  ERR_TOTAL_ERRORS=$((ERR_STEP_ERRORS + ERR_TOP_ERRORS))

  if [ "$ERR_TOTAL_ERRORS" -gt 0 ]; then
    pass "13" "（T12）读取不存在文件 → trace error" "error 事件=${ERR_TOTAL_ERRORS}（step=${ERR_STEP_ERRORS} / top=${ERR_TOP_ERRORS}）· tools=${ERR_TOOLS:-（未解析）} · done=${ERR_DONE}"
  elif [ "$ERR_CODE" = "000" ] || [ "$ERR_RC" -ne 0 ]; then
    fail "13" "（T12）读取不存在文件 → trace error" "SSE 请求失败 HTTP=$ERR_CODE curl_rc=$ERR_RC · $(head -n 1 "$CURL_ERR" 2>/dev/null | cut -c1-100)"
  else
    pending "13" "（T12）读取不存在文件 → trace error" "HTTP $ERR_CODE · error 事件=0 · done=${ERR_DONE} · tools=${ERR_TOOLS:-（无）} · T12 未覆盖或模型未调用 read_file，待 T12 验证"
  fi
fi

# ── 汇总 ─────────────────────────────────────────────────────────────────────
section "结果汇总"
printf '%-4s %-58s %-8s %s\n' "#" "检查项" "结果" "证据"
printf '%s\n' "------------------------------------------------------------------------------------------------------------------------------------"
i=0
while [ "$i" -lt "${#RESULT_IDS[@]}" ]; do
  printf '%-4s %-58s %-8s %s\n' "${RESULT_IDS[$i]}" "${RESULT_LABELS[$i]}" "${RESULT_STATUSES[$i]}" "${RESULT_EVIDENCES[$i]}"
  i=$((i + 1))
done
printf '\nPASS=%d FAIL=%d PENDING=%d\n' "$PASS_COUNT" "$FAIL_COUNT" "$PENDING_COUNT"

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "结果：FAIL —— 逐项证据见上表。"
  exit 1
fi
if [ "$PENDING_COUNT" -gt 0 ]; then
  echo "结果：PASS（含 $PENDING_COUNT 项已知待办：T12 工具级错误 trace 尚未覆盖/合入）"
  echo "提示：T12 合入后重跑：bash scripts/qa-m4.sh"
  exit 0
fi

echo "结果：PASS —— M4 Agent runtime / trace 冒烟全部通过。"
exit 0
