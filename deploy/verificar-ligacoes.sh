#!/usr/bin/env bash
# ==============================================================
# Checagem geral das LIGAÇÕES (discador e chamada recebida).
#
# POR QUE ISTO EXISTE: a ligação atravessa cinco peças, e o sintoma na
# tela ("não funciona") é o mesmo em todas — o painel fica em
# "Chamando…", ou atende mudo, ou a chamada recebida nem avisa. Cada peça
# tem remédio diferente, e só olhando uma por uma se sabe qual quebrou:
#
#   1. API (azvapi) configurada com o AstraCalls      → .env.azvchat2
#   2. AstraCalls (wacalls) de pé e respondendo         → stack astracalls
#   3. sessão do número ABERTA no AstraCalls            → QR / pareamento
#   4. stream SSE /api/events ligado                    → é por ele que chegam
#      "tocando", "atendida", "encerrada" e a chamada recebida; sem ele a
#      discagem SAI, mas a tela nunca sabe que o cliente atendeu
#   5. UDP aberto até o wacalls                         → o ÁUDIO é WebRTC
#      direto navegador ⇄ AstraCalls; sinalização ok e UDP fechado = ligação
#      que conecta e ninguém se ouve
#
# É SOMENTE LEITURA: não reinicia, não disca, não muda nada. Não imprime
# chave nem telefone. Pode rodar com o escritório trabalhando.
#
#   bash deploy/verificar-ligacoes.sh
# ==============================================================
set -uo pipefail

RAIZ="${DEPLOY_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
COMPOSE="${DEPLOY_COMPOSE:-docker-compose.azvchat2.yml}"
ENV_FILE="${DEPLOY_ENV_FILE:-.env.azvchat2}"
SERVICO_API="${DEPLOY_API_SERVICE:-azvapi}"
CONTAINER_ASTRA="${ASTRACALLS_CONTAINER:-wacalls}"
DESDE="${DESDE:-24h}"

cd "$RAIZ" || { echo "ERRO: não consegui entrar em $RAIZ"; exit 1; }

titulo() { printf '\n== %s ==\n' "$1"; }
ok()     { printf '  OK    %s\n' "$1"; }
falta()  { printf '  FALTA %s\n' "$1"; PENDENCIAS=$((PENDENCIAS + 1)); }
aviso()  { printf '  nota  %s\n' "$1"; }
PENDENCIAS=0

# Mesma guarda do verificar.sh: fora do clone de trabalho, tudo o que vier
# depois descreveria a stack morta (CLAUDE.md §11).
for arquivo in "$COMPOSE" "$ENV_FILE"; do
  if [ ! -f "$arquivo" ]; then
    echo "ERRO: $arquivo não existe em $RAIZ (clone errado? confira com 'docker compose ls')."
    exit 1
  fi
done
compose() { docker compose -f "$COMPOSE" --env-file "$ENV_FILE" "$@"; }
api_exec() { compose exec -T "$SERVICO_API" "$@"; }

# ---------------------------------------------------------------
titulo "1. API configurada para o AstraCalls"
if ! compose ps --status running "$SERVICO_API" 2>/dev/null | grep -q "$SERVICO_API"; then
  falta "o container da API ($SERVICO_API) não está rodando"
else
  provider="$(api_exec printenv WHATSAPP_PROVIDER 2>/dev/null | tr -d '\r')"
  if [ "$provider" = "astracalls" ]; then
    ok "WHATSAPP_PROVIDER=astracalls"
  else
    falta "WHATSAPP_PROVIDER='${provider:-vazio}' — sem 'astracalls' o botão Ligar responde 'não suporta chamadas'"
  fi
  for var in ASTRACALLS_API_URL ASTRACALLS_API_KEY ASTRACALLS_WEBHOOK_URL ASTRACALLS_WEBHOOK_SECRET; do
    if [ -n "$(api_exec printenv "$var" 2>/dev/null | tr -d '\r')" ]; then ok "$var definida"
    else falta "$var vazia dentro do container (está no $ENV_FILE E no bloco environment: do compose?)"; fi
  done
  aviso "ASTRACALLS_API_URL = $(api_exec printenv ASTRACALLS_API_URL 2>/dev/null | tr -d '\r')"
fi

