#!/usr/bin/env bash
#
# M5 QA smoke —— 策略 + 人工审批 端到端冒烟（bash + curl + cookie jar）。
#
# 覆盖检查（11-M5-设计.md 第二节 / 12-M5-验收.md「待补证据」）：
#   1.  POST /api/login 错误口令 → 401；正确口令 → 200 + ms_auth cookie
#   2.  ops deploy（staging）→ SSE `approval_required`（含 approvalId/tool/risk）
#       → POST /api/approvals/<id> {approve} 200 → 工具执行 → tool_result 含 staging → done
#   3.  同一任务 → 拒绝：approval_decision=deny + error「已拒绝执行 deploy」，
#       不产生 deploy 的成功 tool_result；run 继续到 done
#   4.  filesystem write_file → 策略直接 deny：无 approval_required，
#       trace error 含「策略拒绝」，无 write_file 成功 tool_result
#   5.  POST /api/approvals/nope → 404；未登录 POST → 401；重复决定 → 409；
#       decision 非法 → 400；GET 审批单 → 200（含 approved 状态）
#   6.  PASS/FAIL 汇总表；有 FAIL 时退出码 1，环境不满足退出码 2
#
# 前置：
#   - Studio 在 3000 运行（pnpm dev），CodePilot 在 3001 运行；
#   - .env.local 提供 ACCESS_CODE（shell 里显式设置的同名变量优先，与 dev server 启动时一致）；
#   - 需要联网调用模型（deepseek-chat）：本脚本会真实发起 3 次 Agent run。
#
# 用法：
#   bash scripts/qa-m5.sh
#   BASE_URL=http://localhost:3000 RUN_TIMEOUT=300 bash scripts/qa-m5.sh
#
# 退出码：0 = 全部通过；1 = 有 FAIL；2 = 环境前置不满足。
# 本脚本不打印 ACCESS_CODE / cookie / 模型密钥明文。

set -u
set -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

BASE_URL="${BASE_URL:-http://localhost:3000}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL:-http://localhost:3001/api/mcp}"
# 普通 API（登录 / 审批 / 查询）超时。
HTTP_TIMEOUT="${HTTP_TIMEOUT:-30}"
# 一次 Agent run 的 SSE 超时（模型多步 + 审批挂起等待，留足余量）。
RUN_TIMEOUT="${RUN_TIMEOUT:-240}"
# 审批事件轮询间隔（秒）。
POLL_INTERVAL="${POLL_INTERVAL:-0.2}"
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

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mcp-qa-m5.XXXXXX")"
COOKIE_JAR="$TMP_DIR/cookies.txt"
BODY="$TMP_DIR/body.json"
HEADERS="$TMP_DIR/headers.txt"
CURL_ERR="$TMP_DIR/curl.err"
# QA_M5_KEEP=1 时保留临时目录（排查失败用；含 SSE 原文，不含秘密）。
if [ "${QA_M5_KEEP:-0}" = "1" ]; then
  trap 'printf "  (临时目录已保留：%s)\n" "$TMP_DIR"' EXIT
else
  trap 'rm -rf "$TMP_DIR"' EXIT
fi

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
  printf '%s %-4s %-60s [%-4s] %s\n' "$mark" "$id" "$label" "$status" "$evidence"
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

# 从 run 的原始 SSE 文件里抽取出现过的审批单 id（升序去重）。
approval_ids() {
  grep -o '"approvalId":"ap_[0-9]*"' "$1" 2>/dev/null | cut -d'"' -f4 | sort -u
}

