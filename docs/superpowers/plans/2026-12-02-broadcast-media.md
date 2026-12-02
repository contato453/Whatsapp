# Disparos com imagem ou mensagem de voz — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a campanha de disparo leva um anexo opcional — imagem (legenda = texto) ou mensagem de voz gravada no microfone (texto antes, voz depois).

**Architecture:** o anexo mora em colunas novas de `BroadcastCampaign` e no `MediaStorage` (diretório `broadcast-<orgId>`), convertido UMA vez no upload por `prepareOutboundAudio(..., true)`. Um helper único (`lib/broadcast-send.ts`) envia texto+anexo e grava as `Message`s; worker e teste-de-envio usam o mesmo helper.

**Tech Stack:** Fastify 5 + Zod, Prisma/Postgres, Next.js 15, Vitest (MemoryPrisma).

**Spec:** `docs/superpowers/specs/2026-12-02-broadcast-media-design.md`

## Global Constraints
- Interface e mensagens em português do Brasil; comentários explicam o porquê.
- Nada fora de `packages/whatsapp` importa Baileys; envio só por `provider.sendText`/`sendMedia`.
- Migration nova, aditiva; nunca editar migration aplicada.
- Imagem aceita: `image/jpeg`, `image/png`, `image/webp`. Áudio: qualquer `audio/*` gravado, normalizado no servidor.
- Voz até `BROADCAST_LIMITS.MAX_VOICE_NOTE_SECONDS = 300`.
- Upload/remoção só com status `draft|scheduled` (409 `campaign_locked`), chave `broadcast.campaign.manage`; leitura `broadcast.view`.
- `pnpm typecheck && pnpm lint && pnpm test` verdes.

## Review Focus
1. Áudio enviado e texto falhou (ou o contrário) → a entrega NÃO é retentada (senão o cliente recebe a parte que deu certo duas vezes); vira `failed` com motivo. Teste no Task 2.
2. Campanha sem texto e sem anexo → `start` recusa com 422 `nothing_to_say`. Teste no Task 3.
3. Áudio que o ffmpeg não converte → 422 `audio_conversion_failed` no upload, nada gravado na campanha. Coberto por `prepareOutboundAudio` (já testado); a rota só propaga.
4. Duplicar campanha com anexo → cópia aponta para a mesma chave de storage. Teste no Task 3.
5. Imagem com texto vazio → sai sem legenda (não legenda vazia). Teste no Task 2.

---

### Task 1: Banco + contrato compartilhado

**Files:**
- Modify: `packages/database/prisma/schema.prisma` (model `BroadcastCampaign`)
- Create: `packages/database/prisma/migrations/20261202120000_broadcast_media/migration.sql`
- Modify: `packages/shared/src/broadcast.ts`
- Modify: `apps/api/src/lib/broadcast.ts` (`CampaignRow`, `serializeCampaign`)

**Interfaces — Produces:**
- Colunas: `mediaType String?`, `mediaUrl String?`, `mediaMimeType String?`, `mediaFilename String?`, `mediaSeconds Int?`.
- Shared: `BROADCAST_MEDIA_TYPES = ["image","audio"] as const`, `type BroadcastMediaType`, `BROADCAST_IMAGE_MIME_TYPES`, `BROADCAST_LIMITS.MAX_VOICE_NOTE_SECONDS = 300`, `BroadcastCampaignDto.media: { type: BroadcastMediaType; mimeType: string | null; filename: string | null; seconds: number | null } | null`.

- [ ] Schema + migration (`ALTER TABLE broadcast_campaigns ADD COLUMN ...`), `pnpm db:generate`.
- [ ] Shared constantes/DTO; serializer devolve `media` (nulo quando `mediaUrl` nulo). Nunca a chave do storage.
- [ ] `pnpm typecheck` verde; commit.

### Task 2: Envio — helper único + worker

**Files:**
- Create: `apps/api/src/lib/broadcast-send.ts`
- Modify: `apps/api/src/services/broadcast-worker.ts` (construtor ganha `storage: MediaStorage` após `ingest`), `apps/api/src/index.ts`
- Test: `apps/api/test/broadcast-worker.test.ts`