# ---------------------------------------------------------------
titulo "2 e 3. AstraCalls respondendo e sessões abertas (visto de DENTRO da API)"
# Node já está na imagem da API: a consulta sai do mesmo lugar que as
# ligações saem, com a mesma chave, e a chave nunca aparece no terminal.
api_exec node -e '
const base = (process.env.ASTRACALLS_API_URL || "").replace(/\/+$/, "");
const key = process.env.ASTRACALLS_API_KEY || "";
if (!base || !key) { console.log("  FALTA sem URL ou chave, nada a consultar"); process.exit(0); }
const t = AbortSignal.timeout(8000);
fetch(base + "/api/sessions", { headers: { "X-API-Key": key }, signal: t })
  .then(async (r) => {
    if (r.status === 401 || r.status === 403) { console.log("  FALTA AstraCalls recusou a CHAVE (HTTP " + r.status + ")"); return; }
    if (!r.ok) { console.log("  FALTA AstraCalls respondeu HTTP " + r.status); return; }
    console.log("  OK    AstraCalls respondeu HTTP " + r.status);
    const body = await r.json().catch(() => ({}));
    const list = Array.isArray(body.sessions) ? body.sessions : Array.isArray(body) ? body : [];
    if (!list.length) console.log("  FALTA nenhuma sessão no AstraCalls");
    for (const s of list) {
      const state = s.state ?? s.status ?? "?";
      const mark = state === "open" ? "OK   " : "FALTA";
      console.log("  " + mark + " sessão " + String(s.id ?? "?").slice(0, 8) + "… (" + (s.name ?? "") + "): estado " + state + (state === "open" ? "" : " — número sem conexão; reconecte pela tela Conexões"));
    }
  })
  .catch((e) => console.log("  FALTA AstraCalls inalcançável a partir da API: " + (e.cause?.code ?? e.name ?? e)));
' 2>&1 || falta "não consegui rodar a consulta dentro da API"

# ---------------------------------------------------------------
titulo "4. Stream de eventos (SSE) — por onde chegam tocando/atendida/encerrada"
api_exec node -e '
const base = (process.env.ASTRACALLS_API_URL || "").replace(/\/+$/, "");
const key = process.env.ASTRACALLS_API_KEY || "";
if (!base || !key) process.exit(0);
const c = new AbortController();
setTimeout(() => c.abort(), 6000);
fetch(base + "/api/events?clientId=verificacao", { headers: { "X-API-Key": key, Accept: "text/event-stream" }, signal: c.signal })
  .then((r) => { console.log(r.ok ? "  OK    /api/events abre (HTTP " + r.status + ")" : "  FALTA /api/events respondeu HTTP " + r.status); c.abort(); })
  .catch((e) => { if (e.name !== "AbortError") console.log("  FALTA /api/events não abriu: " + (e.cause?.code ?? e.name)); });
' 2>&1

LOGS="$(compose logs --no-color --since "$DESDE" "$SERVICO_API" 2>/dev/null)"
conta() { printf '%s\n' "$LOGS" | grep -c "$1" ; }
ultimo() { printf '%s\n' "$LOGS" | grep "$1" | tail -1 | grep -o '"time":[0-9]*' | cut -d: -f2; }
conectou="$(conta '"event":"astracalls_sse_connected"')"
erros="$(conta '"event":"astracalls_sse_error"')"
aviso "nas últimas $DESDE: SSE conectou $conectou vez(es), caiu $erros vez(es)"
t_con="$(ultimo '"event":"astracalls_sse_connected"')"
t_err="$(ultimo '"event":"astracalls_sse_error"')"
if [ -n "$t_err" ] && { [ -z "$t_con" ] || [ "$t_err" -gt "$t_con" ]; }; then
  falta "o ÚLTIMO evento do SSE foi uma queda, sem reconexão depois — a tela não vai saber quando o cliente atende"
  printf '%s\n' "$LOGS" | grep '"event":"astracalls_sse_error"' | tail -3 | sed 's/^/        /'
elif [ "$conectou" -eq 0 ]; then
  aviso "nenhuma conexão do SSE no log de $DESDE (normal se a API não reiniciou nesse período)"
else
  ok "SSE conectado (sem queda depois da última conexão)"
fi

# ---------------------------------------------------------------
titulo "Ligações nas últimas $DESDE (log da API, sem telefone)"
aviso "discadas: $(conta '"step":"dialed"')   recusadas ao discar: $(conta '"event":"astracalls_call_start_failed"')"
aviso "eventos do AstraCalls: incoming $(conta '"step":"incoming"') · call-status $(conta '"step":"call-status"') · call-ended $(conta '"step":"call-ended"')"
aviso "avisos de chamada recebida enviados à tela: $(conta '"event":"call_incoming_emitted"')"
for evento in astracalls_call_start_failed astracalls_call_unknown_reason astracalls_call_without_peer astracalls_sse_handle_failed; do
  n="$(conta "\"event\":\"$evento\"")"
  if [ "$n" -gt 0 ]; then
    falta "$evento apareceu $n vez(es); últimas:"
    printf '%s\n' "$LOGS" | grep "\"event\":\"$evento\"" | tail -3 | sed 's/^/        /'
  fi