# 发起一次 Agent run（后台 curl），出现 approval_required 时按 mode 自动决定，
# 避免 run 挂起 5 分钟。返回后设置全局变量：
#   RUN_CODE / RUN_RC / RUN_SSE / RUN_STEPS / RUN_HEADERS / RUN_DECISIONS / RUN_RAW
#
# 用法：run_with_approvals <tag> <approve-first|deny> <json-body>
#   approve-first：第一个审批单批准，其余（如有）拒绝
#   deny：全部拒绝
run_with_approvals() {
  local tag="$1" mode="$2" body="$3"
  local raw="$TMP_DIR/$tag.sse.raw" sse="$TMP_DIR/$tag.sse" steps="$TMP_DIR/$tag.steps"
  local hdrs="$TMP_DIR/$tag.headers" err="$TMP_DIR/$tag.curl.err" codef="$TMP_DIR/$tag.code"
  local handled="$TMP_DIR/$tag.handled" decisions="$TMP_DIR/$tag.decisions"
  : > "$raw"; : > "$hdrs"; : > "$err"; : > "$handled"; : > "$decisions"; : > "$codef"

  printf '  · 发起 run（tag=%s，审批策略=%s）…\n' "$tag" "$mode"
  curl -sS -N --max-time "$RUN_TIMEOUT" \
    -o "$raw" -D "$hdrs" -w '%{http_code}' \
    -b "$COOKIE_JAR" -c "$COOKIE_JAR" -X POST "$BASE_URL/api/runs" \
    -H 'Content-Type: application/json' -d "$body" 2>"$err" > "$codef" &
  local curl_pid=$!
  local started=$SECONDS first_approval=1 id decision code

  while kill -0 "$curl_pid" 2>/dev/null; do
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      if grep -qxF "$id" "$handled" 2>/dev/null; then continue; fi
      decision="deny"
      if [ "$mode" = "approve-first" ] && [ "$first_approval" -eq 1 ]; then
        decision="approve"
        first_approval=0
      fi
      printf '  → 检测到审批单 %s，自动 %s…\n' "$id" "$decision"
      code="$(http POST "$BASE_URL/api/approvals/$id" \
        -H 'Content-Type: application/json' \
        -d "$(printf '{"decision":"%s"}' "$decision")" \
        -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
      printf '    POST /api/approvals/%s → HTTP %s\n' "$id" "$code"
      printf '%s %s %s\n' "$id" "$code" "$decision" >> "$decisions"
      printf '%s\n' "$id" >> "$handled"
    done < <(approval_ids "$raw")

    if [ $((SECONDS - started)) -ge "$RUN_TIMEOUT" ]; then
      printf '  ! run 超过 %ss 仍未结束，中止 curl\n' "$RUN_TIMEOUT"
      kill "$curl_pid" 2>/dev/null || true
      break
    fi
    sleep "$POLL_INTERVAL"
  done

  wait "$curl_pid" 2>/dev/null
  RUN_RC=$?
  RUN_CODE="$(cat "$codef" 2>/dev/null)"
  if [ -z "$RUN_CODE" ]; then RUN_CODE="000"; fi
  RUN_RAW="$raw"
  RUN_SSE="$sse"
  RUN_STEPS="$steps"
  RUN_HEADERS="$hdrs"
  RUN_DECISIONS="$decisions"
  tr -d '\r' < "$raw" > "$sse"
  sse_step_lines "$sse" > "$steps"
}

# ── Preflight ────────────────────────────────────────────────────────────────
section "Preflight"
if ! curl -sS --max-time 5 -o /dev/null "$BASE_URL/" >/dev/null 2>&1; then
  echo "✗ Studio 不可达：${BASE_URL}（请先运行 pnpm dev）" >&2
  exit 2
fi
if ! curl -sS --max-time 5 -o /dev/null "$CODEPILOT_MCP_URL" >/dev/null 2>&1; then
  echo "! CodePilot 不可达：${CODEPILOT_MCP_URL}（第 2/3 项用 ops server，不依赖它；若启用了 codepilot 请检查 3001）" >&2
fi
if [ ! -d "$ROOT/node_modules/@modelcontextprotocol/server-filesystem" ]; then
  echo "! 未找到 @modelcontextprotocol/server-filesystem（第 4 项 filesystem 会失败，请先 pnpm install）" >&2
