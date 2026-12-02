import { beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import multipart from "@fastify/multipart";
import pino from "pino";
import { registerErrorHandler } from "../src/lib/errors.js";
import type { AuthTokenPayload } from "../src/lib/auth.js";
import { broadcastRoutes } from "../src/modules/broadcast/routes.js";
import type { AppDeps } from "../src/types.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * O ANEXO DA CAMPANHA, pelas rotas. O que estes casos trancam:
 *
 *   1. imagem só nos formatos que todo aparelho mostra como foto — GIF vira
 *      vídeo no WhatsApp e é recusado no upload, não no celular do cliente;
 *   2. campanha que já começou não troca de anexo (a fila está andando, e
 *      metade da lista receberia uma coisa e metade outra);
 *   3. o anexo fica guardado pronto, e a resposta nunca devolve a chave do
 *      storage;
 *   4. campanha sem texto E sem anexo não inicia — não haveria o que mandar;
 *   5. remover o anexo limpa as colunas, e a campanha volta a ser só texto.
 */

const ORG = "org-1";

async function montar(db: MemoryPrisma) {
  const app = Fastify();
  await app.register(jwt, { secret: "segredo-de-teste-com-tamanho-suficiente" });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  app.decorate("verifySession", async (payload: AuthTokenPayload) => payload);
  registerErrorHandler(app);
  const storage = {
    save: vi.fn(async () => "broadcast-org-1/arquivo.png"),
    read: vi.fn(async () => Buffer.from("png")),
  };
  const deps = {
    prisma: db.client(),
    logger: pino({ level: "silent" }),
    audit: { record: vi.fn() },
    io: { to: () => ({ emit: () => undefined }) },
    provider: {},
    ingest: {},
    storage,
  } as unknown as AppDeps;
  await broadcastRoutes(app, deps);
  await app.ready();
  return { app, storage, token: (u: AuthTokenPayload) => app.jwt.sign(u) };
}

/** Corpo multipart montado à mão — o `inject` não tem FormData de arquivo. */
function multipartBody(filename: string, mimeType: string, data: Buffer) {
  const boundary = "----azvchat-teste";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, contentType: `multipart/form-data; boundary=${boundary}` };
}

describe("anexo da campanha de disparo", () => {
  let db: MemoryPrisma;
  let app: FastifyInstance;
  let storage: Awaited<ReturnType<typeof montar>>["storage"];
  let auth: () => { authorization: string };
  let campaignId: string;

  beforeEach(async () => {
    db = new MemoryPrisma();
    const audienceId = db.seed("broadcastAudience", { organizationId: ORG, name: "Lista" }).id as string;
    const instanceId = db.seed("whatsAppInstance", {
      organizationId: ORG,
      name: "CHIP",
      status: "connected",
    }).id as string;
    const adminId = db.seed("user", { organizationId: ORG, name: "Admin", role: "admin", status: "active" })
      .id as string;
    db.seed("broadcastContact", { organizationId: ORG, audienceId, phone: "5511999990001", name: "Ana" });
    campaignId = db.seed("broadcastCampaign", {
      organizationId: ORG,
      name: "Workshop",
      status: "draft",
      audienceId,
      whatsappInstanceId: instanceId,
      message: "",
      messageVariants: null,
      minIntervalSeconds: 30,
      maxIntervalSeconds: 90,
      dailyLimit: null,
      respectBusinessHours: false,
      consecutiveFailures: 0,
      crmMode: "never",
      crmPipelineId: null,
      crmStageId: null,
      tagId: null,
      mediaType: null,
      mediaUrl: null,
      mediaMimeType: null,
      mediaFilename: null,
      mediaSeconds: null,
      createdById: adminId,
    }).id as string;
    const montado = await montar(db);
    app = montado.app;
    storage = montado.storage;
    const token = montado.token({ sub: adminId, organizationId: ORG, role: "admin", name: "Admin", email: "a@x" });
    auth = () => ({ authorization: `Bearer ${token}` });
  });

  it("guarda a imagem e devolve o anexo sem a chave do storage", async () => {
    const corpo = multipartBody("cronograma.png", "image/png", Buffer.from("png"));
    const resposta = await app.inject({
      method: "POST",
      url: `/broadcast/campaigns/${campaignId}/media`,
      headers: { ...auth(), "content-type": corpo.contentType },
      payload: corpo.payload,
    });
    expect(resposta.statusCode).toBe(200);
    const media = resposta.json().campaign.media;
    expect(media).toEqual({ type: "image", mimeType: "image/png", filename: "cronograma.png", seconds: null });
    expect(JSON.stringify(resposta.json())).not.toContain("broadcast-org-1/arquivo.png");
    expect(storage.save).toHaveBeenCalledTimes(1);
    const gravada = db.rows("broadcastCampaign")[0];
    expect(gravada?.mediaUrl).toBe("broadcast-org-1/arquivo.png");
  });

  it("recusa GIF com 400 unsupported_media_type", async () => {
    const corpo = multipartBody("anim.gif", "image/gif", Buffer.from("gif"));
    const resposta = await app.inject({
      method: "POST",
      url: `/broadcast/campaigns/${campaignId}/media`,
      headers: { ...auth(), "content-type": corpo.contentType },
      payload: corpo.payload,
    });
    expect(resposta.statusCode).toBe(400);
    expect(resposta.json().code ?? resposta.json().error).toBe("unsupported_media_type");
    expect(storage.save).not.toHaveBeenCalled();
  });

  it("campanha em andamento não troca de anexo (409 campaign_locked)", async () => {
    db.rows("broadcastCampaign")[0]!.status = "running";
    const corpo = multipartBody("cronograma.png", "image/png", Buffer.from("png"));
    const resposta = await app.inject({
      method: "POST",
      url: `/broadcast/campaigns/${campaignId}/media`,
      headers: { ...auth(), "content-type": corpo.contentType },
      payload: corpo.payload,
    });
    expect(resposta.statusCode).toBe(409);
    expect(resposta.json().code ?? resposta.json().error).toBe("campaign_locked");
  });

  it("remover o anexo limpa as colunas", async () => {
    Object.assign(db.rows("broadcastCampaign")[0]!, {
      mediaType: "image",
      mediaUrl: "broadcast-org-1/x.png",
      mediaMimeType: "image/png",
      mediaFilename: "x.png",
    });
    const resposta = await app.inject({
      method: "DELETE",
      url: `/broadcast/campaigns/${campaignId}/media`,
      headers: auth(),
    });
    expect(resposta.statusCode).toBe(200);
    expect(resposta.json().campaign.media).toBeNull();
    expect(db.rows("broadcastCampaign")[0]?.mediaUrl).toBeNull();
  });

  it("sem texto e sem anexo a campanha não inicia (422 nothing_to_say)", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: `/broadcast/campaigns/${campaignId}/start`,
      headers: auth(),
    });
    expect(resposta.statusCode).toBe(422);
    expect(resposta.json().code ?? resposta.json().error).toBe("nothing_to_say");
  });

  it("aceita criar a campanha sem texto (o anexo vem depois)", async () => {
    const atual = db.rows("broadcastCampaign")[0]!;
    const resposta = await app.inject({
      method: "POST",
      url: "/broadcast/campaigns",
      headers: auth(),
      payload: {
        name: "Só a voz",
        audienceId: atual.audienceId,
        whatsappInstanceId: atual.whatsappInstanceId,
        message: "",
        crmMode: "never",
      },
    });
    expect(resposta.statusCode).toBe(201);
    expect(resposta.json().campaign.message).toBe("");
  });
});
