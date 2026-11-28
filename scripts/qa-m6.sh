#!/usr/bin/env bash
#
# M6 QA smoke —— Skill CRUD / 导出 / 带 skillId 的 run / 持久化提示（bash + curl + cookie jar）。
#
# 覆盖检查（13-M6-设计.md 第五、八节；任务 T20）：
#   1.  POST /api/login：错误口令 → 401；正确口令 → 200 + ms_auth cookie
#   2.  POST /api/skills 创建 "Code Explainer"（tools: codepilot search_code + read_file）
#       → 200/201 + skill.id；校验字段回显与 policy 默认值
#   3.  GET /api/skills 列表包含该 Skill；GET /api/skills/[id] 详情 200
#       PUT /api/skills/[id] 更新（name / description / policy / examples）→ 200，详情同步
#       GET /api/skills/[id]/export → 200 + application/json + Content-Disposition + 合法 JSON
#       DELETE /api/skills/[id] → 200；再 GET → 404
#   4.  创建第二个 Skill；POST /api/runs {skillId, task, serverIds:["codepilot"]}
#       → 读 SSE：run 事件含 runId/skillId、step 含「已加载 Skill」、done=done、
#         final 含 lib/tools.ts；GET /api/runs/[id] → 200 且含 skillId / events
#   5.  鉴权 / 校验：未登录 GET /api/skills → 401；空 name 创建 → 400；
#       未知 server 的工具 → 400；GET/DELETE 不存在的 Skill → 404
#   6.  持久化提示：GET /api/runs 列表含本次 run（DB 优先）；完整重启校验由 PM 执行
#
# 前置：
#   - Studio 在 3000 运行（pnpm dev），CodePilot 在 3001 运行（第 4 项依赖它）；
#   - .env.local 提供 ACCESS_CODE（shell 里显式同名变量优先，与 dev server 启动时一致）；
#   - DATABASE_URL 已配置且迁移 init_mcp 已应用（Skill 存 Neon Postgres）；
#   - 需要联网调用模型（deepseek-chat）：本脚本会真实发起 1 次 Agent run。
#
# 用法：
#   bash scripts/qa-m6.sh
#   BASE_URL=http://localhost:3000 RUN_TIMEOUT=300 bash scripts/qa-m6.sh
#   QA_M6_KEEP=1 bash scripts/qa-m6.sh    # 失败排查时保留临时目录（SSE 原文，不含秘密）
#
# 退出码：0 = 全部通过；1 = 有 FAIL；2 = 环境前置不满足（Studio / CodePilot / DB）。
# 本脚本不打印 ACCESS_CODE / cookie / 模型密钥明文；结束后清理创建的 Skill。

set -u
set -o pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

BASE_URL="${BASE_URL:-http://localhost:3000}"
CODEPILOT_MCP_URL="${CODEPILOT_MCP_URL:-http://localhost:3001/api/mcp}"
# 普通 API（登录 / Skill CRUD / 查询）超时。
HTTP_TIMEOUT="${HTTP_TIMEOUT:-30}"
# 一次 Agent run 的 SSE 超时（模型多步 + 工具调用，留足余量）。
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

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mcp-qa-m6.XXXXXX")"
COOKIE_JAR="$TMP_DIR/cookies.txt"
BODY="$TMP_DIR/body.json"
HEADERS="$TMP_DIR/headers.txt"
CURL_ERR="$TMP_DIR/curl.err"

SKILL_A_ID=""
SKILL_B_ID=""
RUN_ID=""
DB_WARMED=0