fi
echo "  base=$BASE_URL"
echo "  auth=ACCESS_CODE 已配置（值隐藏）"
echo "  run_timeout=${RUN_TIMEOUT}s · poll=${POLL_INTERVAL}s"
echo "  说明：本脚本会真实发起 3 次 Agent run（模型调用计费）"

# ── 1. 登录 ──────────────────────────────────────────────────────────────────
section "1. 登录：错误口令 → 401；正确口令 → 200 + cookie"
: > "$COOKIE_JAR"
code="$(http POST "$BASE_URL/api/login" -H 'Content-Type: application/json' -d '{"code":"qa-m5-wrong-code"}')"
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
if [ "$code" = "200" ] && [ "${cookie_lines:-0}" -gt 0 ]; then
  pass "1b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP 200 · ms_auth 已写入 jar（值隐藏）"
else
  fail "1b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP $code · jar ms_auth 行数=${cookie_lines:-0}"
fi

# ── 2. deploy staging：审批 → 批准 → 执行 → done ────────────────────────────
section "2. ops deploy（staging）→ approval_required → 批准 → 执行 → done"
APPROVE_BODY='{"task":"部署 v1.2.3 到 staging","serverIds":["ops"]}'
run_with_approvals approve approve-first "$APPROVE_BODY"

AP_CTYPE="$(header_value "$RUN_HEADERS" content-type)"
AP_BYTES="$(wc -c < "$RUN_SSE" | tr -d ' ')"
if [ "$RUN_CODE" = "200" ] && [[ "$AP_CTYPE" == text/event-stream* ]]; then
  pass "2a" "POST /api/runs（ops deploy）→ 200 + text/event-stream" "HTTP 200 · ${AP_CTYPE} · SSE ${AP_BYTES}B · curl_rc=${RUN_RC}"
else
  fail "2a" "POST /api/runs（ops deploy）→ 200 + text/event-stream" "HTTP ${RUN_CODE} · ctype=${AP_CTYPE:-无} · curl_rc=${RUN_RC} · $(head -n 1 "$TMP_DIR/approve.curl.err" 2>/dev/null | cut -c1-100)"
fi

AP_REQ_COUNT="$(sse_event_count "$RUN_SSE" approval_required)"
AP_DATA="$(sse_data_after "$RUN_SSE" approval_required)"
AP_ID="$(printf '%s' "$AP_DATA" | grep -o '"approvalId":"ap_[0-9]*"' | head -n 1 | cut -d'"' -f4)"
AP_TOOL="$(printf '%s' "$AP_DATA" | grep -o '"tool":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
AP_RISK="$(printf '%s' "$AP_DATA" | grep -o '"risk":"[a-z]*"' | head -n 1 | cut -d'"' -f4)"
if [ "$AP_REQ_COUNT" -ge 1 ] && [ -n "$AP_ID" ] && [ "$AP_TOOL" = "deploy" ] && [ "$AP_RISK" = "high" ]; then
  pass "2b" "SSE approval_required（deploy / high / 含 approvalId）" "event=approval_required ×${AP_REQ_COUNT} · id=${AP_ID} · tool=${AP_TOOL} · risk=${AP_RISK}"
else
  fail "2b" "SSE approval_required（deploy / high / 含 approvalId）" "count=${AP_REQ_COUNT} · id=${AP_ID:-未解析} · tool=${AP_TOOL:-未解析} · risk=${AP_RISK:-未解析}"
fi

if grep -q ' 200 approve$' "$RUN_DECISIONS" 2>/dev/null; then
  pass "2c" "POST /api/approvals/<id> {approve} → 200" "decisions=$(tr '\n' ' ' < "$RUN_DECISIONS")"
else
  fail "2c" "POST /api/approvals/<id> {approve} → 200" "审批决定记录为空（未收到 approval_required？）· SSE ${AP_BYTES}B"
fi

