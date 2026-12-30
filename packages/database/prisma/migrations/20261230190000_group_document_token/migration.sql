-- Token que só manda PDF, e só num grupo. A coluna nasce nula: todo token
-- existente continua fazendo exatamente o que fazia.
ALTER TABLE "integration_tokens" ADD COLUMN "documentConversationId" TEXT;

-- CASCADE, e não SET NULL: sem o grupo, a coluna nula transformaria um token
-- preso a um grupo num token que escreve para qualquer telefone.
ALTER TABLE "integration_tokens" ADD CONSTRAINT "integration_tokens_documentConversationId_fkey"
    FOREIGN KEY ("documentConversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Um PDF por grupo e por chave ("minhas-pendencias-2026-12-31"). A linha é
-- gravada ANTES do envio: é ela que impede o mesmo arquivo de sair duas vezes.
CREATE TABLE "group_document_deliveries" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'sending',
    "filename" TEXT NOT NULL,
    "messageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_document_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "group_document_deliveries_conversationId_key_key" ON "group_document_deliveries"("conversationId", "key");

ALTER TABLE "group_document_deliveries" ADD CONSTRAINT "group_document_deliveries_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "group_document_deliveries" ADD CONSTRAINT "group_document_deliveries_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
