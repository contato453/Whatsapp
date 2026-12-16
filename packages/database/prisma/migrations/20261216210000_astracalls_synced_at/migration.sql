-- Marca da última releitura do AstraCalls, persistida (antes era memória e
-- cada deploy reimportava 30 dias). Nula = número nunca lido, que ganha a
-- importação completa no primeiro connect.
ALTER TABLE "whatsapp_instances" ADD COLUMN "astracallsSyncedAt" TIMESTAMP(3);

-- Número que já existe já teve o histórico importado (PR #120). Marca de uma
-- hora atrás: o connect logo depois do deploy relê só essa hora, em vez de
-- 30 dias de todos os números.
UPDATE "whatsapp_instances" SET "astracallsSyncedAt" = NOW() - INTERVAL '1 hour';