AP_DECISION_COUNT="$(count_step_type "$RUN_STEPS" approval_decision)"
AP_DECISION_LINES="$(grep '"type":"approval_decision"' "$RUN_STEPS" | grep '"decision":"approve"' || true)"
if [ -n "$AP_DECISION_LINES" ]; then
  pass "2d" "trace approval_decision=approve" "$(printf '%s' "$AP_DECISION_LINES" | head -n 1 | cut -c1-150)"
else
  fail "2d" "trace approval_decision=approve" "step 事件中未找到 approve 决定（step 事件数=$(wc -l < "$RUN_STEPS" | tr -d ' ')）"
fi

AP_TOOL_RESULTS="$(grep '"type":"tool_result"' "$RUN_STEPS" | grep '"tool":"deploy"' || true)"
if [ -n "$AP_TOOL_RESULTS" ] && printf '%s' "$AP_TOOL_RESULTS" | grep -q 'staging'; then
  pass "2e" "批准后 deploy 执行：tool_result 含 staging" "$(printf '%s' "$AP_TOOL_RESULTS" | head -n 1 | cut -c1-150)"
else
  fail "2e" "批准后 deploy 执行：tool_result 含 staging" "deploy tool_result 行数=$(printf '%s' "$AP_TOOL_RESULTS" | grep -c . || true)"
fi

AP_DONE="$(sse_data_after "$RUN_SSE" done)"
AP_DONE_COUNT="$(sse_event_count "$RUN_SSE" done)"
AP_TOKENS="$(printf '%s' "$AP_DONE" | grep -o '"tokens":[0-9]*' | head -n 1 | cut -d: -f2)"
if [ "$(sse_event_count "$RUN_SSE" done)" -ge 1 ] && printf '%s' "$AP_DONE" | grep -q '"status":"done"'; then
  pass "2f" "SSE done + status=done（批准后 run 正常结束）" "done ×$(sse_event_count "$RUN_SSE" done) · tokens=${AP_TOKENS:-未解析}"
else
  fail "2f" "SSE done + status=done（批准后 run 正常结束）" "done ×$(sse_event_count "$RUN_SSE" done) · curl_rc=${RUN_RC} · SSE ${AP_BYTES}B"
fi

# ── 3. deploy staging：审批 → 拒绝 → 不执行，trace deny + error ─────────────
section "3. ops deploy（staging）→ approval_required → 拒绝 → 不执行 → trace deny + error"
run_with_approvals deny deny "$APPROVE_BODY"

DN_CTYPE="$(header_value "$RUN_HEADERS" content-type)"
DN_BYTES="$(wc -c < "$RUN_SSE" | tr -d ' ')"
if [ "$RUN_CODE" = "200" ] && [[ "$DN_CTYPE" == text/event-stream* ]]; then
  pass "3a" "POST /api/runs（拒绝场景）→ 200 + text/event-stream" "HTTP 200 · ${DN_CTYPE} · SSE ${DN_BYTES}B · curl_rc=${RUN_RC}"
else
  fail "3a" "POST /api/runs（拒绝场景）→ 200 + text/event-stream" "HTTP ${RUN_CODE} · ctype=${DN_CTYPE:-无} · curl_rc=${RUN_RC}"
fi

DN_REQ_COUNT="$(sse_event_count "$RUN_SSE" approval_required)"
DN_DATA="$(sse_data_after "$RUN_SSE" approval_required)"
DN_ID="$(printf '%s' "$DN_DATA" | grep -o '"approvalId":"ap_[0-9]*"' | head -n 1 | cut -d'"' -f4)"
DN_DECISION_SUMMARY="$(tr '\n' ' ' < "$RUN_DECISIONS" 2>/dev/null)"
if [ "$DN_REQ_COUNT" -ge 1 ] && grep -q ' 200 deny$' "$RUN_DECISIONS" 2>/dev/null; then
  pass "3b" "SSE approval_required → POST deny → 200" "event=approval_required ×${DN_REQ_COUNT} · id=${DN_ID:-未解析} · decisions=$(tr '\n' ' ' < "$RUN_DECISIONS")"
