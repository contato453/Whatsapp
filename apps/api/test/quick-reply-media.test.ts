import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEDIA_MAX_SIZE,
  QUICK_REPLY_DOCUMENT_MAX_SIZE,
  departmentResourceAppliesTo,
  quickReplyMediaMaxSize,
  quickReplyMediaTypeFromMime,
} from "@azvchat/shared";
import type { QuickReply } from "@azvchat/database";
import { serializeQuickReply } from "../src/lib/serialize.js";

/**
 * A regra do anexo da resposta rápida mora em um lugar só
 * (`quickReplyMediaTypeFromMime`): a API recusa o upload e a tela recusa o
 * arquivo com a MESMA decisão. Estes testes fixam essa decisão.
 */
describe("quickReplyMediaTypeFromMime", () => {
  it("aceita imagem, áudio e vídeo pelos prefixos do mime", () => {
    expect(quickReplyMediaTypeFromMime("image/png")).toBe("image");
    expect(quickReplyMediaTypeFromMime("image/jpeg")).toBe("image");
    expect(quickReplyMediaTypeFromMime("audio/mpeg")).toBe("audio");
    expect(quickReplyMediaTypeFromMime("video/mp4")).toBe("video");
  });

  it("considera só a base do mime — parâmetros como codecs não atrapalham", () => {
    // É assim que o áudio de voz chega: "audio/ogg; codecs=opus".
    expect(quickReplyMediaTypeFromMime("audio/ogg; codecs=opus")).toBe("audio");
  });

  it("não diferencia caixa alta", () => {
    expect(quickReplyMediaTypeFromMime("IMAGE/PNG")).toBe("image");
  });

  it("aceita PDF como documento", () => {
    expect(quickReplyMediaTypeFromMime("application/pdf")).toBe("document");
    expect(quickReplyMediaTypeFromMime("APPLICATION/PDF")).toBe("document");
  });

  it("PDF sem mime type é reconhecido pelo nome do arquivo", () => {
    // O Windows às vezes entrega o PDF sem mime (ou com o genérico).
    expect(quickReplyMediaTypeFromMime("", "Guia 13º.pdf")).toBe("document");
    expect(quickReplyMediaTypeFromMime("application/octet-stream", "guia.PDF")).toBe("document");
    // O nome só desempata o mime genérico: não transforma outro tipo em PDF.
    expect(quickReplyMediaTypeFromMime("text/plain", "guia.pdf")).toBeNull();
  });

  it("recusa os outros documentos: resposta rápida não é repositório de arquivos", () => {
    expect(quickReplyMediaTypeFromMime("application/octet-stream")).toBeNull();
    expect(quickReplyMediaTypeFromMime("application/octet-stream", "planilha.xlsx")).toBeNull();
    expect(
      quickReplyMediaTypeFromMime(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBeNull();
    expect(quickReplyMediaTypeFromMime("text/plain")).toBeNull();
  });

  it("mime ausente ou vazio não vira anexo", () => {
    expect(quickReplyMediaTypeFromMime(null)).toBeNull();
    expect(quickReplyMediaTypeFromMime(undefined)).toBeNull();
    expect(quickReplyMediaTypeFromMime("")).toBeNull();
  });
});

describe("quickReplyMediaMaxSize", () => {
  it("PDF vai até 50 MB; imagem, áudio e vídeo ficam no teto geral", () => {
    expect(QUICK_REPLY_DOCUMENT_MAX_SIZE).toBe(50 * 1024 * 1024);
    expect(quickReplyMediaMaxSize("document")).toBe(QUICK_REPLY_DOCUMENT_MAX_SIZE);
    expect(quickReplyMediaMaxSize("video")).toBe(DEFAULT_MEDIA_MAX_SIZE);
    expect(quickReplyMediaMaxSize("image", 10 * 1024 * 1024)).toBe(10 * 1024 * 1024);
  });

  it("teto geral maior que 50 MB vale também para o PDF", () => {
    // O PDF nunca pode ficar MENOR que a mídia comum só por ter teto próprio.
    expect(quickReplyMediaMaxSize("document", 80 * 1024 * 1024)).toBe(80 * 1024 * 1024);
  });
});

function buildReply(overrides: Partial<QuickReply>): QuickReply {
  return {
    id: "reply-1",
    organizationId: "org-1",
    shortcut: "videomei",
    title: "Vídeo do MEI",
    content: "Segue o vídeo explicativo.",
    isGeneral: true,
    mediaUrl: null,
    mediaMimeType: null,
    mediaFilename: null,
    lastUsedAt: null,
    createdById: null,
    createdAt: new Date("2026-08-15T12:00:00Z"),
    updatedAt: new Date("2026-08-15T12:00:00Z"),
    ...overrides,
  };
}

describe("serializeQuickReply — bloco de mídia", () => {
  it("sem mídia sai media: null", () => {
    expect(serializeQuickReply(buildReply({})).media).toBeNull();
  });

  it("com mídia sai tipo derivado do mime, sem expor a chave do arquivo", () => {
    const serialized = serializeQuickReply(
      buildReply({
        mediaUrl: "quick-replies-org-1/123-abc.mp4",
        mediaMimeType: "video/mp4",
        mediaFilename: "explicativo.mp4",
      }),
    );
    expect(serialized.media).toEqual({
      type: "video",
      mimeType: "video/mp4",
      filename: "explicativo.mp4",
    });
    // A chave do storage nunca sai para o frontend — o binário vem só pela
    // rota autenticada GET /quick-replies/:id/media.
    expect(JSON.stringify(serialized)).not.toContain("quick-replies-org-1");
  });

  it("mime que deixou de ser válido não derruba a resposta: sai media: null", () => {
    const serialized = serializeQuickReply(
      buildReply({
        mediaUrl: "chave",
        mediaMimeType: "application/vnd.ms-excel",
        mediaFilename: "planilha.xls",
      }),
    );
    expect(serialized.media).toBeNull();
  });

  it("PDF anexado sai como documento", () => {
    const serialized = serializeQuickReply(
      buildReply({
        mediaUrl: "quick-replies-org-1/123-abc.pdf",
        mediaMimeType: "application/pdf",
        mediaFilename: "Guia escala 6x1.pdf",
      }),
    );
    expect(serialized.media).toEqual({
      type: "document",
      mimeType: "application/pdf",
      filename: "Guia escala 6x1.pdf",
    });
  });
});

/**
 * A regra que decide se o recurso vale para uma conversa é a mesma nas duas
 * pontas: a tela oferece e a API valida o envio direto da mídia
 * (POST /conversations/:id/quick-reply-media) com ela.
 */
describe("departmentResourceAppliesTo", () => {
  it("geral vale para qualquer conversa", () => {
    expect(departmentResourceAppliesTo(true, [], "dept-1")).toBe(true);
    expect(departmentResourceAppliesTo(true, [], null)).toBe(true);
  });

  it("conversa sem departamento aceita qualquer item visível", () => {
    expect(departmentResourceAppliesTo(false, ["dept-1"], null)).toBe(true);
  });

  it("restrito exige o departamento da conversa na lista", () => {
    expect(departmentResourceAppliesTo(false, ["dept-1", "dept-2"], "dept-2")).toBe(true);
    expect(departmentResourceAppliesTo(false, ["dept-1"], "dept-3")).toBe(false);
  });

  it("órfão (restrito sem departamento) não vale para conversa com departamento", () => {
    expect(departmentResourceAppliesTo(false, [], "dept-1")).toBe(false);
  });
});

describe("serializeQuickReply — último uso", () => {
  it("nunca usada sai lastUsedAt: null — a tela mostra 'Nunca usada'", () => {
    expect(serializeQuickReply(buildReply({})).lastUsedAt).toBeNull();
  });

  it("usada sai como ISO, para a tela formatar no fuso do navegador", () => {
    const serialized = serializeQuickReply(
      buildReply({ lastUsedAt: new Date("2026-08-15T18:30:00Z") }),
    );
    expect(serialized.lastUsedAt).toBe("2026-08-15T18:30:00.000Z");
  });
});
