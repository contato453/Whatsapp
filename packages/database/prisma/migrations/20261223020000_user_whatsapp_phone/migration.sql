-- WhatsApp pessoal da pessoa da equipe: a IA reconhece quem responde pelo
-- próprio celular e para de falar por cima (ver lib/team-phone.ts).
ALTER TABLE "users" ADD COLUMN "whatsappPhone" TEXT;
