import { describe, expect, it } from "vitest";
import { searchSnippet, splitHighlight } from "@/lib/chat-search";

describe("splitHighlight", () => {
  it("marca o termo sem diferenciar maiúscula nem acento", () => {
    expect(splitHighlight("Certificado da Vigilância Sanitária", "vigilancia")).toEqual([
      { text: "Certificado da ", match: false },
      { text: "Vigilância", match: true },
      { text: " Sanitária", match: false },
    ]);
  });

  it("marca todas as ocorrências", () => {
    const parts = splitHighlight("taxa, taxa e TAXA", "taxa");
    expect(parts.filter((part) => part.match).map((part) => part.text)).toEqual([
      "taxa",
      "taxa",
      "TAXA",
    ]);
    expect(parts.map((part) => part.text).join("")).toBe("taxa, taxa e TAXA");
  });

  it("sem ocorrência devolve o texto inteiro sem marca", () => {
    expect(splitHighlight("boleto anexo", "pix")).toEqual([{ text: "boleto anexo", match: false }]);
  });

  it("termo vazio não marca nada", () => {
    expect(splitHighlight("boleto", "  ")).toEqual([{ text: "boleto", match: false }]);
  });
});

describe("searchSnippet", () => {
  const longa =
    "*Jacqueline Almeida:* Para darmos andamento à emissão do Certificado da Vigilância Sanitária da empresa Padaria Pão Quente Ltda, precisamos do comprovante da taxa paga até sexta-feira.";

  it("texto curto volta inteiro, com as quebras de linha achatadas", () => {
    expect(searchSnippet("Bom dia\nsegue o boleto", "boleto")).toBe("Bom dia segue o boleto");
  });

  it("centraliza o trecho no termo, para mostrar o que vem depois dele", () => {
    const snippet = searchSnippet(longa, "padaria", 30);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet).toContain("Padaria Pão Quente");
    expect(snippet).not.toContain("Jacqueline");
  });

  it("não corta palavra ao meio", () => {
    const snippet = searchSnippet(longa, "padaria", 30).replace(/…/g, "");
    const words = longa.split(" ");
    for (const word of snippet.split(" ")) expect(words).toContain(word);
  });

  it("termo ausente mostra o começo", () => {
    expect(searchSnippet(longa, "arquivo.pdf", 30).startsWith("*Jacqueline")).toBe(true);
  });
});
