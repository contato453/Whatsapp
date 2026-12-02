-- Anexo opcional da campanha de disparo: imagem ou mensagem de voz.
-- Só aditiva: campanha existente fica sem anexo, exatamente como era.
ALTER TABLE "broadcast_campaigns" ADD COLUMN "mediaType" TEXT;
ALTER TABLE "broadcast_campaigns" ADD COLUMN "mediaUrl" TEXT;
ALTER TABLE "broadcast_campaigns" ADD COLUMN "mediaMimeType" TEXT;
ALTER TABLE "broadcast_campaigns" ADD COLUMN "mediaFilename" TEXT;
ALTER TABLE "broadcast_campaigns" ADD COLUMN "mediaSeconds" INTEGER;
