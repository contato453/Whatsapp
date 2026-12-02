# Disparos em massa com imagem ou mensagem de voz — design curto

## Intenção
O escritório quer que a campanha de disparo leve, além do texto, **uma imagem**
(ex.: o cronograma do Workshop) **ou uma mensagem de voz gravada pelo microfone**
na própria tela da campanha. Áudio chega ao cliente como mensagem de voz (com a
onda), não como arquivo.

## Objetivos / não-objetivos
- Um anexo por campanha (imagem OU áudio), igual para todas as variações do texto.
- Áudio: só gravação pelo microfone, ouvir antes de salvar, regravar/remover.
- Imagem: upload do computador.
- Com anexo, o texto fica opcional.
- Não-objetivos: vídeo, documento, anexo por variação, upload de arquivo de áudio.
- Anti-objetivo: falhar em silêncio — áudio que não converte tem de falhar ao
  SALVAR, nunca no meio do disparo.

## Abordagens consideradas
1. **Anexo guardado na campanha, convertido uma vez no upload (ESCOLHIDA).**
   Igual à mídia da resposta rápida: `prepareOutboundAudio` roda no upload; o
   worker só lê o arquivo pronto do storage.
2. Converter a cada envio — mil ffmpegs, e falha de conversão vira "falha
   seguida" que pausa a campanha.
3. Usar uma resposta rápida com mídia — sai como arquivo, não como voz, e mexer
   nela mudaria a campanha sem ninguém ver.

## Como fica
- **Banco:** colunas novas em `BroadcastCampaign` — `mediaType` (`image|audio`),
  `mediaUrl` (chave do storage), `mediaMimeType`, `mediaFilename`,
  `mediaSeconds`. Migration aditiva.
- **API:** `POST /broadcast/campaigns/:id/media` (multipart; campo `kind`
  implícito pelo mime: imagem → image, áudio → gravação de microfone),
  `DELETE /broadcast/campaigns/:id/media`, `GET /broadcast/campaigns/:id/media`
  (para ouvir/ver na tela). Upload/remoção só em rascunho/agendada, chave
  `broadcast.campaign.manage`; leitura `broadcast.view`. Auditoria
  `broadcast.campaign_media_updated|removed`.
- **Envio (worker e teste):**
  - imagem → `sendMedia` com o texto resolvido como legenda (uma mensagem);
  - áudio → texto primeiro (se houver), depois `sendMedia` com
    `asVoiceNote: true` e `seconds`. Cada parte vira uma `Message` na Inbox.
  - Texto vazio + imagem = imagem sem legenda; texto vazio + áudio = só a voz.
- **Validação:** campanha sem texto e sem anexo não inicia (`nothing_to_say`);
  `message` passa a aceitar vazio.
- **Duplicar:** copia as colunas de mídia (o arquivo nunca é apagado do storage,
  então a chave pode ser compartilhada).
- **Tela:** bloco "Anexo (opcional)" no card "2. A mensagem": gravar voz
  (reaproveitando o gravador do composer, com rótulo "Usar este áudio") ou
  escolher imagem; prévia/player; remover. A prévia "Como um contato vê" mostra o
  anexo. O detalhe da campanha mostra o anexo. Aviso de que mesmo arquivo para
  muita gente é padrão reconhecível.

## Decisões do construtor (minhas)
- Ordem no áudio: texto antes, voz depois.
- Teto de 25 MB (o do anexo) e imagem só `image/*`.
- Áudio enviado pelo `instanceId` de storage `broadcast-<orgId>`.
