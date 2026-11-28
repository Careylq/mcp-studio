#!/usr/bin/env bash
#
# Sprint 1 QA smoke —— Studio 鉴权 / CodePilot token / ops 守卫 / MCP 会话复用。
#
# 覆盖检查：
#   1. GET  /studio                    无 cookie → 302/307 跳转 /login
#   2. GET  /api/mcp/servers           无 cookie → 401
#   3a POST /api/login                 错误口令 → 401
#   3b POST /api/login                 正确口令 → 200 + Set-Cookie ms_auth
#   4. GET  /api/mcp/servers           带 cookie → 200
#   5. POST /api/mcp/servers/demo/call add(2,3) → 200 且 content.text = "5"
#   6. GET  /api/mcp/servers/codepilot/tools 带 cookie → 200 且含 search_code
#   7a POST CodePilot /api/mcp         无 token → 401
#   7b POST CodePilot /api/mcp         Bearer token → 非 401
#   8a POST /api/mcp/ops               无 token → 401（T5；未合入时记 PENDING）
#   8b POST /api/mcp/ops               Bearer token → 非 401
#   9. POST /api/mcp/servers/ops/call  deploy → 200（Studio 会话转发 MCP_TOKEN）
#   10. npx tsx scripts/session-smoke.ts → exit 0（HTTP + stdio 会话复用）
#
# 前置：
#   - Studio 在 3000 运行（pnpm dev），CodePilot 在 3001 运行（检查 6/7 需要）；
#   - .env.local 提供 ACCESS_CODE / MCP_TOKEN（与 dev server 启动时一致）。
#
# 用法：
#   bash scripts/qa-smoke.sh
#   BASE_URL=http://localhost:3000 CODEPILOT_MCP_URL=http://localhost:3001/api/mcp bash scripts/qa-smoke.sh
#   QA_T5_EXPECTED=1 bash scripts/qa-smoke.sh    # T5 已合入：ops 未受保护时判 FAIL
#
# 退出码：0 = 全部通过（或仅 T5 为已知 PENDING）；1 = 有 FAIL；2 = 环境前置不满足。
# 本脚本不打印 ACCESS_CODE / MCP_TOKEN / cookie 明文。

set -u
set -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

BASE_URL="${BASE_URL:-http://localhost:3000}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL:-http://localhost:3001/api/mcp}"
HTTP_TIMEOUT="${HTTP_TIMEOUT:-60}"
BASE_URL="${BASE_URL%/}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL%/}"

# ── 加载本地环境变量（与 Next.js dev 同样读取 .env.local；显式 export 优先）──
SHELL_ACCESS_CODE="${ACCESS_CODE:-}"
SHELL_MCP_TOKEN="${MCP_TOKEN:-}"
if [ -f "$ROOT/.env.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env.local"
  set +a
fi
if [ -n "$SHELL_ACCESS_CODE" ]; then ACCESS_CODE="$SHELL_ACCESS_CODE"; fi
if [ -n "$SHELL_MCP_TOKEN" ]; then MCP_TOKEN="$SHELL_MCP_TOKEN"; fi
# 本仓库约定的本地开发口令（见 .env.local）；缺失时回退，仅供本地 QA。
ACCESS_CODE="${ACCESS_CODE:-dev-code}"
MCP_TOKEN="${MCP_TOKEN:-dev-token}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mcp-qa-smoke.XXXXXX")"
COOKIE_JAR="$TMP_DIR/cookies.txt"
BODY="$TMP_DIR/body.txt"
HEADERS="$TMP_DIR/headers.txt"
CURL_ERR="$TMP_DIR/curl.err"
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
  printf '%s %-4s %-56s [%-7s] %s\n' "$mark" "$id" "$label" "$status" "$evidence"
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

MCP_HEADERS=(
  -H 'Content-Type: application/json'
  -H 'Accept: application/json, text/event-stream'
)
MCP_INIT_BODY='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"qa-smoke","version":"0.1.0"}}}'
MCP_LIST_BODY='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# ── Preflight ────────────────────────────────────────────────────────────────
section "Preflight"
if ! curl -sS --max-time 5 -o /dev/null "$BASE_URL/" >/dev/null 2>&1; then
  echo "✗ Studio 不可达：${BASE_URL}（请先运行 pnpm dev）" >&2
  exit 2
fi
if ! curl -sS --max-time 5 -o /dev/null "$CODEPILOT_MCP_URL" >/dev/null 2>&1; then
  echo "! CodePilot 不可达：${CODEPILOT_MCP_URL}（检查 6/7 将失败；请在 3001 启动 CodePilot）" >&2
fi
echo "  base=$BASE_URL"
echo "  codepilot=$CODEPILOT_MCP_URL"
echo "  auth=ACCESS_CODE 已配置（值隐藏）"
echo "  token=MCP_TOKEN 已配置（值隐藏）"