done
discadas="$(conta '"step":"dialed"')"
status_evts=$(( $(conta '"step":"call-status"') + $(conta '"step":"call-ended"') ))
if [ "$discadas" -gt 0 ] && [ "$status_evts" -eq 0 ]; then
  falta "houve discagem mas NENHUM call-status/call-ended voltou: o SSE não está entregando eventos de chamada"
fi
aviso "atendidas (call-status connected): $(conta '"status":"connected"')"

# Linha do tempo, com HORA, das últimas ligações. É ela que separa os casos que
# o resto não separa: "dialed" seguido de "hangup_requested" em 1 a 3 segundos
# é o navegador desistindo sozinho (o áudio não montou e ele desliga para o
# cliente não ficar tocando à toa); dezenas de segundos de "ringing" antes do
# hangup é gente que cansou de esperar; "connected" é que o cliente atendeu.
aviso "linha do tempo das últimas ligações (hora de Brasília · id · passo · status · motivo):"
printf '%s\n' "$LOGS" | grep -E '"event":"(call_progress|astracalls_call_[a-z_]+)"' | tail -25 \
  | while IFS= read -r linha; do
      ms="$(printf '%s' "$linha" | grep -o '"time":[0-9]*' | head -1 | cut -d: -f2)"
      hora="$(TZ=America/Sao_Paulo date -d "@$(( ${ms:-0} / 1000 ))" +%d/%m\ %H:%M:%S 2>/dev/null)"
      id="$(printf '%s' "$linha" | grep -o '"callId":"[^"]*"' | cut -d'"' -f4 | cut -c1-6)"
      passo="$(printf '%s' "$linha" | grep -o '"step":"[^"]*"' | cut -d'"' -f4)"
      [ -z "$passo" ] && passo="$(printf '%s' "$linha" | grep -o '"event":"[^"]*"' | cut -d'"' -f4)"
      st="$(printf '%s' "$linha" | grep -o '"status":"[^"]*"' | cut -d'"' -f4)"
      mot="$(printf '%s' "$linha" | grep -o '"reason":"[^"]*"' | cut -d'"' -f4)"
      printf '        %s  %-6s  %-34s %-10s %s\n' "$hora" "$id" "$passo" "$st" "$mot"
    done

# ---------------------------------------------------------------
titulo "5. Caminho do ÁUDIO (WebRTC em UDP até o AstraCalls)"
if ! docker ps --format '{{.Names}}' | grep -q "$CONTAINER_ASTRA"; then
  falta "container do AstraCalls ('$CONTAINER_ASTRA') não está rodando — nenhuma ligação sai"
else
  nome="$(docker ps --format '{{.Names}}' | grep "$CONTAINER_ASTRA" | head -1)"
  ok "container $nome rodando ($(docker ps --filter "name=$nome" --format '{{.Status}}'))"
  rede="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$nome" 2>/dev/null)"
  aviso "modo de rede: $rede"
  portas_udp="$(docker port "$nome" 2>/dev/null | grep -i udp)"
  if [ "$rede" = "host" ]; then
    ok "rede do host: as portas UDP do AstraCalls ficam direto na VPS"
  elif [ -n "$portas_udp" ]; then
    ok "portas UDP publicadas:"; printf '%s\n' "$portas_udp" | sed 's/^/        /'
  else
    falta "nenhuma porta UDP publicada e rede não é 'host' — o navegador não alcança o áudio (sinalização funciona, ninguém se ouve)"
  fi
  # Variáveis de rede do AstraCalls (nomes e valores só das que não são segredo).
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$nome" 2>/dev/null \
    | grep -Ei '^[A-Z0-9_]*(IP|NAT|ICE|RTP|UDP|PUBLIC|PORT)[A-Z0-9_]*=' \
    | grep -Eiv 'KEY|SECRET|TOKEN|PASS' | sed 's/^/  nota  env /'
fi
aviso "IPs desta VPS: $(hostname -I 2>/dev/null)"
aviso "o IP que o AstraCalls anuncia no SDP (ICE candidate) precisa ser o IP PÚBLICO acima"
if command -v ufw >/dev/null 2>&1; then
  estado="$(ufw status 2>/dev/null | head -1)"
  aviso "firewall ufw: $estado"
  ufw status 2>/dev/null | grep -i udp | sed 's/^/        /'
fi

# ---------------------------------------------------------------
titulo "Resultado"
if [ "$PENDENCIAS" -eq 0 ]; then
  echo "  Nenhuma falha no servidor. Se a ligação ainda não funciona, o problema"
  echo "  está no NAVEGADOR: abra o console (F12) durante a ligação e procure as"
  echo "  linhas que começam com [call] — elas dizem em que passo parou."
else
  echo "  $PENDENCIAS ponto(s) com FALTA acima. Comece pelo primeiro: os seguintes"
  echo "  costumam ser consequência dele."
fi
