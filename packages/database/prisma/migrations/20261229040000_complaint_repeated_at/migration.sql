-- Quando o cliente voltou a cobrar a mesma reclamação (relatório diário).
ALTER TABLE "complaints" ADD COLUMN "repeatedAt" TIMESTAMP(3);