# ── 1. /studio 未登录跳转 ────────────────────────────────────────────────────
section "1. /studio 未登录 → 跳转 /login"
code="$(http GET "$BASE_URL/studio")"
location="$(header_value location)"
if { [ "$code" = "307" ] || [ "$code" = "302" ]; } && [[ "$location" == *"/login"* ]]; then
  pass "1" "GET /studio（无 cookie）→ 302/307 /login" "HTTP $code → ${location:-（无 Location）}"
else
  fail "1" "GET /studio（无 cookie）→ 302/307 /login" "HTTP $code · Location=${location:-无} · $(http_detail "$code")"
fi

# ── 2. API 未登录 401 ────────────────────────────────────────────────────────
section "2. /api/mcp/servers 未登录 → 401"
code="$(http GET "$BASE_URL/api/mcp/servers")"
if [ "$code" = "401" ]; then
  pass "2" "GET /api/mcp/servers（无 cookie）→ 401" "HTTP 401 · $(body_snippet 40)"
else
  fail "2" "GET /api/mcp/servers（无 cookie）→ 401" "HTTP $code · $(http_detail "$code")"
fi

# ── 3. /api/login ────────────────────────────────────────────────────────────
section "3. POST /api/login 错误口令 → 401；正确口令 → 200 + cookie"
code="$(http POST "$BASE_URL/api/login" -H 'Content-Type: application/json' -d '{"code":"qa-wrong-code"}')"
if [ "$code" = "401" ]; then
  pass "3a" "POST /api/login（错误口令）→ 401" "HTTP 401"
else
  fail "3a" "POST /api/login（错误口令）→ 401" "HTTP $code · $(http_detail "$code")"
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
  pass "3b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP 200 · Set-Cookie ms_auth 已写入 jar（值隐藏）"
else
  fail "3b" "POST /api/login（正确口令）→ 200 + cookie" "HTTP $code · jar ms_auth 行数=${cookie_lines:-0}"
fi

