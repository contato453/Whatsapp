import { describe, expect, it } from "vitest";
import {
  AstraNumberCheckError,
  extractEditedText,
  interpretAstraNumberCheck,
  parseInboundMessage,
} from "../src/astracalls/parse.js";
import { numberCheckHttpIsUnavailable } from "../src/provider.js";

describe("extractEditedText — edição do cliente", () => {
  it("pega o texto novo do raw quando o topo vem vazio", () => {
    // Caso do bug: data.text vazio, texto novo no raw (bolha ficava preta).
    expect(
      extractEditedText({
        edited: true,
        editedId: "X",
        text: "",
        raw: { conversation: "mensagem corrigida" },
      }),
    ).toBe("mensagem corrigida");
  });

  it("desembrulha invólucros (editedMessage/extendedTextMessage)", () => {
    expect(
      extractEditedText({
        edited: true,
        raw: { editedMessage: { message: { extendedTextMessage: { text: "novo texto" } } } },
      }),
    ).toBe("novo texto");
  });

  it("prefere o texto do topo quando existe", () => {
    expect(extractEditedText({ text: "do topo", raw: { conversation: "do raw" } })).toBe("do topo");
  });

  it("sem texto em lugar nenhum devolve string vazia (guard cuida do resto)", () => {
    expect(extractEditedText({ edited: true, raw: { protocolMessage: {} } })).toBe("");
  });
});

/**
 * O webhook `message` do AstraCalls entrega os campos mastigados no topo
 * (chat/sender/text/type) e a mensagem CRUA do whatsmeow em `raw`. Citação,
 * menções, opções de enquete e duração de áudio só existem dentro do `raw` —
 * estes testes provam que o parser os extrai (eram os bugs de responder,
 * enquete sem opções e áudio zerado).
 */

const noDownload = () => null;

