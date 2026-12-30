-- Sessão longa, marcada pessoa a pessoa pelo administrador (o usuário próprio
-- do assistente). Nulo = prazo normal, que é o estado de todo mundo hoje:
-- nenhum login existente muda de comportamento.
ALTER TABLE "users" ADD COLUMN "longSessionSince" TIMESTAMP(3);
