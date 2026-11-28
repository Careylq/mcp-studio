# MCP Studio 部署指南（需要你来做）

> 代码侧已适配：Vercel Hobby 60s、Vercel 上禁用 stdio、URL fallback。
> 你只需要：建 GitHub 仓库 → 配 Vercel 环境变量 → Deploy → 回填 `MCP_BASE_URL`。

---

## 0. 前置

| 项 | 值 |
|---|---|
| GitHub | `Careylq` |
| Vercel | Hobby（免费） |
| Neon | 已有 `DATABASE_URL`（与 CodePilot 同库，`Mcp*` 表已建） |
| CodePilot | 已部署：`https://codepilot-nu.vercel.app` |
| Studio 目录 | `~/Desktop/mcp-studio` |

---

## 1. 建 GitHub 仓库并推送

1. GitHub → New repository → 名称 `mcp-studio` → **不要**勾 README / .gitignore → Create。
2. 终端：

```bash
cd ~/Desktop/mcp-studio
git remote add origin https://github.com/Careylq/mcp-studio.git
git branch -M main
git push -u origin main
```

> 如果已经 add 过 origin，用 `git remote set-url origin ...`。

---

## 2. 给 CodePilot 加 `MCP_TOKEN`

Studio 调 CodePilot 的 `/api/mcp` 需要 Bearer。

1. Vercel → `codepilot` 项目 → Settings → Environment Variables
2. 新增 `MCP_TOKEN`，值用随机串（例：`openssl rand -hex 24`）
3. **记下这个值**，Studio 要用同一个
4. Deployments → 最新 → Redeploy

---

## 3. Vercel 导入 Studio

1. Vercel → Add New → Project → 选 `mcp-studio`
2. Framework Preset：Next.js（自动识别）
3. Root Directory：`.`；Build Command：`pnpm build`；Install：`pnpm install`
4. **Environment Variables（Production）**：

| Key | 值 | 说明 |
|---|---|---|
| `ACCESS_CODE` | 你的访问口令（例 `mcpstudio2026`） | 登录用 |
| `MCP_TOKEN` | 与 CodePilot **完全相同** | Studio→CodePilot / ops |
| `DATABASE_URL` | Neon 连接串（pooled） | 与 CodePilot 同库 |
| `CODEPILOT_MCP_URL` | `https://codepilot-nu.vercel.app/api/mcp` | 项目一 |
| `OPENAI_API_KEY` | 你的 DeepSeek key | 模型 |
| `OPENAI_BASE_URL` | `https://api.deepseek.com/v1` | |
| `MODEL` | `deepseek-chat` | |
| `MCP_BASE_URL` | **先留空**，首次部署后回填 | demo/ops 自调用 |

> 第一次部署时 `MCP_BASE_URL` 不填也没关系：代码会回退到 `VERCEL_URL`，demo/ops 仍可用。

5. Deploy。

---

## 4. 首次部署后回填 `MCP_BASE_URL`

1. 复制 Studio 的 Production URL（例 `https://mcp-studio-xxxx.vercel.app`）
2. Vercel → Studio → Settings → Environment Variables → `MCP_BASE_URL` = 该 URL
3. Deployments → Redeploy

---

## 5. 验证（5 分钟）

1. 打开 `https://<studio>/` → 应跳 `/login`
2. 输入 `ACCESS_CODE` → 进入
3. `/studio`：server 列表应有 **demo / ops / codepilot**（**没有 filesystem**，Vercel 无子进程）
4. `/skills`：新建一个 Skill（工具选 `demo:add`）→ 保存 → 导出
5. `/runs?skillId=<id>`：任务写 “用 add 计算 2+3” → 应走 `add` → final “5”
6. `/observability`：能看到 runs/tokens/P95
7. 未登录直接开 `/api/skills` → 401

---

## 6. Vercel 上的限制（必须知道）

| 限制 | 影响 | 对策 |
|---|---|---|
| Hobby 函数最长 **60s** | 长任务/审批等待会被截断 | 演示用短任务；审批 50s 内点 |
| 无子进程 | filesystem stdio 不可用 | 已自动禁用；本地仍可用 |
| Neon 冷启动 | 首查可能 500 / 慢 | 先打开 `/observability` 热身 |
| 共享 CodePilot 库 | `Mcp*` 表隔离 | 生产建议独立库 |
| 模型/DB 成本 | 每次 run 消耗 tokens | 演示少跑 |

---

## 7. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| Build 失败 `prisma generate` | 构建环境没 `DATABASE_URL` | Vercel env 补上，Redeploy |
| `Can't reach database server` | Neon 休眠/网络 | 重试；先热身 |
| `/studio` codepilot 401 | `MCP_TOKEN` 不一致 | 两个项目改成同一个值，Redeploy |
| `/studio` 没有 filesystem | Vercel 无子进程 | 预期行为 |
| `/runs` 504 | 任务超过 60s | 换短任务；或升级 Pro |
| `/api/skills` 401 | 未登录 | 先 `/login` |

---

## 8. 部署完成后告诉我

把 **Studio Production URL** 发我，我更新 README 的 Live Demo、把部署地址写进简历/复盘，并做最后的 20 分钟讲述稿与 90 秒录屏脚本。
