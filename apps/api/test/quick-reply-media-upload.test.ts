import { beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import multipart from "@fastify/multipart";
import pino from "pino";
import { QUICK_REPLY_DOCUMENT_MAX_SIZE } from "@azvchat/shared";
import { registerErrorHandler } from "../src/lib/errors.js";
import type { AuthTokenPayload } from "../src/lib/auth.js";
import { quickReplyRoutes } from "../src/modules/quick-replies/routes.js";
import type { AppDeps } from "../src/types.js";

/**
 * O UPLOAD DO ANEXO DA RESPOSTA RÁPIDA, pela rota. O que estes casos trancam:
 *
 *   1. PDF é aceito, inclusive quando o navegador o manda sem mime type —
 *      e é gravado como "application/pdf", que é o que o envio lê;
 *   2. o PDF passa do teto GERAL de mídia (até 50 MB), e imagem, áudio e
 *      vídeo não: o teto do plugin precisa subir só para esta rota, senão o
 *      stream seria cortado antes de a regra do tipo valer;
 *   3. acima de 50 MB a recusa sai em português, com o limite em números;
 *   4. planilha continua recusada.
 */

const ORG = "org-1";
/** Teto geral pequeno no teste: provar que o PDF passa dele não exige 25 MB. */
const GENERAL_MAX = 1024 * 1024;

type QuickReplyRow = Record<string, unknown> & { id: string; departments: unknown[] };

/**
 * Banco falso só com o que a rota de upload toca: achar a resposta (com os
 * departamentos dela, que o recorte de gerência lê) e gravar o anexo.
 */
function fakeDb(row: QuickReplyRow) {
  return {
    row,
    client: () => ({
      // Nada gravado por cima do catálogo de permissões.
      rolePermission: { findMany: async () => [] },
      quickReply: {
        findFirst: async () => row,
        update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data),
      },
    }),
  };
}
type FakeDb = ReturnType<typeof fakeDb>;

async function montar(db: FakeDb) {
  const app = Fastify();
  await app.register(jwt, { secret: "segredo-de-teste-com-tamanho-suficiente" });
  // Igual ao app.ts: o plugin nasce com o teto geral.
  await app.register(multipart, { limits: { fileSize: GENERAL_MAX, files: 1 } });
  app.decorate("verifySession", async (payload: AuthTokenPayload) => payload);
  registerErrorHandler(app);
  const storage = {
    save: vi.fn(async () => "quick-replies-org-1/arquivo.pdf"),
    read: vi.fn(async () => Buffer.from("pdf")),
  };
  const deps = {
    prisma: db.client(),
    logger: pino({ level: "silent" }),
    audit: { record: vi.fn() },
    config: { MEDIA_MAX_SIZE: GENERAL_MAX },
    storage,
  } as unknown as AppDeps;
  await quickReplyRoutes(app, deps);
  await app.ready();
  return { app, storage, token: (u: AuthTokenPayload) => app.jwt.sign(u) };
}

/** Corpo multipart montado à mão — o `inject` não tem FormData de arquivo. */
function multipartBody(filename: string, mimeType: string | null, data: Buffer) {
  const boundary = "----azvchat-teste";
  const typeLine = mimeType ? `Content-Type: ${mimeType}\r\n` : "";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n${typeLine}\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("upload do anexo da resposta rápida", () => {
  let db: FakeDb;
  let app: FastifyInstance;
  let storage: Awaited<ReturnType<typeof montar>>["storage"];
  let auth: () => { authorization: string };
  let replyId: string;

  beforeEach(async () => {
    const adminId = "11111111-1111-4111-8111-111111111111";
    replyId = "22222222-2222-4222-8222-222222222222";
    db = fakeDb({
      id: replyId,
      organizationId: ORG,
      shortcut: "escala6x1",
      title: "Fim da escala 6x1",
      content: "Encaminhamos um PDF com as principais orientações.",
      isGeneral: true,
      mediaUrl: null,
      mediaMimeType: null,
      mediaFilename: null,
      lastUsedAt: null,
      createdById: adminId,
      createdAt: new Date("2026-12-15T12:00:00Z"),
      updatedAt: new Date("2026-12-15T12:00:00Z"),
      departments: [],
    });
    const montado = await montar(db);
    app = montado.app;
    storage = montado.storage;
    const token = montado.token({
      sub: adminId,
      organizationId: ORG,
      role: "admin",
      name: "Admin",
      email: "a@x",
    });
    auth = () => ({ authorization: `Bearer ${token}` });
  });

  async function enviar(filename: string, mimeType: string | null, data: Buffer) {
    const corpo = multipartBody(filename, mimeType, data);
    return app.inject({
      method: "POST",
      url: `/quick-replies/${replyId}/media`,
      headers: { ...auth(), "content-type": corpo.contentType },
      payload: corpo.payload,
    });
  }

  it("aceita PDF e devolve o anexo como documento", async () => {
    const resposta = await enviar("Guia escala 6x1.pdf", "application/pdf", Buffer.from("%PDF-1.7"));
    expect(resposta.statusCode).toBe(200);
    expect(resposta.json().quickReply.media).toEqual({
      type: "document",
      mimeType: "application/pdf",
      filename: "Guia escala 6x1.pdf",
    });
    expect(JSON.stringify(resposta.json())).not.toContain("quick-replies-org-1/arquivo.pdf");
  });

  it("PDF sem mime type é reconhecido pelo nome e gravado como application/pdf", async () => {
    const resposta = await enviar("guia.pdf", "application/octet-stream", Buffer.from("%PDF-1.7"));
    expect(resposta.statusCode).toBe(200);
    expect(db.row.mediaMimeType).toBe("application/pdf");
  });

  it("PDF maior que o teto geral passa (o teto do PDF é 50 MB)", async () => {
    const resposta = await enviar("grande.pdf", "application/pdf", Buffer.alloc(GENERAL_MAX * 2));
    expect(resposta.statusCode).toBe(200);
    expect(storage.save).toHaveBeenCalledTimes(1);
  });

  it("imagem maior que o teto geral é recusada com 413 e o limite em números", async () => {
    const resposta = await enviar("foto.png", "image/png", Buffer.alloc(GENERAL_MAX * 2));
    expect(resposta.statusCode).toBe(413);
    expect(resposta.json().error).toBe("file_too_large");
    expect(resposta.json().message).toContain("imagem");
    expect(resposta.json().message).toContain("1,0 MB");
    expect(storage.save).not.toHaveBeenCalled();
  });

  it("PDF acima de 50 MB é recusado em português", async () => {
    const resposta = await enviar(
      "enorme.pdf",
      "application/pdf",
      Buffer.alloc(QUICK_REPLY_DOCUMENT_MAX_SIZE + 1024),
    );
    expect(resposta.statusCode).toBe(413);
    expect(resposta.json().error).toBe("file_too_large");
    expect(resposta.json().message).toContain("50 MB");
    expect(storage.save).not.toHaveBeenCalled();
  });

  it("planilha continua recusada", async () => {
    const resposta = await enviar(
      "lista.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      Buffer.from("xlsx"),
    );
    expect(resposta.statusCode).toBe(400);
    expect(resposta.json().error).toBe("unsupported_media_type");
    expect(storage.save).not.toHaveBeenCalled();
  });
});