# ── 4. 带 cookie 访问 server 列表 ────────────────────────────────────────────
section "4. /api/mcp/servers 登录后 → 200"
code="$(http GET "$BASE_URL/api/mcp/servers" -b "$COOKIE_JAR")"
if [ "$code" = "200" ]; then
  server_ids="$(grep -o '"id":"[^"]*"' "$BODY" 2>/dev/null | cut -d'"' -f4 | tr '\n' ' ' || true)"
  pass "4" "GET /api/mcp/servers（带 cookie）→ 200" "HTTP 200 · ids: ${server_ids:-（未解析）}"
else
  fail "4" "GET /api/mcp/servers（带 cookie）→ 200" "HTTP $code · $(http_detail "$code")"
fi

# ── 5. demo add(2,3) ─────────────────────────────────────────────────────────
section "5. demo add(2,3) → content.text = 5"
code="$(http POST "$BASE_URL/api/mcp/servers/demo/call" -b "$COOKIE_JAR" \
  -H 'Content-Type: application/json' -d '{"name":"add","args":{"a":2,"b":3}}')"
if [ "$code" = "200" ] && grep -Eq '"text":[[:space:]]*"5"' "$BODY"; then
  pass "5" "POST demo/call add(2,3) → 200 + text=5" "HTTP 200 · content.text=5"
else
  fail "5" "POST demo/call add(2,3) → 200 + text=5" "HTTP $code · $(http_detail "$code")"
fi

# ── 6. codepilot tools（需要 CodePilot :3001 + MCP_TOKEN 转发）───────────────
section "6. codepilot tools 含 search_code"
code="$(http GET "$BASE_URL/api/mcp/servers/codepilot/tools" -b "$COOKIE_JAR")"
if [ "$code" = "200" ] && grep -q 'search_code' "$BODY"; then
  pass "6" "GET servers/codepilot/tools → 200 + search_code" "HTTP 200 · tools 含 search_code"
else
  fail "6" "GET servers/codepilot/tools → 200 + search_code" "HTTP $code · $(http_detail "$code")"
fi

# ── 7. CodePilot /api/mcp token 校验 ─────────────────────────────────────────
section "7. CodePilot /api/mcp token 校验"
code="$(http POST "$CODEPILOT_MCP_URL" "${MCP_HEADERS[@]}" -d "$MCP_INIT_BODY")"
if [ "$code" = "401" ]; then
  pass "7a" "CodePilot /api/mcp（无 token）→ 401" "HTTP 401"
else
  fail "7a" "CodePilot /api/mcp（无 token）→ 401" "HTTP $code · $(http_detail "$code")"
fi

code="$(http POST "$CODEPILOT_MCP_URL" "${MCP_HEADERS[@]}" \
  -H "Authorization: Bearer $MCP_TOKEN" -d "$MCP_INIT_BODY")"
if [ "$code" != "401" ] && [ "$code" != "000" ]; then
  pass "7b" "CodePilot /api/mcp（Bearer token）→ 非 401" "HTTP ${code}（带 token 已放行）"
else
  fail "7b" "CodePilot /api/mcp（Bearer token）→ 非 401" "HTTP $code · $(http_detail "$code")"
fi

# ── 8. Studio /api/mcp/ops 守卫（T5）────────────────────────────────────────
section "8. /api/mcp/ops 无 token → 401（T5）"
code="$(http POST "$BASE_URL/api/mcp/ops" "${MCP_HEADERS[@]}" -d "$MCP_LIST_BODY")"
if [ "$code" = "401" ]; then
  pass "8a" "/api/mcp/ops（无 token）→ 401" "HTTP 401"
elif [ "$code" = "406" ] || [ "$code" = "200" ]; then
  if [ "${QA_T5_EXPECTED:-0}" = "1" ]; then
    fail "8a" "/api/mcp/ops（无 token）→ 401" "HTTP $code · 期望 401（QA_T5_EXPECTED=1，T5 应已合入）"
  else
    pending "8a" "/api/mcp/ops（无 token）→ 401" "HTTP $code · T5 守卫未合入，已知待办（合入后重跑）"
  fi
else
  fail "8a" "/api/mcp/ops（无 token）→ 401" "HTTP $code · $(http_detail "$code")"
fi

code="$(http POST "$BASE_URL/api/mcp/ops" "${MCP_HEADERS[@]}" \
  -H "Authorization: Bearer $MCP_TOKEN" -d "$MCP_LIST_BODY")"
if [ "$code" != "401" ] && [ "$code" != "000" ]; then
  pass "8b" "/api/mcp/ops（Bearer token）→ 非 401" "HTTP ${code}（带 token 已放行）"
else
  fail "8b" "/api/mcp/ops（Bearer token）→ 非 401" "HTTP $code · $(http_detail "$code")"
fi

# ── 9. Studio 侧 ops deploy（会话转发 MCP_TOKEN）────────────────────────────
section "9. Studio ops/call deploy → 200"
code="$(http POST "$BASE_URL/api/mcp/servers/ops/call" -b "$COOKIE_JAR" \
  -H 'Content-Type: application/json' \
  -d '{"name":"deploy","args":{"env":"staging","version":"v1"}}')"
if [ "$code" = "200" ] && grep -q 'staging' "$BODY"; then
  pass "9" "POST servers/ops/call deploy → 200" "HTTP 200 · content.text 含 staging"
else
  fail "9" "POST servers/ops/call deploy → 200" "HTTP $code · $(http_detail "$code")"
fi

# ── 10. MCP 会话复用 ─────────────────────────────────────────────────────────
section "10. 会话复用（scripts/session-smoke.ts）"
SESSION_LOG="$TMP_DIR/session-smoke.log"
( cd "$ROOT" && MCP_BASE_URL="$BASE_URL" npx tsx scripts/session-smoke.ts ) >"$SESSION_LOG" 2>&1
SESSION_RC=$?
if [ "$SESSION_RC" -eq 0 ]; then
  reuse="$(grep -E 'listTools #1|listTools #2' "$SESSION_LOG" 2>/dev/null | head -n 2 | tr '\n' ' ' || true)"
  pass "10" "npx tsx scripts/session-smoke.ts → exit 0" "exit=0 · ${reuse:-复用断言通过}（见 session-smoke 输出）"
else
  fail "10" "npx tsx scripts/session-smoke.ts → exit 0" "exit=${SESSION_RC}（日志尾部见下）"
  echo "  --- session-smoke 日志尾部 ---"
  tail -n 15 "$SESSION_LOG" 2>/dev/null | sed 's/^/  /'
fi

# ── 汇总 ─────────────────────────────────────────────────────────────────────
section "结果汇总"
printf '%-4s %-54s %-8s %s\n' "#" "检查项" "结果" "证据"
printf '%s\n' "--------------------------------------------------------------------------------------------------------------------------"
i=0
while [ "$i" -lt "${#RESULT_IDS[@]}" ]; do
  printf '%-4s %-54s %-8s %s\n' "${RESULT_IDS[$i]}" "${RESULT_LABELS[$i]}" "${RESULT_STATUSES[$i]}" "${RESULT_EVIDENCES[$i]}"
  i=$((i + 1))
done
printf '\nPASS=%d FAIL=%d PENDING=%d\n' "$PASS_COUNT" "$FAIL_COUNT" "$PENDING_COUNT"

if [ "$FAIL_COUNT" -gt 0 ]; then
  echo "结果：FAIL —— 逐项证据见上表。"
  exit 1
fi
if [ "$PENDING_COUNT" -gt 0 ]; then
  echo "结果：PASS（含 $PENDING_COUNT 项已知待办：T5 /api/mcp/ops 守卫尚未合入）"
  echo "提示：T5 合入后重跑：QA_T5_EXPECTED=1 bash scripts/qa-smoke.sh"
  exit 0
fi

echo "结果：PASS —— Sprint 1 冒烟全部通过。"
exit 0
