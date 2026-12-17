import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrismaClient } from "@azvchat/database";
import { isMediaPurged, readMediaPurgeReason, withMediaPurged } from "@azvchat/shared";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalMediaStorage } from "../src/lib/media-storage.js";
import type { AuditEntry, AuditService } from "../src/modules/audit/service.js";
import { MediaRetentionWorker, mediaRetentionRules } from "../src/services/media-retention.js";

const NOW = new Date("2026-12-17T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const BACKUP = "aaaaaaaa-0000-4000-8000-000000000001";
const ATENDIMENTO = "bbbbbbbb-0000-4000-8000-000000000002";

interface Msg {
  id: string;
  type?: string;
  conversationId: string;
  mediaUrl: string | null;
  metadata: Record<string, unknown> | null;
  timestamp: Date;
}

/**
 * Dublê do Prisma com só o que a rotina consulta. Filtro que ela passar a
 * usar e este arquivo não entender lança, para o teste reprovar pelo motivo
 * certo em vez de passar em silêncio.
 */
function fakePrisma(
  instances: Array<{ id: string; organizationId: string; isBackup: boolean }>,
  conversations: Array<{ id: string; whatsappInstanceId: string }>,
  messages: Msg[],
) {
  const instanceOf = (conversationId: string) =>
    conversations.find((conversation) => conversation.id === conversationId)?.whatsappInstanceId;

  function matches(message: Msg, where: Record<string, unknown>): boolean {
    for (const [field, cond] of Object.entries(where)) {
      const c = cond as Record<string, unknown>;
      if (field === "conversation") {
        if (instanceOf(message.conversationId) !== c.whatsappInstanceId) return false;
      } else if (field === "mediaUrl") {
        if ("startsWith" in c && !(message.mediaUrl ?? "").startsWith(c.startsWith as string)) return false;
        if ("in" in c && !(c.in as string[]).includes(message.mediaUrl ?? "")) return false;
      } else if (field === "timestamp") {
        if (!(message.timestamp < (c.lt as Date))) return false;
      } else if (field === "type") {
        if (!(c.in as string[]).includes(message.type ?? "image")) return false;
      } else if (field === "id") {
        if ((c.notIn as string[]).includes(message.id)) return false;
      } else {
        throw new Error(`filtro não suportado no dublê: ${field}`);
      }
    }
    return true;
  }

  return {
    whatsAppInstance: {
      findMany: async ({ where }: { where: { isBackup?: boolean } }) =>
        instances.filter((instance) => where.isBackup === undefined || instance.isBackup === where.isBackup),
    },
    message: {
      findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const found = messages
          .filter((message) => matches(message, where))
          .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
        return take === undefined ? found : found.slice(0, take);
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<Msg> }) => {
        const message = messages.find((row) => row.id === where.id);
        if (!message) throw new Error("mensagem inexistente");
        Object.assign(message, data);
        return message;
      },
    },
  } as unknown as PrismaClient;
}