**Interfaces — Produces:**
```ts
export interface BroadcastMediaRef { type: BroadcastMediaType; url: string; mimeType: string | null; filename: string | null; seconds: number | null }
export function campaignMedia(row: { mediaType: string|null; mediaUrl: string|null; mediaMimeType: string|null; mediaFilename: string|null; mediaSeconds: number|null }): BroadcastMediaRef | null
export class BroadcastPartialSendError extends Error { sentMessageIds: string[] }
export async function sendBroadcastContent(ctx: { prisma; provider; storage }, args: {
  organizationId; conversationId; instanceId; jid; text: string; media: BroadcastMediaRef | null;
  senderName: string; sentByUserId: string | null; metadata: Record<string, unknown>;
}): Promise<{ messageIds: string[]; timestamp: Date; preview: string; content: string }>
```
Regras: imagem → um `sendMedia({type:"image", caption: text || undefined})`; áudio → `sendText` (se texto) e depois `sendMedia({type:"audio", asVoiceNote: VOICE_NOTE_ENABLED, seconds})`; sem mídia → `sendText`. Cada parte vira `Message` (mídia com `mediaUrl` = a chave da campanha). Falha depois de pelo menos uma parte enviada → `BroadcastPartialSendError`. `content` = texto, ou `[Imagem]`/`[Mensagem de voz]` quando vazio.

- [ ] Testes (falham primeiro): `"imagem sai numa mensagem só, com o texto de legenda"`, `"imagem sem texto sai sem legenda"`, `"voz: texto antes, mensagem de voz depois"` (ordem das chamadas; `asVoiceNote: true`, `seconds`), `"áudio que falha depois do texto não é retentado"` (entrega `failed`, `attempts` 1, `sendText` chamado 1 vez após dois ticks).
- [ ] Helper + worker usando-o; partial → entrega `failed` sem retentativa, conta como falha seguida.
- [ ] Testes verdes; commit.

### Task 3: Rotas

**Files:**
- Modify: `apps/api/src/modules/broadcast/routes.ts`
- Test: `apps/api/test/broadcast-media.test.ts` (create), `apps/api/test/broadcast-duplicate.test.ts`

**Interfaces — Produces:** `POST|DELETE|GET /broadcast/campaigns/:id/media`. `campaignBody.message` vira `z.string().max(...).default("")`. `start` recusa `nothing_to_say` (422) quando texto em branco e sem mídia. `duplicate` copia as cinco colunas. `test-send` usa `sendBroadcastContent`.

- [ ] Testes: duplicar copia `mediaUrl`; `start` sem texto e sem mídia → 422 `nothing_to_say`; upload em campanha `running` → 409 `campaign_locked`; upload de `image/gif` → 400 `unsupported_media_type`.
- [ ] Implementação; auditoria `broadcast.campaign_media_updated|removed`.
- [ ] Testes verdes; commit.

### Task 4: Tela

**Files:**
- Modify: `apps/web/src/components/inbox/audio-recorder.tsx` (props opcionais `sendLabel`, `sendTitle`)
- Create: `apps/web/src/components/broadcasts/campaign-media.tsx` (`CampaignMediaPicker`, `CampaignMediaPreview`)
- Modify: `apps/web/src/components/broadcasts/campaign-form.tsx`, `apps/web/src/app/(app)/automations/broadcasts/[id]/page.tsx`, `apps/web/src/lib/api.ts` (`broadcastApi.campaigns.uploadMedia/removeMedia/mediaBlobUrl`)

- [ ] Form: bloco "Anexo (opcional)" no card 2; texto opcional com anexo; salvar = create/update e depois upload/remover; falha no upload mantém a tela com o erro e passa a editar a campanha já criada.
- [ ] Prévia "Como um contato vê" e detalhe mostram o anexo; aviso de arquivo repetido.
- [ ] `pnpm typecheck && pnpm lint && pnpm test && pnpm build` (web); commit.

### Task 5: Documentação
- [ ] `CLAUDE.md` seção 24 (anexo, ordem, travas) e remover "Disparo com mídia" de "O que ficou de fora"; seção 6 (rotas). Commit, push, PR rascunho.