describe("parseInboundMessage — extração do raw", () => {
  it("extrai a citação (reply) do contextInfo em grupo", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "120363000000000000@g.us",
        id: "MSG1",
        sender: "556799999999:5@lid",
        senderPhone: "556799999999",
        type: "text",
        text: "concordo",
        timestamp: 1788183258000,
        raw: {
          extendedTextMessage: {
            text: "concordo",
            contextInfo: {
              // whatsmeow serializa com I maiúsculo — era isto que passava batido
              stanzaID: "ORIGINAL123",
              participant: "556788888888@s.whatsapp.net",
              quotedMessage: { conversation: "e aí, tudo certo?" },
            },
          },
        },
      },
      noDownload,
    );
    expect(msg).not.toBeNull();
    expect(msg?.quotedExternalMessageId).toBe("ORIGINAL123");
    expect(msg?.quotedInfo?.content).toBe("e aí, tudo certo?");
    expect(msg?.quotedInfo?.type).toBe("text");
    expect(msg?.quotedInfo?.participantExternalId).toBe("556788888888@s.whatsapp.net");
  });

  it("extrai as opções da enquete recebida", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "556799999999@s.whatsapp.net",
        id: "MSG2",
        sender: "556799999999@s.whatsapp.net",
        type: "poll",
        text: "Qual dia?",
        timestamp: 1788183258000,
        raw: {
          pollCreationMessage: {
            name: "Qual dia?",
            options: [{ optionName: "Segunda" }, { optionName: "Terça" }],
          },
        },
      },
      noDownload,
    );
    expect(msg?.type).toBe("poll");
    expect(msg?.pollOptions).toEqual(["Segunda", "Terça"]);
  });

  it("extrai a duração do áudio recebido", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "556799999999@s.whatsapp.net",
        id: "MSG3",
        sender: "556799999999@s.whatsapp.net",
        type: "audio",
        timestamp: 1788183258000,
        mimetype: "audio/ogg; codecs=opus",
        raw: {
          audioMessage: { seconds: 12, PTT: true },
        },
      },
      // Áudio precisa de um download para virar mídia; devolvemos um qualquer.
      () => () => Promise.resolve(Buffer.from("")),
    );
    expect(msg?.type).toBe("audio");
    expect(msg?.mediaDurationSeconds).toBe(12);
  });

  it("extrai menções do contextInfo", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "120363000000000000@g.us",
        id: "MSG4",
        sender: "556799999999@s.whatsapp.net",
        type: "text",
        text: "@556788888888 olha isso",
        timestamp: 1788183258000,
        raw: {
          extendedTextMessage: {
            text: "@556788888888 olha isso",
            contextInfo: { mentionedJid: ["556788888888@s.whatsapp.net"] },
          },
        },
      },
      noDownload,
    );
    expect(msg?.mentionedExternalIds).toEqual(["556788888888@s.whatsapp.net"]);
  });

  it("pega mimeType e filename do raw quando o topo vem vazio (bug do download)", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "556799999999@s.whatsapp.net",
        id: "DOC1",
        sender: "556799999999@s.whatsapp.net",
        type: "document",
        fromMe: true,
        timestamp: 1788183258000,
        // topo vazio, como chega no echo de arquivo enviado por fora
        raw: {
          documentMessage: {
            mimetype: "application/pdf",
            fileName: "contrato.pdf",
          },
        },
      },
      () => () => Promise.resolve(Buffer.from("%PDF")),
    );
    expect(msg?.media?.mimeType).toBe("application/pdf");
    expect(msg?.media?.filename).toBe("contrato.pdf");
  });

  it("desembrulha efêmera, view-once, vídeo circular e resposta de botão em vez de descartar", () => {
    const base = {
      chat: "120363000000000000@g.us",
      sender: "556799999999@s.whatsapp.net",
      type: "unknown",
      timestamp: "2026-12-17T18:30:00.000Z",
    };
    const ephemeral = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "EFEMERA",
        raw: { ephemeralMessage: { message: { conversation: "some em 24h" } } },
      },
      noDownload,
    );
    expect(ephemeral?.type).toBe("text");
    expect(ephemeral?.content).toBe("some em 24h");
    expect(ephemeral?.timestamp.toISOString()).toBe("2026-12-17T18:30:00.000Z");

    const viewOnce = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "VIEW",
        raw: {
          viewOnceMessageV2: {
            message: { imageMessage: { mimetype: "image/jpeg", caption: "olha" } },
          },
        },
      },
      noDownload,
    );
    expect(viewOnce?.type).toBe("image");
    expect(viewOnce?.content).toBe("olha");
    expect(viewOnce?.media?.mimeType).toBe("image/jpeg");

    const extension = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "VIEWEXT",
        raw: {
          ephemeralMessage: {
            message: {
              viewOnceMessageV2Extension: {
                message: { videoMessage: { mimetype: "video/mp4", caption: "video" } },
              },
            },
          },
        },
      },
      noDownload,
    );
    expect(extension?.type).toBe("video");
    expect(extension?.content).toBe("video");

    const ptv = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "PTV",
        raw: { ptvMessage: { mimetype: "video/mp4", seconds: 8 } },
      },
      noDownload,
    );
    expect(ptv?.type).toBe("video");
    expect(ptv?.media?.mimeType).toBe("video/mp4");
    expect(ptv?.mediaDurationSeconds).toBe(8);

    const botao = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "BOTAO",
        raw: {
          ephemeralMessage: {
            message: {
              buttonsResponseMessage: { selectedButtonId: "op1", selectedDisplayText: "Sim, confirmo" },
            },
          },
        },
      },
      noDownload,
    );
    expect(botao?.type).toBe("text");
    expect(botao?.content).toBe("Sim, confirmo");

    const lista = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "LISTA",
        raw: {
          listResponseMessage: {
            title: "Contábil",
            singleSelectReply: { selectedRowId: "row-1" },
          },
        },
      },
      noDownload,
    );
    expect(lista?.content).toBe("Contábil");

    const modelo = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "MODELO",
        raw: { templateButtonReplyMessage: { selectedId: "btn-1", selectedDisplayText: "Quero renovar" } },
      },
      noDownload,
    );
    expect(modelo?.content).toBe("Quero renovar");

    const interativa = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "INTERATIVA",
        raw: { interactiveResponseMessage: { body: { text: "Opção A" } } },
      },
      noDownload,
    );
    expect(interativa?.content).toBe("Opção A");

    const viewOnceV1 = parseInboundMessage(
      "inst",
      {
        ...base,
        id: "VIEW1",
        raw: { viewOnceMessage: { message: { conversation: "uma vez" } } },
      },
      noDownload,
    );
    expect(viewOnceV1?.content).toBe("uma vez");
  });

  it("protocolo sem conteúdo continua fora da conversa", () => {
    expect(
      parseInboundMessage(
        "inst",
        {
          chat: "556799999999@s.whatsapp.net",
          id: "PROTO",
          sender: "556799999999@s.whatsapp.net",
          type: "unknown",
          timestamp: 1788183258000,
          raw: { protocolMessage: { type: 0 } },
        },
        noDownload,
      ),
    ).toBeNull();
  });

  it("mensagem simples (sem raw) não quebra e não inventa citação", () => {
    const msg = parseInboundMessage(
      "inst",
      {
        chat: "556799999999@s.whatsapp.net",
        id: "MSG5",
        sender: "556799999999@s.whatsapp.net",
        type: "text",
        text: "oi",
        timestamp: 1788183258000,
      },
      noDownload,
    );
    expect(msg?.quotedExternalMessageId).toBeNull();
    expect(msg?.quotedInfo).toBeNull();
    expect(msg?.pollOptions).toBeUndefined();
    expect(msg?.mediaDurationSeconds).toBeUndefined();
  });
});

