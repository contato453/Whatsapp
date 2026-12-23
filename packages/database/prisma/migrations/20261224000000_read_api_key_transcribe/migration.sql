-- Pedir transcrição de áudio é uma permissão À PARTE da leitura: transcrever
-- gasta o crédito da IA. Toda chave nasce sem ela.
ALTER TABLE "read_api_keys" ADD COLUMN "canTranscribe" BOOLEAN NOT NULL DEFAULT false;

-- Só a chave do canal que faz o estudo do atendimento passa a poder, a pedido
-- do escritório. Achada pelo hash, como em 20261218040000_read_api_keys. Para
-- tirar: UPDATE "read_api_keys" SET "canTranscribe" = false.
UPDATE "read_api_keys" SET "canTranscribe" = true
WHERE "tokenHash" = '59c13452462bb9a11004ed288122c32cef461d97fc172ac1a26094e7b4650182';
