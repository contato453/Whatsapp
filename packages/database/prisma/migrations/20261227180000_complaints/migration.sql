-- RECLAMAÇÕES — o agente revisor que lê as conversas toda noite.
--
-- Por que existe: o escritório quer saber toda semana quem reclamou, separado
-- em CS e Financeiro, sem alguém reler as conversas. O Quality avalia o
-- ATENDENTE em conversas escolhidas à mão; aqui a pergunta é outra e a leitura
-- roda sozinha.
--
-- Nasce DESLIGADO: sem linha em "complaint_settings" nada é lido, nada custa e
-- nada sai no WhatsApp. Só acrescenta tabelas; nenhuma existente muda.
--
-- O consumo entra em tipo próprio, pelo motivo de sempre: somado ao
-- atendimento, o custo por turno de conversa deixaria de fechar.
ALTER TYPE "AiUsageKind" ADD VALUE 'complaints';

CREATE TABLE "complaint_settings" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "sendEnabled" BOOLEAN NOT NULL DEFAULT false,
    "heavyAlertEnabled" BOOLEAN NOT NULL DEFAULT true,
    "reportWeekday" INTEGER NOT NULL DEFAULT 1,
    "sendTime" TEXT NOT NULL DEFAULT '08:00',
    "model" TEXT,
    "excludedConversationIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "csConversationId" TEXT,
    "financeiroConversationId" TEXT,
    "lastNightlyDate" TEXT,
    "sendEnabledAt" TIMESTAMP(3),
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "complaint_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "complaint_monitored_instances" (
    "settingsId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    CONSTRAINT "complaint_monitored_instances_pkey" PRIMARY KEY ("settingsId","instanceId")
);

CREATE TABLE "complaint_viewers" (
    "settingsId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "areas" TEXT[],
    "reviewAreas" TEXT[],
    CONSTRAINT "complaint_viewers_pkey" PRIMARY KEY ("settingsId","userId")
);

CREATE TABLE "complaint_runs" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "failureReason" TEXT,
    "periodFrom" TIMESTAMP(3) NOT NULL,
    "periodTo" TIMESTAMP(3) NOT NULL,
    "model" TEXT,
    "conversationCount" INTEGER NOT NULL DEFAULT 0,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "complaintCount" INTEGER NOT NULL DEFAULT 0,
    "costMicros" INTEGER NOT NULL DEFAULT 0,
    "requestedById" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "complaint_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "complaint_read_marks" (
    "organizationId" TEXT NOT NULL,
    "chatKey" TEXT NOT NULL,
    "readUntil" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "complaint_read_marks_pkey" PRIMARY KEY ("organizationId","chatKey")
);

CREATE TABLE "complaints" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "runId" TEXT,
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "chatKey" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "conversationId" TEXT,
    "messageId" TEXT,
    "area" TEXT NOT NULL,
    "areaUncertain" BOOLEAN NOT NULL DEFAULT false,
    "severity" TEXT NOT NULL,
    "impact" TEXT NOT NULL,
    "situation" TEXT NOT NULL DEFAULT 'aberta',
    "companyKey" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "complainantName" TEXT,
    "reason" TEXT NOT NULL,
    "excerpt" TEXT NOT NULL,
    "handledByName" TEXT,
    "outcome" TEXT,
    "repeatCount" INTEGER NOT NULL DEFAULT 0,
    "fromAudio" BOOLEAN NOT NULL DEFAULT false,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "reviewStatus" TEXT NOT NULL DEFAULT 'pending',
    "reviewNote" TEXT,
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "alertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "complaints_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "complaint_deliveries" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'sending',
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "complaint_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "complaint_settings_organizationId_key" ON "complaint_settings"("organizationId");

CREATE INDEX "complaint_runs_organizationId_startedAt_idx" ON "complaint_runs"("organizationId", "startedAt");

CREATE INDEX "complaints_organizationId_isTest_area_occurredAt_idx" ON "complaints"("organizationId", "isTest", "area", "occurredAt");

CREATE INDEX "complaints_organizationId_chatKey_idx" ON "complaints"("organizationId", "chatKey");

CREATE UNIQUE INDEX "complaints_organizationId_isTest_dedupeKey_key" ON "complaints"("organizationId", "isTest", "dedupeKey");

CREATE UNIQUE INDEX "complaint_deliveries_organizationId_area_kind_key_key" ON "complaint_deliveries"("organizationId", "area", "kind", "key");

ALTER TABLE "complaint_settings" ADD CONSTRAINT "complaint_settings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_settings" ADD CONSTRAINT "complaint_settings_csConversationId_fkey" FOREIGN KEY ("csConversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "complaint_settings" ADD CONSTRAINT "complaint_settings_financeiroConversationId_fkey" FOREIGN KEY ("financeiroConversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "complaint_monitored_instances" ADD CONSTRAINT "complaint_monitored_instances_settingsId_fkey" FOREIGN KEY ("settingsId") REFERENCES "complaint_settings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_monitored_instances" ADD CONSTRAINT "complaint_monitored_instances_instanceId_fkey" FOREIGN KEY ("instanceId") REFERENCES "whatsapp_instances"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_viewers" ADD CONSTRAINT "complaint_viewers_settingsId_fkey" FOREIGN KEY ("settingsId") REFERENCES "complaint_settings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_viewers" ADD CONSTRAINT "complaint_viewers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_runs" ADD CONSTRAINT "complaint_runs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaint_read_marks" ADD CONSTRAINT "complaint_read_marks_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaints" ADD CONSTRAINT "complaints_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "complaints" ADD CONSTRAINT "complaints_runId_fkey" FOREIGN KEY ("runId") REFERENCES "complaint_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "complaints" ADD CONSTRAINT "complaints_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "complaints" ADD CONSTRAINT "complaints_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "complaint_deliveries" ADD CONSTRAINT "complaint_deliveries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