describe("guarda de mídia dos chips de backup", () => {
  let dir: string;
  let storage: LocalMediaStorage;
  let audits: AuditEntry[];
  const audit = { record: (entry: AuditEntry) => audits.push(entry) } as unknown as AuditService;

  async function file(key: string, bytes = 10): Promise<string> {
    await mkdir(path.dirname(path.join(dir, key)), { recursive: true });
    await writeFile(path.join(dir, key), Buffer.alloc(bytes));
    return key;
  }
  async function exists(key: string): Promise<boolean> {
    const files: string[] = await readdir(path.join(dir, path.dirname(key))).catch(() => []);
    return files.includes(path.basename(key));
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "azv-retention-"));
    storage = new LocalMediaStorage(dir);
    audits = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup(messages: Msg[], days = 90, videoDays = 0) {
    const prisma = fakePrisma(
      [
        { id: BACKUP, organizationId: "org", isBackup: true },
        { id: ATENDIMENTO, organizationId: "org", isBackup: false },
      ],
      [
        { id: "conv-backup", whatsappInstanceId: BACKUP },
        { id: "conv-atendimento", whatsappInstanceId: ATENDIMENTO },
      ],
      messages,
    );
    return new MediaRetentionWorker(
      prisma,
      storage,
      audit,
      pino({ level: "silent" }),
      mediaRetentionRules({ backupDays: days, videoDays }),
    );
  }

  it("apaga o arquivo velho do chip de backup e marca a mensagem, que continua existindo", async () => {
    const velha: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: await file(`${BACKUP}/velha.jpg`, 300),
      metadata: { mentions: ["x"] },
      timestamp: new Date(NOW.getTime() - 91 * DAY),
    };
    const result = await setup([velha]).runOnce(NOW);

    expect(result).toEqual({ purged: 1, keptShared: 0, bytesFreed: 300 });
    expect(await exists(`${BACKUP}/velha.jpg`)).toBe(false);
    expect(velha.mediaUrl).toBeNull();
    expect(isMediaPurged(velha.metadata)).toBe(true);
    // O resto do metadata (marcações do "@", versões, citação) não pode sumir.
    expect(velha.metadata?.mentions).toEqual(["x"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "media.retention_purged", entityId: BACKUP });
  });

  it("não toca no que tem menos que o prazo nem em número que não é backup", async () => {
    const recente: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: await file(`${BACKUP}/recente.jpg`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 89 * DAY),
    };
    const atendimento: Msg = {
      id: "m2",
      conversationId: "conv-atendimento",
      mediaUrl: await file(`${ATENDIMENTO}/velha.jpg`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 400 * DAY),
    };
    const result = await setup([recente, atendimento]).runOnce(NOW);

    expect(result.purged).toBe(0);
    expect(await exists(`${BACKUP}/recente.jpg`)).toBe(true);
    expect(await exists(`${ATENDIMENTO}/velha.jpg`)).toBe(true);
    expect(recente.mediaUrl).not.toBeNull();
    expect(atendimento.mediaUrl).not.toBeNull();
    expect(audits).toHaveLength(0);
  });

  it("mantém o arquivo que outra mensagem também usa (encaminhamento reaproveita a chave)", async () => {
    const key = await file(`${BACKUP}/encaminhada.pdf`);
    const original: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: key,
      metadata: null,
      timestamp: new Date(NOW.getTime() - 200 * DAY),
    };
    const encaminhada: Msg = {
      id: "m2",
      conversationId: "conv-atendimento",
      mediaUrl: key,
      metadata: null,
      timestamp: new Date(NOW.getTime() - 199 * DAY),
    };
    const result = await setup([original, encaminhada]).runOnce(NOW);

    expect(result).toEqual({ purged: 0, keptShared: 1, bytesFreed: 0 });
    expect(await exists(key)).toBe(true);
    expect(original.mediaUrl).toBe(key);
  });

  it("não apaga arquivo de fora da pasta do número (resposta rápida, disparo)", async () => {
    const respostaRapida: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: await file("quick-replies-org/guia.pdf"),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 200 * DAY),
    };
    const result = await setup([respostaRapida]).runOnce(NOW);

    expect(result.purged).toBe(0);
    expect(await exists("quick-replies-org/guia.pdf")).toBe(true);
    expect(respostaRapida.mediaUrl).toBe("quick-replies-org/guia.pdf");
  });

  it("leva junto o MP3 convertido e o original do áudio, e tira as chaves do metadata", async () => {
    const audio: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: await file(`${BACKUP}/voz.ogg`, 100),
      metadata: {
        audioMp3Url: await file(`${BACKUP}/voz.mp3`, 50),
        originalMediaUrl: await file(`${BACKUP}/voz.webm`, 25),
      },
      timestamp: new Date(NOW.getTime() - 120 * DAY),
    };
    const result = await setup([audio]).runOnce(NOW);

    expect(result.bytesFreed).toBe(175);
    expect(await readdir(path.join(dir, BACKUP))).toEqual([]);
    expect(audio.metadata).not.toHaveProperty("audioMp3Url");
    expect(audio.metadata).not.toHaveProperty("originalMediaUrl");
  });

  it("arquivo que já não existe no disco não trava a volta", async () => {
    const sumida: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: `${BACKUP}/nunca-existiu.jpg`,
      metadata: null,
      timestamp: new Date(NOW.getTime() - 100 * DAY),
    };
    const result = await setup([sumida]).runOnce(NOW);

    expect(result).toEqual({ purged: 1, keptShared: 0, bytesFreed: 0 });
    expect(sumida.mediaUrl).toBeNull();
  });

  it("com prazo 0 a rotina fica desligada", async () => {
    const velha: Msg = {
      id: "m1",
      conversationId: "conv-backup",
      mediaUrl: await file(`${BACKUP}/velha.jpg`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 500 * DAY),
    };
    const result = await setup([velha], 0).runOnce(NOW);

    expect(result.purged).toBe(0);
    expect(await exists(`${BACKUP}/velha.jpg`)).toBe(true);
  });

  it("regra de vídeo: apaga vídeo velho de número de atendimento e deixa foto, áudio e PDF", async () => {
    const video: Msg = {
      id: "v1",
      type: "video",
      conversationId: "conv-atendimento",
      mediaUrl: await file(`${ATENDIMENTO}/video.mp4`, 900),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 100 * DAY),
    };
    const videoRecente: Msg = {
      id: "v2",
      type: "video",
      conversationId: "conv-atendimento",
      mediaUrl: await file(`${ATENDIMENTO}/recente.mp4`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 10 * DAY),
    };
    const pdf: Msg = {
      id: "d1",
      type: "document",
      conversationId: "conv-atendimento",
      mediaUrl: await file(`${ATENDIMENTO}/contrato.pdf`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 400 * DAY),
    };
    const result = await setup([video, videoRecente, pdf], 0, 90).runOnce(NOW);

    expect(result).toEqual({ purged: 1, keptShared: 0, bytesFreed: 900 });
    expect(video.mediaUrl).toBeNull();
    expect(readMediaPurgeReason(video.metadata)).toBe("video");
    expect(videoRecente.mediaUrl).not.toBeNull();
    expect(pdf.mediaUrl).not.toBeNull();
    expect(await exists(`${ATENDIMENTO}/contrato.pdf`)).toBe(true);
    expect(audits[0]?.metadata).toMatchObject({ reason: "video", messages: 1 });
  });

  it("as duas regras juntas: o backup leva tudo, o atendimento só o vídeo", async () => {
    const fotoBackup: Msg = {
      id: "b1",
      type: "image",
      conversationId: "conv-backup",
      mediaUrl: await file(`${BACKUP}/foto.jpg`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 100 * DAY),
    };
    const fotoAtendimento: Msg = {
      id: "a1",
      type: "image",
      conversationId: "conv-atendimento",
      mediaUrl: await file(`${ATENDIMENTO}/foto.jpg`),
      metadata: null,
      timestamp: new Date(NOW.getTime() - 100 * DAY),
    };
    const result = await setup([fotoBackup, fotoAtendimento], 90, 90).runOnce(NOW);

    expect(result.purged).toBe(1);
    expect(readMediaPurgeReason(fotoBackup.metadata)).toBe("backup");
    expect(fotoAtendimento.mediaUrl).not.toBeNull();
  });

  it("sem regra nenhuma ligada, nada acontece", () => {
    expect(mediaRetentionRules({ backupDays: 0, videoDays: 0 })).toEqual([]);
  });

  it("withMediaPurged preserva o resto do metadata", () => {
    const at = new Date("2026-12-17T00:00:00Z");
    expect(withMediaPurged({ versions: [1], audioMp3Url: "k" }, at)).toEqual({
      versions: [1],
      mediaPurgedAt: at.toISOString(),
      mediaPurgedReason: "backup",
    });
    expect(withMediaPurged(null, at, "video")).toEqual({
      mediaPurgedAt: at.toISOString(),
      mediaPurgedReason: "video",
    });
    // Marca das primeiras remoções, sem motivo gravado, é lida como backup.
    expect(readMediaPurgeReason({ mediaPurgedAt: at.toISOString() })).toBe("backup");
    expect(readMediaPurgeReason({})).toBeNull();
  });
});