# 无论成功失败都清理本次创建的 Skill，避免污染共享 Neon。
cleanup() {
  if [ -s "$COOKIE_JAR" ]; then
    local id
    for id in "$SKILL_A_ID" "$SKILL_B_ID"; do
      [ -n "$id" ] || continue
      curl -sS --max-time 10 -o /dev/null -X DELETE \
        -b "$COOKIE_JAR" "$BASE_URL/api/skills/$id" >/dev/null 2>&1 || true
    done
  fi
  if [ "${QA_M6_KEEP:-0}" = "1" ]; then
    printf '  (临时目录已保留：%s)\n' "$TMP_DIR"
  else
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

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
#   json_get <file> <path>       例：json_get body.json skill.tools.length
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

# JSON 文件是否合法（0 = 合法）。
json_valid() {
  node -e '
    const fs = require("fs");
    JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  ' "$1" >/dev/null 2>&1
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

# 预检：Studio 可达（不可达 exit 2）；CodePilot 仅第 4 步需要。
preflight() {
  section "Preflight"
  if ! curl -sS --max-time 5 -o /dev/null "$BASE_URL/" >/dev/null 2>&1; then
    echo "✗ Studio 不可达：${BASE_URL}（请先运行 pnpm dev）" >&2
    exit 2
  fi
  local cp_code
  cp_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$CODEPILOT_MCP_URL" 2>/dev/null || true)"
  if [ -z "$cp_code" ] || [ "$cp_code" = "000" ]; then
    echo "✗ CodePilot 不可达：${CODEPILOT_MCP_URL}（第 4 步需要 codepilot server；请先启动 3001）" >&2
    exit 2
  fi
  echo "  base=$BASE_URL"
  echo "  codepilot=${CODEPILOT_MCP_URL}（HTTP ${cp_code}，非 000 即视为在线）"
  echo "  auth=ACCESS_CODE 已配置（值隐藏）"
  echo "  run_timeout=${RUN_TIMEOUT}s"
  echo "  说明：本脚本会真实发起 1 次 Agent run（模型调用计费），结束时清理创建的 Skill。"
}

# ── 1. DB 预热（Neon 冷启动 / 首次连接较慢；不计入 PASS/FAIL）────────────────
db_warmup() {
  section "1.5 DB 预热：GET /api/skills（Neon 冷启动重试，不计入 PASS/FAIL）"
  local attempt code
  for attempt in 1 2 3; do
    code="$(http GET "$BASE_URL/api/skills" -b "$COOKIE_JAR")"
    if [ "$code" = "200" ]; then
      DB_WARMED=1
      echo "  · 第 ${attempt} 次 GET /api/skills → HTTP 200（DB 已就绪）"
      return 0
    fi
    echo "  · 第 ${attempt} 次 GET /api/skills → HTTP ${code}（DB 冷启动 / 暂不可达，2s 后重试…）"
    sleep 2
  done
  echo "  ! DB 预热 3 次均未成功；继续执行，后续 DB 相关检查可能失败。"
}

# ── 1. 登录 ──────────────────────────────────────────────────────────────────
login_checks() {
  section "1. 登录：错误口令 → 401；正确口令 → 200 + cookie"
  : > "$COOKIE_JAR"
  local code cookie_lines
  code="$(http POST "$BASE_URL/api/login" -H 'Content-Type: application/json' -d '{"code":"qa-m6-wrong-code"}')"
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
}

# ── 2. 创建 Skill ───────────────────────────────────────────────────────────
create_skill_a() {
  section "2. POST /api/skills 创建 Code Explainer → 200/201 + id"
  local body code name tools_len deny_len examples_len
  body='{
    "name": "Code Explainer",
    "prompt": "用 search_code 找 readFileTool 并读 lib/tools.ts",
    "tools": [
      { "server": "codepilot", "name": "search_code" },
      { "server": "codepilot", "name": "read_file" }
    ]
  }'
  code="$(http POST "$BASE_URL/api/skills" -H 'Content-Type: application/json' -d "$body" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  # Neon 冷启动时首个 DB 写可能报「Can't reach database server」（500）：重试一次。
  if [ "$code" = "500" ] || [ "$code" = "000" ]; then
    echo "  · 首次创建 HTTP ${code}（Neon 冷启动 / 瞬时连接失败），2s 后重试…"
    sleep 2
    code="$(http POST "$BASE_URL/api/skills" -H 'Content-Type: application/json' -d "$body" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  fi
  if [ "$code" = "503" ]; then
    echo "✗ POST /api/skills → 503：数据库未配置（DATABASE_URL）或迁移未应用，环境不满足" >&2
    exit 2
  fi
  SKILL_A_ID="$(json_get "$BODY" skill.id 2>/dev/null || true)"
  name="$(json_get "$BODY" skill.name 2>/dev/null || true)"
  tools_len="$(json_get "$BODY" skill.tools.length 2>/dev/null || true)"
  deny_len="$(json_get "$BODY" skill.policy.deny.length 2>/dev/null || true)"
  examples_len="$(json_get "$BODY" skill.examples.length 2>/dev/null || true)"

  if { [ "$code" = "201" ] || [ "$code" = "200" ]; } && [ -n "$SKILL_A_ID" ]; then
    pass "2a" "POST /api/skills → 200/201 + skill.id" "HTTP $code · id=${SKILL_A_ID}"
  else
    fail "2a" "POST /api/skills → 200/201 + skill.id" "HTTP $code · $(http_detail "$code")"
    if [ "$DB_WARMED" = "0" ]; then
      echo "✗ POST /api/skills 失败且 DB 预热未成功：数据库不可达（Neon 冷启动 / 网络 / 配额），环境不满足" >&2
      exit 2
    fi
    return 0
  fi

  if [ "$name" = "Code Explainer" ] && [ "$tools_len" = "2" ]; then
    pass "2b" "创建响应回显 name / tools（2 个工具）" "name=${name} · tools=${tools_len}"
  else
    fail "2b" "创建响应回显 name / tools（2 个工具）" "name=${name:-未解析} · tools=${tools_len:-未解析}"
  fi

  if [ "$deny_len" = "0" ] && [ "$examples_len" = "0" ]; then
    pass "2c" "可选字段默认值：policy 空策略 / examples []" "deny=${deny_len} · requireApproval 未列 · examples=${examples_len}"
  else
    fail "2c" "可选字段默认值：policy 空策略 / examples []" "deny=${deny_len:-未解析} · examples=${examples_len:-未解析}"
  fi
}

# ── 3. 列表 / 详情 / 更新 / 导出 / 删除 ─────────────────────────────────────
crud_checks() {
  section "3. GET 列表 / GET 详情 / PUT 更新 / GET 导出 / DELETE"
  if [ -z "$SKILL_A_ID" ]; then
    fail "3a" "GET /api/skills 列表包含新建 Skill" "依赖 2a 的 skill.id，未取得，跳过"
    fail "3b" "GET /api/skills/[id] 详情 → 200" "依赖 2a 的 skill.id，未取得，跳过"
    fail "3c" "PUT /api/skills/[id] 更新 → 200" "依赖 2a 的 skill.id，未取得，跳过"
    fail "3d" "GET 详情同步更新后的字段" "依赖 2a 的 skill.id，未取得，跳过"
    fail "3e" "GET export → 200 + JSON + Content-Disposition" "依赖 2a 的 skill.id，未取得，跳过"
    fail "3f" "DELETE → 200；再 GET → 404" "依赖 2a 的 skill.id，未取得，跳过"
    return 0
  fi

  local code
  code="$(http GET "$BASE_URL/api/skills" -b "$COOKIE_JAR")"
  if [ "$code" = "200" ] && grep -q "\"id\":\"$SKILL_A_ID\"" "$BODY"; then
    pass "3a" "GET /api/skills 列表包含新建 Skill" "HTTP 200 · id=${SKILL_A_ID} 出现在列表"
  else
    fail "3a" "GET /api/skills 列表包含新建 Skill" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http GET "$BASE_URL/api/skills/$SKILL_A_ID" -b "$COOKIE_JAR")"
  local detail_name detail_tools
  detail_name="$(json_get "$BODY" skill.name 2>/dev/null || true)"
  detail_tools="$(json_get "$BODY" skill.tools.length 2>/dev/null || true)"
  if [ "$code" = "200" ] && [ "$detail_name" = "Code Explainer" ] && [ "$detail_tools" = "2" ]; then
    pass "3b" "GET /api/skills/[id] 详情 → 200" "HTTP 200 · name=${detail_name} · tools=${detail_tools}"
  else
    fail "3b" "GET /api/skills/[id] 详情 → 200" "HTTP $code · name=${detail_name:-未解析} · tools=${detail_tools:-未解析}"
  fi

  local put_body='{
    "name": "Code Explainer v2",
    "description": "QA M6 更新后的描述",
    "policy": { "deny": ["write_file"], "requireApproval": ["deploy"] },
    "examples": [ { "input": "readFileTool 在哪定义", "output": "lib/tools.ts:23" } ]
  }'
  code="$(http PUT "$BASE_URL/api/skills/$SKILL_A_ID" -H 'Content-Type: application/json' -d "$put_body" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  local put_name
  put_name="$(json_get "$BODY" skill.name 2>/dev/null || true)"
  if [ "$code" = "200" ] && [ "$put_name" = "Code Explainer v2" ]; then
    pass "3c" "PUT /api/skills/[id] 更新 → 200" "HTTP 200 · name=${put_name}"
  else
    fail "3c" "PUT /api/skills/[id] 更新 → 200" "HTTP $code · name=${put_name:-未解析} · $(http_detail "$code")"
  fi

  code="$(http GET "$BASE_URL/api/skills/$SKILL_A_ID" -b "$COOKIE_JAR")"
  local got_name got_deny got_examples
  got_name="$(json_get "$BODY" skill.name 2>/dev/null || true)"
  got_deny="$(json_get "$BODY" skill.policy.deny 2>/dev/null || true)"
  got_examples="$(json_get "$BODY" skill.examples.length 2>/dev/null || true)"
  if [ "$code" = "200" ] && [ "$got_name" = "Code Explainer v2" ] \
    && printf '%s' "$got_deny" | grep -q 'write_file' && [ "$got_examples" = "1" ]; then
    pass "3d" "GET 详情同步更新后的 name / policy / examples" "name=${got_name} · policy.deny=${got_deny} · examples=${got_examples}"
  else
    fail "3d" "GET 详情同步更新后的 name / policy / examples" "HTTP $code · name=${got_name:-未解析} · deny=${got_deny:-未解析} · examples=${got_examples:-未解析}"
  fi

  local content_type disposition export_name export_tools export_version
  code="$(http GET "$BASE_URL/api/skills/$SKILL_A_ID/export" -b "$COOKIE_JAR")"
  content_type="$(header_value "$HEADERS" content-type)"
  disposition="$(header_value "$HEADERS" content-disposition)"
  export_name="$(json_get "$BODY" name 2>/dev/null || true)"
  export_tools="$(json_get "$BODY" tools.length 2>/dev/null || true)"
  export_version="$(json_get "$BODY" version 2>/dev/null || true)"
  if [ "$code" = "200" ] && [[ "$content_type" == application/json* ]] \
    && printf '%s' "$disposition" | grep -qi 'attachment' \
    && printf '%s' "$disposition" | grep -qi 'filename' \
    && json_valid "$BODY" && [ "$export_name" = "Code Explainer v2" ] \
    && [ "$export_tools" = "2" ] && [ "$export_version" = "1" ]; then
    pass "3e" "GET export → 200 + JSON + Content-Disposition" "HTTP 200 · ${content_type} · ${disposition} · version=${export_version} · tools=${export_tools}"
  else
    fail "3e" "GET export → 200 + JSON + Content-Disposition" "HTTP $code · ctype=${content_type:-无} · disposition=${disposition:-无} · json_valid=$(json_valid "$BODY" && echo yes || echo no) · name=${export_name:-未解析} · tools=${export_tools:-未解析} · version=${export_version:-未解析}"
  fi

  code="$(http DELETE "$BASE_URL/api/skills/$SKILL_A_ID" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  local delete_ok
  delete_ok="$(grep -c '"ok":true' "$BODY" 2>/dev/null || true)"
  local code_after=000
  if [ "$code" = "200" ] && [ "${delete_ok:-0}" -gt 0 ]; then
    code_after="$(http GET "$BASE_URL/api/skills/$SKILL_A_ID" -b "$COOKIE_JAR")"
    if [ "$code_after" = "404" ]; then
      pass "3f" "DELETE → 200；再 GET → 404" "DELETE HTTP 200 · 后续 GET HTTP 404"
      SKILL_A_ID=""
    else
      fail "3f" "DELETE → 200；再 GET → 404" "DELETE HTTP 200 · 后续 GET HTTP ${code_after}（期望 404）"
    fi
  else
    fail "3f" "DELETE → 200；再 GET → 404" "DELETE HTTP $code · $(http_detail "$code")"
  fi
}

