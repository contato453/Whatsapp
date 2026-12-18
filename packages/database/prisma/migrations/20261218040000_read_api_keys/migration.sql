-- Chave de LEITURA de máquina: acesso só de leitura às conversas, por HTTPS,
-- para um sistema de fora (o canal do Claude que estuda o atendimento). Não
-- abre porta de banco e não passa por login de pessoa. Guardamos só o sha256
-- da chave: o texto dela nunca entra no banco nem no repositório.
CREATE TABLE "read_api_keys" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenPrefix" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    -- Revogar é desativar (UPDATE ... SET "active" = false), nunca apagar.
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastUsedAt" TIMESTAMP(3),
    "usageCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "read_api_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "read_api_keys_tokenHash_key" ON "read_api_keys"("tokenHash");
CREATE INDEX "read_api_keys_organizationId_idx" ON "read_api_keys"("organizationId");

ALTER TABLE "read_api_keys" ADD CONSTRAINT "read_api_keys_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A primeira chave já nasce aqui, porque não há tela para criá-la e daqui não
-- se chega ao banco da VPS. Vai só o HASH: quem tem o texto é o canal que o
-- gerou. Fica na organização mais antiga (o escritório é a única); instalação
-- sem organização não ganha linha nenhuma.
INSERT INTO "read_api_keys" ("id", "organizationId", "name", "tokenPrefix", "tokenHash", "updatedAt")
SELECT gen_random_uuid()::text, "id", 'Canal Claude (leitura do atendimento)', 'azvr_bFg7xLzW',
       '59c13452462bb9a11004ed288122c32cef461d97fc172ac1a26094e7b4650182', CURRENT_TIMESTAMP
FROM "organizations"
ORDER BY "createdAt" ASC
LIMIT 1;
