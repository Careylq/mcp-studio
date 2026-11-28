/**
 * Prisma CLI 配置（Prisma 6.19 起支持）。
 *
 * Prisma CLI 不会自动读取 Next.js 的 `.env.local`，所以这里显式用 dotenv 加载：
 * 先 `.env.local`（本地真实配置，已被 .gitignore 忽略），再回退 `.env`。
 * 只影响 CLI（migrate / generate / studio），Next.js 运行时仍由 Next 自己加载 env。
 *
 * 注意：本项目的 schema 与 CodePilot 共用一个 Neon 库，但迁移目录只有 MCP 的表；
 * 共享库只跑 `prisma migrate deploy`，不要跑 `prisma migrate dev`（会判 drift）。
 */
import { config } from "dotenv";

config({ path: ".env.local" });
config();

import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  engine: "classic",
  datasource: {
    url: env("DATABASE_URL"),
  },
});
