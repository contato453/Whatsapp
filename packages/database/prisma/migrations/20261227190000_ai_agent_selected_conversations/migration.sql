-- Conversas escolhidas do agente de IA (os grupos do piloto).
-- Ligado `onlySelectedConversations`, o agente só atende as conversas da
-- lista; desligado (padrão de todo agente que já existe), a lista é ignorada.
ALTER TABLE "ai_agents" ADD COLUMN "onlySelectedConversations" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "ai_agent_conversations" (
    "agentId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "addedById" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_agent_conversations_pkey" PRIMARY KEY ("agentId","conversationId")
);

CREATE INDEX "ai_agent_conversations_conversationId_idx" ON "ai_agent_conversations"("conversationId");

ALTER TABLE "ai_agent_conversations" ADD CONSTRAINT "ai_agent_conversations_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "ai_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_agent_conversations" ADD CONSTRAINT "ai_agent_conversations_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_agent_conversations" ADD CONSTRAINT "ai_agent_conversations_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