describe("interpretAstraNumberCheck", () => {
  it("aceita o objeto direto e normaliza @c.us", () => {
    expect(
      interpretAstraNumberCheck({ exists: true, jid: "5521999990000@c.us" }),
    ).toEqual({ exists: true, jid: "5521999990000@s.whatsapp.net" });
  });

  it("número sem conta é exists false", () => {
    expect(interpretAstraNumberCheck({ exists: false })).toEqual({ exists: false, jid: null });
  });

  it("lê a lista e o envelope results", () => {
    expect(
      interpretAstraNumberCheck([{ exists: false }, { exists: true, jid: "5521999990000@s.whatsapp.net" }]),
    ).toEqual({ exists: true, jid: "5521999990000@s.whatsapp.net" });
    expect(
      interpretAstraNumberCheck({
        results: [{ onWhatsApp: true, jid: "5521999990000@s.whatsapp.net" }],
      }),
    ).toEqual({ exists: true, jid: "5521999990000@s.whatsapp.net" });
  });

  it("formato desconhecido é erro, não um não-tem-WhatsApp inventado", () => {
    expect(() => interpretAstraNumberCheck({ ok: true })).toThrow(AstraNumberCheckError);
    expect(() => interpretAstraNumberCheck({ exists: true })).toThrow(AstraNumberCheckError);
  });

  it("aceita a resposta do GET /contacts/check (exists + jid, sem lista)", () => {
    expect(
      interpretAstraNumberCheck({
        query: "+5521999990000",
        exists: true,
        numberExists: true,
        jid: "5521999990000@s.whatsapp.net",
        number: "5521999990000",
      }),
    ).toEqual({ exists: true, jid: "5521999990000@s.whatsapp.net" });
  });
});

describe("numberCheckHttpIsUnavailable", () => {
  it("405 e 404 de página ausente são rota indisponível", () => {
    expect(numberCheckHttpIsUnavailable(405, "")).toBe(true);
    expect(numberCheckHttpIsUnavailable(404, "404 page not found\n")).toBe(true);
  });

  it("404 em JSON é erro da API (sessão), não rota ausente", () => {
    expect(numberCheckHttpIsUnavailable(404, '{"error":"no such session"}')).toBe(false);
    expect(numberCheckHttpIsUnavailable(500, "boom")).toBe(false);
  });
});