# ── 4. 第二个 Skill + 带 skillId 的 run（SSE）───────────────────────────────
run_checks() {
  section "4. 第二个 Skill + POST /api/runs {skillId} → SSE done + final 含 lib/tools.ts"
  local body code
  body='{
    "name": "QA M6 Run Skill",
    "prompt": "用 search_code 找 readFileTool 并读 lib/tools.ts，最后给出带行号的解释",
    "tools": [
      { "server": "codepilot", "name": "search_code" },
      { "server": "codepilot", "name": "read_file" }
    ]
  }'
  code="$(http POST "$BASE_URL/api/skills" -H 'Content-Type: application/json' -d "$body" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  SKILL_B_ID="$(json_get "$BODY" skill.id 2>/dev/null || true)"
  if { [ "$code" = "201" ] || [ "$code" = "200" ]; } && [ -n "$SKILL_B_ID" ]; then
    pass "4a" "创建第二个 Skill → 200/201 + id" "HTTP $code · id=${SKILL_B_ID}"
  else
    fail "4a" "创建第二个 Skill → 200/201 + id" "HTTP $code · $(http_detail "$code")"
    return 0
  fi

  local raw="$TMP_DIR/run.sse.raw" sse="$TMP_DIR/run.sse" steps="$TMP_DIR/run.steps"
  local hdrs="$TMP_DIR/run.headers" err="$TMP_DIR/run.curl.err" codef="$TMP_DIR/run.code"
  : > "$raw"; : > "$hdrs"; : > "$err"; : > "$codef"; : > "$steps"
  local run_body
  run_body="$(printf '{"skillId":"%s","task":"用 search_code 找 readFileTool 并读 lib/tools.ts","serverIds":["codepilot"]}' "$SKILL_B_ID")"
  printf '  · 发起带 skillId 的 run（SSE 最长等待 %ss）…\n' "$RUN_TIMEOUT"
  code="$(curl -sS -N --max-time "$RUN_TIMEOUT" \
    -o "$raw" -D "$hdrs" -w '%{http_code}' \
    -b "$COOKIE_JAR" -c "$COOKIE_JAR" -X POST "$BASE_URL/api/runs" \
    -H 'Content-Type: application/json' -d "$run_body" 2>"$err")" || code="000"
  tr -d '\r' < "$raw" > "$sse"
  sse_step_lines "$sse" > "$steps"

  local ctype bytes
  ctype="$(header_value "$hdrs" content-type)"
  bytes="$(wc -c < "$sse" | tr -d ' ')"
  if [ "$code" = "200" ] && [[ "$ctype" == text/event-stream* ]]; then
    pass "4b" "POST /api/runs（带 skillId）→ 200 + text/event-stream" "HTTP 200 · ${ctype} · SSE ${bytes}B"
  else
    fail "4b" "POST /api/runs（带 skillId）→ 200 + text/event-stream" "HTTP ${code} · ctype=${ctype:-无} · b=${bytes}B · $(head -n 1 "$err" 2>/dev/null | cut -c1-100)"
  fi

  local run_data
  run_data="$(sse_data_after "$sse" run)"
  RUN_ID="$(printf '%s' "$run_data" | grep -o '"runId":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
  if [ -n "$RUN_ID" ] && printf '%s' "$run_data" | grep -q "\"skillId\":\"$SKILL_B_ID\""; then
    pass "4c" "SSE run 事件含 runId + skillId" "runId=${RUN_ID} · skillId=${SKILL_B_ID}"
  else
    fail "4c" "SSE run 事件含 runId + skillId" "runId=${RUN_ID:-未解析} · run_data=$(printf '%s' "$run_data" | cut -c1-120)"
  fi

  local skill_plan_lines
  skill_plan_lines="$(grep '"text":"已加载 Skill' "$steps" 2>/dev/null || true)"
  if [ -n "$skill_plan_lines" ]; then
    pass "4d" "trace plan 含「已加载 Skill」" "$(printf '%s' "$skill_plan_lines" | head -n 1 | cut -c1-110)"
  else
    fail "4d" "trace plan 含「已加载 Skill」" "step 事件数=$(wc -l < "$steps" | tr -d ' ') · plan 事件=$(grep '"type":"plan"' "$steps" | wc -l | tr -d ' ')"
  fi

  local done_data done_count final_tokens
  done_data="$(sse_data_after "$sse" done)"
  done_count="$(sse_event_count "$sse" done)"
  final_tokens="$(printf '%s' "$done_data" | grep -o '"tokens":[0-9]*' | head -n 1 | cut -d: -f2)"
  if [ "$done_count" -ge 1 ] && printf '%s' "$done_data" | grep -q '"status":"done"'; then
    pass "4e" "SSE done + status=done" "done ×${done_count} · tokens=${final_tokens:-未解析} · SSE ${bytes}B"
  else
    fail "4e" "SSE done + status=done" "done ×${done_count} · SSE ${bytes}B · 最后事件=$(grep '^event:' "$sse" | tail -n 1)"
  fi

  if printf '%s' "$done_data" | grep -q 'lib/tools\.ts'; then
    pass "4f" "done.final 含 lib/tools.ts" "final 摘要=$(printf '%s' "$done_data" | grep -o '"final":"[^"]\{0,120\}' | head -n 1 | cut -c1-140)"
  else
    fail "4f" "done.final 含 lib/tools.ts" "final=$(printf '%s' "$done_data" | cut -c1-160)"
  fi

  if [ -z "$RUN_ID" ]; then
    fail "4g" "GET /api/runs/[id] → 200 + skillId + events" "依赖 4c 的 runId，未取得，跳过"
    return 0
  fi
  code="$(http GET "$BASE_URL/api/runs/$RUN_ID" -b "$COOKIE_JAR")"
  local detail_skill detail_events
  detail_skill="$(json_get "$BODY" skillId 2>/dev/null || true)"
  detail_events="$(json_get "$BODY" events.length 2>/dev/null || true)"
  if [ "$code" = "200" ] && [ "$detail_skill" = "$SKILL_B_ID" ] \
    && [ -n "$detail_events" ] && [ "$detail_events" -gt 0 ] 2>/dev/null; then
    pass "4g" "GET /api/runs/[id] → 200 + skillId + events" "HTTP 200 · skillId=${detail_skill} · events=${detail_events}"
  else
    fail "4g" "GET /api/runs/[id] → 200 + skillId + events" "HTTP $code · skillId=${detail_skill:-未解析} · events=${detail_events:-未解析} · $(http_detail "$code")"
  fi
}