else
  fail "3b" "SSE approval_required → POST deny → 200" "count=${DN_REQ_COUNT} · id=${DN_ID:-未解析} · decisions=$(tr '\n' ' ' < "$RUN_DECISIONS" 2>/dev/null)"
fi

DN_DECISION_COUNT="$(count_step_type "$RUN_STEPS" approval_decision)"
DN_DECISION_LINES="$(grep '"type":"approval_decision"' "$RUN_STEPS" | grep '"decision":"deny"' || true)"
if [ -n "$DN_DECISION_LINES" ]; then
  pass "3c" "trace approval_decision=deny" "$(printf '%s' "$DN_DECISION_LINES" | head -n 1 | cut -c1-150)"
else
  fail "3c" "trace approval_decision=deny" "step 事件中未找到 deny 决定（step 事件数=$(wc -l < "$RUN_STEPS" | tr -d ' ')）"
fi

DN_ERROR_COUNT="$(count_step_type "$RUN_STEPS" error)"
DN_ERROR_LINES="$(grep '"type":"error"' "$RUN_STEPS" | grep '"tool":"deploy"' | grep '已拒绝执行' || true)"
if [ -n "$DN_ERROR_LINES" ]; then
  pass "3d" "trace error 含「已拒绝执行 deploy」" "$(printf '%s' "$DN_ERROR_LINES" | head -n 1 | cut -c1-150)"
else
  fail "3d" "trace error 含「已拒绝执行 deploy」" "step error 事件=$(grep '"type":"error"' "$RUN_STEPS" | wc -l | tr -d ' ')"
fi

DN_DEPLOY_RESULTS="$(grep '"type":"tool_result"' "$RUN_STEPS" | grep '"tool":"deploy"' || true)"
DN_DEPLOY_RESULT_COUNT=0
if [ -n "$DN_DEPLOY_RESULTS" ]; then DN_DEPLOY_RESULT_COUNT="$(printf '%s' "$DN_DEPLOY_RESULTS" | grep -c .)"; fi
if [ -z "$DN_DEPLOY_RESULTS" ]; then
  pass "3e" "拒绝后没有 deploy 的成功 tool_result（工具未执行）" "deploy tool_result 行数=0"
else
  fail "3e" "拒绝后没有 deploy 的成功 tool_result（工具未执行）" "出现 deploy tool_result：$(printf '%s' "$DN_DEPLOY_RESULTS" | head -n 1 | cut -c1-120)"
fi

DN_DONE="$(sse_data_after "$RUN_SSE" done)"
if [ "$(sse_event_count "$RUN_SSE" done)" -ge 1 ] && printf '%s' "$DN_DONE" | grep -q '"status":"done"'; then
  pass "3f" "拒绝后 run 继续并 done" "done ×$(sse_event_count "$RUN_SSE" done) · tokens=$(printf '%s' "$DN_DONE" | grep -o '"tokens":[0-9]*' | head -n 1 | cut -d: -f2)"
else
  fail "3f" "拒绝后 run 继续并 done" "done ×$(sse_event_count "$RUN_SSE" done) · curl_rc=${RUN_RC} · SSE ${DN_BYTES}B"
fi

# ── 4. write_file：策略直接 deny，不弹审批 ──────────────────────────────────
section "4. filesystem write_file → 策略直接 deny（不弹审批，trace error 含「策略拒绝」）"
WRITE_BODY='{"task":"把 hello 写到 sandbox/x.txt","serverIds":["filesystem"]}'
run_with_approvals write deny "$WRITE_BODY"

