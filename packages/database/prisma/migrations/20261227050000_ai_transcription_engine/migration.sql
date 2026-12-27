-- Quem transcreve o áudio do cliente: a OpenAI (padrão, como sempre foi) ou o
-- Whisper do próprio servidor. Nasce "openai" para nada mudar no deploy: a troca
-- é uma escolha feita depois, na tela de Configurações gerais da IA.
ALTER TABLE "ai_settings" ADD COLUMN "transcriptionEngine" TEXT NOT NULL DEFAULT 'openai';