# ── 5. 鉴权 / 校验 ─────────────────────────────────────────────────────────
auth_validation_checks() {
  section "5. 鉴权 / 校验：401 / 400 / 404"
  local code
  code="$(http GET "$BASE_URL/api/skills")"
  if [ "$code" = "401" ]; then
    pass "5a" "未登录 GET /api/skills → 401" "HTTP 401 · $(body_snippet 40)"
  else
    fail "5a" "未登录 GET /api/skills → 401" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http POST "$BASE_URL/api/skills" -H 'Content-Type: application/json' \
    -d '{"name":"","prompt":"p"}' -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  if [ "$code" = "400" ] && grep -q '"error"' "$BODY"; then
    pass "5b" "POST /api/skills 空 name → 400" "HTTP 400 · $(body_snippet 80)"
  else
    fail "5b" "POST /api/skills 空 name → 400" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http POST "$BASE_URL/api/skills" -H 'Content-Type: application/json' \
    -d '{"name":"Bad Server","prompt":"p","tools":[{"server":"no-such-server","name":"read_file"}]}' \
    -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  if [ "$code" = "400" ] && grep -q 'no-such-server' "$BODY"; then
    pass "5c" "POST /api/skills 未知 server → 400" "HTTP 400 · $(body_snippet 90)"
  else
    fail "5c" "POST /api/skills 未知 server → 400" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http GET "$BASE_URL/api/skills/skill_does_not_exist" -b "$COOKIE_JAR")"
  if [ "$code" = "404" ]; then
    pass "5d" "GET 不存在的 Skill → 404" "HTTP 404 · $(body_snippet 50)"
  else
    fail "5d" "GET 不存在的 Skill → 404" "HTTP $code · $(http_detail "$code")"
  fi

  code="$(http DELETE "$BASE_URL/api/skills/skill_does_not_exist" -b "$COOKIE_JAR" -c "$COOKIE_JAR")"
  if [ "$code" = "404" ]; then
    pass "5e" "DELETE 不存在的 Skill → 404" "HTTP 404 · $(body_snippet 50)"
  else
    fail "5e" "DELETE 不存在的 Skill → 404" "HTTP $code · $(http_detail "$code")"
  fi
}

