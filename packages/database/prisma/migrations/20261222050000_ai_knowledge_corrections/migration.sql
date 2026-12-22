-- Correção de resposta da IA feita na conversa: a fonte de conhecimento
-- aponta para a mensagem da IA que foi corrigida. Só aditiva.
ALTER TABLE "ai_knowledge_sources" ADD COLUMN "correctedMessageId" TEXT;

CREATE UNIQUE INDEX "ai_knowledge_sources_correctedMessageId_key" ON "ai_knowledge_sources"("correctedMessageId");

ALTER TABLE "ai_knowledge_sources" ADD CONSTRAINT "ai_knowledge_sources_correctedMessageId_fkey" FOREIGN KEY ("correctedMessageId") REFERENCES "messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;
