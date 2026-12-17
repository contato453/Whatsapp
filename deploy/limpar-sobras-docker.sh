#!/usr/bin/env bash
# ==============================================================
# Apaga as SOBRAS que cada `docker compose up --build` deixa na VPS:
# o cache de build acumulado e as imagens antigas que ficaram sem nome
# quando a nova versão tomou o lugar delas.
#
# Por que existe: em 17/12/2026 o disco da VPS chegou a 100% (136 MB
# livres) e o AZVCHAT ficou lento para carregar mensagens. O banco roda
# no container com outro usuário, e por isso não alcança os ~5% que o
# Linux reserva para o root: para ele o disco tinha acabado. As métricas
# da Hostinger mostravam cada deploy somando de 1 a 2 GB, e só o
# `docker builder prune` daquele dia devolveu 8,6 GB. Nada apagava essas
# sobras, e com vários deploys por dia elas encheram o disco em semanas.
#
# O que este script NUNCA toca, e não pode passar a tocar:
#   - VOLUMES: banco, mídias e sessões do WhatsApp. Nada de `--volumes`,
#     nada de `docker volume prune` — apagaria o histórico do escritório;
#   - imagens EM USO ou com nome: só as `<none>` (dangling) saem. `-a`
#     levaria também a imagem de uma stack parada (n8n, baserow), que
#     teria de ser baixada de novo no dia em que alguém a religasse;
#   - containers parados: o `docker compose` cuida dos dele.
#
# O cache de build NÃO é zerado: ficam até $RESERVA_CACHE dele, senão o
# próximo deploy recompilaria tudo do zero (pnpm install e build do
# Next) e levaria vários minutos a mais com o escritório trabalhando.
#
# Falhar aqui NUNCA derruba o deploy: quem chama ignora o código de
# saída. Limpeza é manutenção; a versão nova já está no ar quando ela
# roda, e um disco um pouco mais cheio é melhor que um deploy vermelho.
#
# Uso: bash deploy/limpar-sobras-docker.sh   (pode rodar na mão a qualquer hora)
# ==============================================================
set -uo pipefail

RESERVA_CACHE="${DEPLOY_BUILD_CACHE_KEEP:-2GB}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
livre() { df -h / 2>/dev/null | awk 'NR==2 {print $4 " livres (" $5 " usado)"}'; }

log "Limpeza das sobras de build. Antes: $(livre)"

# A opção mudou de nome no Docker 28 (`--keep-storage` virou
# `--reserved-space`) e a VPS pode estar em qualquer um dos dois lados
# da troca. Tenta o nome antigo e cai no novo; os dois guardam o mesmo
# teto de cache.
resultado="$(docker builder prune -f --keep-storage "$RESERVA_CACHE" 2>&1)" \
  || resultado="$(docker builder prune -f --reserved-space "$RESERVA_CACHE" 2>&1)" \
  || { log "aviso: não consegui limpar o cache de build: $(printf '%s' "$resultado" | tail -1)"; resultado=""; }
[ -n "$resultado" ] && log "cache de build: $(printf '%s' "$resultado" | tail -1)"

# Sem `-a`, de propósito: só as imagens sem nome, que nenhum container
# usa nem pode usar (ver o topo do arquivo).
resultado="$(docker image prune -f 2>&1)" \
  && log "imagens antigas: $(printf '%s' "$resultado" | tail -1)" \
  || log "aviso: não consegui limpar as imagens antigas: $(printf '%s' "$resultado" | tail -1)"

log "Depois: $(livre)"
exit 0
