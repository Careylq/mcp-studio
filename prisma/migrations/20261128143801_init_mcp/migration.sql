-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "McpSkill" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "prompt" TEXT NOT NULL,
    "tools" JSONB NOT NULL,
    "policy" JSONB,
    "examples" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpSkill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpRun" (
    "id" TEXT NOT NULL,
    "skillId" TEXT,
    "task" TEXT NOT NULL,
    "serverIds" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "final" TEXT,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "McpRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpTraceEvent" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "tool" TEXT,
    "args" JSONB,
    "result" JSONB,
    "text" TEXT,
    "latencyMs" INTEGER,
    "tokens" INTEGER,
    "error" TEXT,
    "approvalId" TEXT,
    "risk" TEXT,
    "reason" TEXT,
    "decision" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpTraceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpApproval" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "args" JSONB NOT NULL,
    "risk" TEXT NOT NULL,
    "reason" TEXT,
    "status" TEXT NOT NULL,
    "decision" TEXT,
    "timedOut" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "McpApproval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "McpSkill_updatedAt_idx" ON "McpSkill"("updatedAt");

-- CreateIndex
CREATE INDEX "McpRun_createdAt_idx" ON "McpRun"("createdAt");

-- CreateIndex
CREATE INDEX "McpRun_skillId_idx" ON "McpRun"("skillId");

-- CreateIndex
CREATE INDEX "McpTraceEvent_runId_idx" ON "McpTraceEvent"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "McpTraceEvent_runId_seq_key" ON "McpTraceEvent"("runId", "seq");

-- CreateIndex
CREATE INDEX "McpApproval_runId_idx" ON "McpApproval"("runId");

-- CreateIndex
CREATE INDEX "McpApproval_status_idx" ON "McpApproval"("status");

-- AddForeignKey
ALTER TABLE "McpTraceEvent" ADD CONSTRAINT "McpTraceEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "McpRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

