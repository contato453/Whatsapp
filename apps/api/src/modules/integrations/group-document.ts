import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { GroupDocumentDelivery, IntegrationToken } from "@azvchat/database";
import { isDefinitelyNotSent } from "@azvchat/whatsapp";
import { AppError } from "../../lib/errors.js";
import { GroupNoticeNotSentError, postGroupNotice } from "../../lib/group-notice.js";
import type { AppDeps } from "../../types.js";
import { authenticateIntegrationToken, integrationTokenRateLimit } from "./integration-token-auth.js";

/**
 * PDF QUE UM SISTEMA EXTERNO ENTREGA PARA SAIR NUM GRUPO DA EQUIPE.
 *
 * Nasceu das rotinas diárias do escritório, que geram o PDF fora daqui e só
 * precisam que ele chegue no grupo do WhatsApp. Três regras que não podem cair:
 *
 * 1. **O grupo é do TOKEN, nunca da chamada.** Token vazado manda PDF nesse
 *    grupo e em mais lugar nenhum; ele não serve em `/integrations/messages`.
 * 2. **Uma chave, um envio.** A linha é gravada ANTES de mandar, por grupo e
 *    chave: rotina que repete por tempo esgotado não manda o PDF de novo.
 * 3. **Só se repete o que COM CERTEZA não saiu.** Queda no meio do envio fica
 *    como incerta e exige alguém olhar o grupo.
 */

/** Relatório de texto tem dezenas de KB; o teto só barra arquivo errado. */
export const GROUP_DOCUMENT_MAX_SIZE = 10 * 1024 * 1024;

/**
 * Envio em andamento há mais que isto é de um processo que morreu no meio. O
 * conector desiste em 2 minutos, então 5 nunca pega um envio ainda vivo.
 */
const SENDING_STALE_MS = 5 * 60_000;

const fieldsSchema = z.object({
  chave: z.string().trim().regex(/^[A-Za-z0-9._-]{3,100}$/, "Use letras sem acento, números, ponto, hífen ou _"),
  nome: z.string().trim().max(120).optional(),
  legenda: z.string().trim().max(1000).optional(),
});

interface Upload {
  data: Buffer;
  filename: string;
}

