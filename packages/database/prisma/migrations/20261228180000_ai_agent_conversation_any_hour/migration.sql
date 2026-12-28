-- Conversa que o agente de IA atende A QUALQUER HORA, mesmo com o horário
-- dele limitado ao expediente (o grupo de teste do Lincoln, 28/12/2026).
-- Padrão falso: nenhuma conversa que já está na lista muda de comportamento.
ALTER TABLE "ai_agent_conversations" ADD COLUMN "anyHour" BOOLEAN NOT NULL DEFAULT false;