WR_CTYPE="$(header_value "$RUN_HEADERS" content-type)"
WR_BYTES="$(wc -c < "$RUN_SSE" | tr -d ' ')"
if [ "$RUN_CODE" = "200" ] && [[ "$WR_CTYPE" == text/event-stream* ]]; then
  pass "4a" "POST /api/runs（filesystem write_file）→ 200 + text/event-stream" "HTTP 200 · ${WR_CTYPE} · SSE ${WR_BYTES}B · curl_rc=${RUN_RC}"
else
  fail "4a" "POST /api/runs（filesystem write_file）→ 200 + text/event-stream" "HTTP ${RUN_CODE} · ctype=${WR_CTYPE:-无} · curl_rc=${RUN_RC}"
fi

WR_APPROVALS="$(sse_event_count "$RUN_SSE" approval_required)"
WR_DECISIONS="$(count_step_type "$RUN_STEPS" approval_decision)"
if [ "$WR_APPROVALS" -eq 0 ] && [ "$WR_DECISIONS" -eq 0 ]; then
  pass "4b" "没有 approval_required / approval_decision（写文件直接 deny，不弹审批）" "approval_required=0 · approval_decision=0"
else
  fail "4b" "没有 approval_required / approval_decision（写文件直接 deny，不弹审批）" "approval_required=${WR_APPROVALS} · approval_decision=${WR_DECISIONS}"
fi

WR_ERROR_COUNT="$(count_step_type "$RUN_STEPS" error)"
WR_ERROR_LINES="$(grep '"type":"error"' "$RUN_STEPS" | grep '"tool":"write_file"' | grep '策略拒绝' || true)"
if [ -n "$WR_ERROR_LINES" ]; then
  pass "4c" "trace error 含「策略拒绝」" "$(printf '%s' "$WR_ERROR_LINES" | head -n 1 | cut -c1-150)"
