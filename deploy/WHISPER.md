# Transcrição de áudio no próprio servidor (Whisper)

Troca opcional da transcrição de áudio da OpenAI pelo Whisper rodando na VPS.
O código já está no sistema; este passo a passo é o que liga na produção
(stack `azvchat2`, cujo compose fica FORA do Git — ver CLAUDE.md §11).

## O que muda

- O áudio do cliente (atendimento por IA, Quality, Maya e a transcrição de
  áudios antigos) passa a ser transcrito na VPS, sem custo de API.
- Fica mais lento: cerca de 35 s para um áudio de 30 s, um por vez.
- Se o serviço estiver fora do ar ou ocupado demais, o áudio vai para a
  OpenAI sozinho (log `local_transcription_fallback`).
- A gravação de ligação continua sempre na OpenAI.
- Memória: até ~2,5 GB enquanto o modelo está carregado (teto de 3 GB no
  container). Depois de 30 min sem áudio o modelo sai da memória e volta em
  poucos segundos no próximo áudio. Disco: ~1,5 GB do modelo, num volume.

## Ligar (na VPS, em /root/Whatsapp-ajustes)

1. No `docker-compose.azvchat2.yml`, acrescente o serviço (mesma rede da API):

   ```yaml
     azvwhisper:
       build:
         context: services/whisper
       environment:
         WHISPER_MODEL: medium
         WHISPER_THREADS: "1"
         WHISPER_IDLE_UNLOAD_MINUTES: "30"
       volumes:
         - whisper_models:/models
       mem_limit: 3g
       cpus: 1
       cpu_shares: 256
       restart: unless-stopped
   ```

   e, no bloco `volumes:` do fim, `whisper_models:`.

2. No `environment:` do serviço `azvapi` (é uma allowlist), acrescente:

   ```yaml
         LOCAL_TRANSCRIPTION_URL: ${LOCAL_TRANSCRIPTION_URL:-}
   ```

   e no `.env.azvchat2`: `LOCAL_TRANSCRIPTION_URL=http://azvwhisper:9000`.

3. Suba: `docker compose -f docker-compose.azvchat2.yml --env-file .env.azvchat2 up -d --build`.
   O primeiro áudio baixa o modelo (~1,5 GB, cerca de 1 minuto).

4. Na tela **Configurações → Inteligência artificial → Configurações gerais**,
   em "Quem transcreve os áudios", escolha **Servidor do escritório** e salve.
   A linha abaixo da escolha diz se o servidor está no ar.

## Testar

- Mande um áudio no Grupo teste de Lincoln (o agente de teste ouve áudio).
- A bolha mostra a transcrição; em **Consumo e limites**, a linha de
  transcrição aparece com o modelo `whisper-medium (servidor)` e custo zero.
- `docker logs azvchat2-azvwhisper-1 --tail 20` mostra `transcribed` com o
  tempo (sem o texto).

## Voltar para a OpenAI

- Na mesma tela, escolha **OpenAI** e salve. Vale na hora, sem deploy.
- Para liberar a memória de vez: `docker compose -f docker-compose.azvchat2.yml stop azvwhisper`.
  Com o serviço parado e a escolha ainda em "Servidor", o áudio vai para a
  OpenAI pelo caminho de reserva, então nada fica sem transcrição.