/** Os campos podem vir antes ou depois do arquivo: quem chama não sabe a ordem. */
async function readForm(request: FastifyRequest): Promise<{ file: Upload | null; fields: Record<string, unknown> }> {
  if (!request.isMultipart()) {
    throw new AppError("Envie como formulário (multipart/form-data).", 415, "formato_invalido");
  }
  let file: Upload | null = null;
  const fields: Record<string, unknown> = {};
  const parts = request.parts({ limits: { fileSize: GROUP_DOCUMENT_MAX_SIZE, files: 1, fields: 10 } });
  try {
    for await (const part of parts) {
      if (part.type === "file") file = { data: await part.toBuffer(), filename: part.filename ?? "" };
      else fields[part.fieldname] = part.value;
    }
  } catch (err) {
    if ((err as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
      throw new AppError("O PDF passa do limite de 10 MB.", 413, "arquivo_grande");
    }
    throw err;
  }
  return { file, fields };
}

/** Nome que aparece no WhatsApp: sem barra nem caractere de controle. */
function cleanFilename(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function assertPdf(file: Upload | null, filename: string): asserts file is Upload {
  if (!file || file.data.length === 0) throw new AppError("Falta o PDF (campo arquivo).", 422, "arquivo_ausente");
  // Quem decide são os BYTES: o tipo declarado pela chamada pode mentir.
  if (!file.data.subarray(0, 1024).includes("%PDF-")) {
    throw new AppError("O arquivo não é um PDF.", 422, "arquivo_nao_pdf");
  }
  if (!/.\.pdf$/i.test(filename)) {
    throw new AppError("O nome do arquivo precisa terminar em .pdf.", 422, "nome_invalido");
  }
}

function sentResponse(row: Pick<GroupDocumentDelivery, "key" | "messageId" | "conversationId">, idempotent: boolean) {
  return { status: "sent", key: row.key, messageId: row.messageId, conversationId: row.conversationId, idempotent };
}

/** Já existe linha para a chave e ela não pode ser reenviada: diz por quê. */
function refuseUnfinished(row: GroupDocumentDelivery): never {
  if (row.status === "sending" && Date.now() - row.updatedAt.getTime() < SENDING_STALE_MS) {
    throw new AppError("Este PDF está sendo enviado agora.", 409, "envio_em_andamento");
  }
  throw new AppError(
    "Não dá para saber se este PDF saiu. Confira no grupo; se não chegou, envie com outra chave.",
    409,
    "envio_incerto",
  );
}

export function registerGroupDocumentRoute(app: FastifyInstance, deps: AppDeps): void {
  const { prisma, logger } = deps;

  app.post(
    "/integrations/group-documents",
    {
      preHandler: authenticateIntegrationToken(deps),
      config: { rateLimit: integrationTokenRateLimit(deps) },
    },
    async (request) => {
      const token = request.integrationToken as IntegrationToken;
      if (!token.documentConversationId) {
        throw new AppError("Este token não tem grupo para receber PDF.", 403, "token_sem_grupo");
      }
      const { file, fields } = await readForm(request);
      const { chave: key, nome, legenda } = fieldsSchema.parse(fields);
      const filename = cleanFilename(nome || file?.filename || "");
      assertPdf(file, filename);

      const target = await prisma.conversation.findFirst({
        where: { id: token.documentConversationId, organizationId: token.organizationId, type: "group" },
        select: { id: true, whatsappInstanceId: true, externalChatId: true },
      });
      if (!target) throw new AppError("O grupo deste token não existe mais.", 409, "grupo_indisponivel");

      const where = { conversationId_key: { conversationId: target.id, key } };
      // Antes da conexão: repetir um PDF que já saiu responde "já saiu" mesmo
      // com o número fora do ar.
      const prior = await prisma.groupDocumentDelivery.findUnique({ where });
      if (prior?.status === "sent") return sentResponse(prior, true);
      if (prior && prior.status !== "failed") refuseUnfinished(prior);

      const connection = await deps.provider.getConnectionStatus(target.whatsappInstanceId).catch(() => "error");
      if (connection !== "connected") {
        // Nada foi gravado: a mesma chave serve quando o número voltar.
        throw new AppError("O número de WhatsApp deste grupo está desconectado.", 409, "instance_offline");
      }

      // A reserva da chave. Duas chamadas ao mesmo tempo: só uma passa.
      try {
        await prisma.groupDocumentDelivery.create({
          data: { organizationId: token.organizationId, conversationId: target.id, key, filename },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== "P2002") throw err;
        const retry = await prisma.groupDocumentDelivery.updateMany({
          where: { conversationId: target.id, key, status: "failed" },
          data: { status: "sending", filename },
        });
        if (retry.count === 0) {
          const current = await prisma.groupDocumentDelivery.findUnique({ where });
          if (current?.status === "sent") return sentResponse(current, true);
          if (current) refuseUnfinished(current);
          throw err;
        }
      }

      let mediaUrl: string;
      try {
        mediaUrl = await deps.storage.save(file.data, { instanceId: target.whatsappInstanceId, extension: "pdf" });
      } catch (err) {
        // Disco cheio: nada saiu, e a chave volta a valer.
        await prisma.groupDocumentDelivery.update({ where, data: { status: "failed" } });
        throw err;
      }

      let messageId: string | null = null;
      try {
        const posted = await postGroupNotice(
          { prisma, io: deps.io, logger, provider: deps.provider },
          {
            organizationId: token.organizationId,
            target,
            text: legenda ?? "",
            senderName: `Integração (${token.name})`,
            metadata: { origem: "api-integration", integrationTokenId: token.id, documentKey: key },
            document: { data: file.data, filename, mimeType: "application/pdf", mediaUrl },
          },
        );
        messageId = posted.messageId;
      } catch (err) {
        if (err instanceof GroupNoticeNotSentError) {
          const certain = isDefinitelyNotSent(err.cause);
          logger.warn({ event: "group_document_send_failed", conversationId: target.id, key, certain, error: String(err) });
          await prisma.groupDocumentDelivery.update({ where, data: { status: certain ? "failed" : "uncertain" } });
          await deps.storage.remove(mediaUrl).catch(() => 0);
          throw certain
            ? new AppError("O WhatsApp recusou o envio. Pode repetir com a mesma chave.", 502, "falha_envio")
            : new AppError(
                "O envio caiu no meio e o PDF pode ter saído. Confira no grupo antes de repetir.",
                502,
                "envio_incerto",
              );
        }
        // Saiu no WhatsApp e falhou ao gravar na Inbox: conta como enviado.
        logger.error({ event: "group_document_persist_failed", conversationId: target.id, key, error: String(err) });
      }

      const row = await prisma.groupDocumentDelivery.update({ where, data: { status: "sent", messageId } });
      await prisma.integrationToken.update({
        where: { id: token.id },
        data: { lastUsedAt: new Date(), usageCount: { increment: 1 } },
      });
      deps.audit.record({
        organizationId: token.organizationId,
        userId: null,
        action: "group_document.sent",
        entityType: "Conversation",
        entityId: target.id,
        metadata: { integrationTokenId: token.id, key, messageId, bytes: file.data.length },
      });
      return sentResponse(row, false);
    },
  );
}