# ── 6. 持久化提示（完整重启校验由 PM 执行）─────────────────────────────────
persistence_checks() {
  section "6. 持久化提示：GET /api/runs（DB 优先）包含本次 run"
  local code
  code="$(http GET "$BASE_URL/api/runs" -b "$COOKIE_JAR")"
  if [ -z "$RUN_ID" ]; then
    fail "6a" "GET /api/runs 包含本次 run（含 skillId）" "没有 runId（第 4 步未完成），跳过"
    return 0
  fi
  if [ "$code" = "200" ] && grep -q "\"id\":\"$RUN_ID\"" "$BODY" \
    && grep -q "\"skillId\":\"$SKILL_B_ID\"" "$BODY"; then
    pass "6a" "GET /api/runs 包含本次 run（含 skillId）" "HTTP 200 · run=${RUN_ID} · skillId=${SKILL_B_ID} 均出现在列表"
  else
    fail "6a" "GET /api/runs 包含本次 run（含 skillId）" "HTTP $code · run=${RUN_ID} · $(http_detail "$code")"
  fi
  echo "  说明：/api/runs 与 /api/runs/[id] 已是 DB-first（重启后回放）；"
  echo "        「杀掉 dev 进程重启后仍可读取」的完整重启验证由 PM 在 T22 执行。"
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
    echo "结果：FAIL —— 逐项证据见上表（提示：Studio/CodePilot 是否在线、DATABASE_URL/init_mcp、模型配额均会影响结果）。"
    exit 1
  fi

  echo "结果：PASS —— M6 Skill CRUD / 导出 / skillId run / 持久化提示冒烟全部通过。"
  exit 0
}

preflight
login_checks
db_warmup
create_skill_a
crud_checks
run_checks
auth_validation_checks
persistence_checks
summary