else
  fail "4c" "trace error 含「策略拒绝」" "step error 事件=$(grep '"type":"error"' "$RUN_STEPS" | wc -l | tr -d ' ') · tools=$(grep '"type":"error"' "$RUN_STEPS" | grep -o '"tool":"[^"]*"' | tr '\n' ' ')"
fi

WR_TOOL_RESULTS="$(grep '"type":"tool_result"' "$RUN_STEPS" | grep '"tool":"write_file"' || true)"
WR_TOOL_RESULT_COUNT=0
if [ -n "$WR_TOOL_RESULTS" ]; then WR_TOOL_RESULT_COUNT="$(printf '%s' "$WR_TOOL_RESULTS" | grep -c .)"; fi
if [ -z "$WR_TOOL_RESULTS" ]; then
  pass "4d" "没有 write_file 的成功 tool_result（策略拒绝了执行）" "write_file tool_result 行数=0"
else
  fail "4d" "没有 write_file 的成功 tool_result（策略拒绝了执行）" "出现 write_file tool_result：$(printf '%s' "$WR_TOOL_RESULTS" | head -n 1 | cut -c1-120)"
fi

# ── 5. approvals API 状态码 ─────────────────────────────────────────────────
section "5. approvals API：404 / 401 / 409 / 400 / 200"

code="$(http POST "$BASE_URL/api/approvals/nope" \
  -H 'Content-Type: application/json' -d '{"decision":"approve"}' -b "$COOKIE_JAR")"
if [ "$code" = "404" ]; then
  pass "5a" "POST /api/approvals/nope → 404" "HTTP 404 · $(body_snippet 60)"
else
  fail "5a" "POST /api/approvals/nope → 404" "HTTP $code · $(http_detail "$code")"
fi

code="$(http POST "$BASE_URL/api/approvals/nope" \
  -H 'Content-Type: application/json' -d '{"decision":"approve"}')"
if [ "$code" = "401" ]; then
  pass "5b" "POST /api/approvals/nope（无 cookie）→ 401" "HTTP 401 · $(body_snippet 40)"
else
  fail "5b" "POST /api/approvals/nope（无 cookie）→ 401" "HTTP $code · $(http_detail "$code")"
fi

if [ -n "$AP_ID" ]; then
  code="$(http POST "$BASE_URL/api/approvals/$AP_ID" \
    -H 'Content-Type: application/json' -d '{"decision":"deny"}' -b "$COOKIE_JAR")"
  if [ "$code" = "409" ]; then
    pass "5c" "重复决定已处理的审批单 → 409" "POST /api/approvals/${AP_ID} → 409 · $(body_snippet 90)"
  else
    fail "5c" "重复决定已处理的审批单 → 409" "HTTP $code · $(http_detail "$code")"
  fi
else
  fail "5c" "重复决定已处理的审批单 → 409" "没有可用的 approved 审批单 id（第 2 步未拿到 approvalId）"
fi

if [ -n "$AP_ID" ]; then
  code="$(http POST "$BASE_URL/api/approvals/$AP_ID" \
    -H 'Content-Type: application/json' -d '{"decision":"maybe"}' -b "$COOKIE_JAR")"
  if [ "$code" = "400" ]; then
    pass "5d" "decision 非法 → 400" "POST /api/approvals/${AP_ID} {decision:maybe} → 400 · $(body_snippet 90)"
  else
    fail "5d" "decision 非法 → 400" "HTTP $code · $(http_detail "$code")"
  fi
fi

if [ -n "$AP_ID" ]; then
  code="$(http GET "$BASE_URL/api/approvals/$AP_ID" -b "$COOKIE_JAR")"
  if [ "$code" = "200" ] && grep -q '"status":"approved"' "$BODY"; then
    pass "5e" "GET /api/approvals/<id> → 200 + status=approved" "HTTP 200 · $(grep -o '"status":"[^"]*"' "$BODY" | head -n 1)"
  else
    fail "5e" "GET /api/approvals/<id> → 200 + status=approved" "HTTP $code · $(http_detail "$code")"
  fi
fi

# ── 6. 汇总 ─────────────────────────────────────────────────────────────────
section "SSE / 审批摘要"
echo "  第 2 步（批准）: SSE=${AP_BYTES}B · approval_required=${AP_REQ_COUNT} · approvalId=${AP_ID:-未解析}"
echo "    trace: approval_decision=${AP_DECISION_COUNT}（approve=${AP_DECISION_LINES:+是}）· done=${AP_DONE_COUNT} · tokens=${AP_TOKENS:-未解析}"
echo "    deploy tool_result（含 staging）=${AP_TOOL_RESULTS:+是}"
echo "  第 3 步（拒绝）: approval_required=${DN_REQ_COUNT} · decisions=${DN_DECISION_SUMMARY:-（无）}"
echo "    trace: approval_decision=${DN_DECISION_COUNT} · error=${DN_ERROR_COUNT} · deploy tool_result=${DN_DEPLOY_RESULT_COUNT}"
echo "  第 4 步（写文件策略拒绝）: approval_required=${WR_APPROVALS} · error=${WR_ERROR_COUNT} · write_file tool_result=${WR_TOOL_RESULT_COUNT}"

section "结果汇总"
printf '%-4s %-60s %-6s %s\n' "#" "检查项" "结果" "证据"
printf '%s\n' "-------------------------------------------------------------------------------------------------------------------------------------"
i=0
while [ "$i" -lt "${#RESULT_IDS[@]}" ]; do
  printf '%-4s %-60s %-6s %s\n' "${RESULT_IDS[$i]}" "${RESULT_LABELS[$i]}" "${RESULT_STATUSES[$i]}" "${RESULT_EVIDENCES[$i]}"
  i=$((i + 1))
done
printf '\nPASS=%d FAIL=%d\n' "$PASS_COUNT" "$FAIL_COUNT"

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "结果：FAIL —— 逐项证据见上表（提示：ops/filesystem server 未启动、模型未按预期调用工具都会导致失败）。"
  exit 1
fi

echo "结果：PASS —— M5 策略 + 审批端到端冒烟全部通过。"
exit 0
