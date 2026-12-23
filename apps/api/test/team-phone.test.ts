import { describe, expect, it } from "vitest";
import { assertTeamPhoneAvailable, findTeamMemberByPhone, normalizeTeamPhoneInput } from "../src/lib/team-phone.js";
import { MemoryPrisma } from "./helpers/memory-prisma.js";

/**
 * WhatsApp pessoal da equipe (`lib/team-phone.ts`): é ele que diz que a
 * mensagem RECEBIDA veio de uma atendente respondendo pelo celular, e não do
 * cliente. Errar para menos deixa a IA falando por cima da equipe; errar para
 * mais calaria a IA diante de um cliente de verdade.
 */

const ORG = "org-1";

function db() {
  const memory = new MemoryPrisma();
  memory.seed("organization", { id: ORG, name: "Azevedo" });
  memory.seed("organization", { id: "org-2", name: "Outra" });
  memory.seed("user", { id: "u-ana", organizationId: ORG, name: "Ana", role: "agent", status: "active", whatsappPhone: "5521999998888" });
  memory.seed("user", { id: "u-bia", organizationId: ORG, name: "Bia", role: "agent", status: "inactive", whatsappPhone: "5521977776666" });
  memory.seed("user", { id: "u-out", organizationId: "org-2", name: "Fora", role: "agent", status: "active", whatsappPhone: "5521955554444" });
  return memory.client();
}

describe("normalizeTeamPhoneInput", () => {
  it("grava com o 55, aceita máscara e trata vazio como limpar o campo", () => {
    expect(normalizeTeamPhoneInput("(21) 99999-8888")).toBe("5521999998888");
    expect(normalizeTeamPhoneInput("5521999998888")).toBe("5521999998888");
    expect(normalizeTeamPhoneInput("")).toBeNull();
    expect(normalizeTeamPhoneInput(null)).toBeNull();
  });

  it("recusa número que não é brasileiro em vez de gravar torto", () => {
    expect(() => normalizeTeamPhoneInput("123")).toThrow(/WhatsApp pessoal inválido/);
  });
});

describe("findTeamMemberByPhone", () => {
  it("reconhece a atendente com e sem o nono dígito, e pelo JID de telefone", async () => {
    const prisma = db();
    expect((await findTeamMemberByPhone(prisma, ORG, "5521999998888"))?.name).toBe("Ana");
    expect((await findTeamMemberByPhone(prisma, ORG, "552199998888"))?.name).toBe("Ana");
    expect((await findTeamMemberByPhone(prisma, ORG, "5521999998888@s.whatsapp.net"))?.name).toBe("Ana");
  });

  it("cliente, LID, inativo e outra organização não contam como equipe", async () => {
    const prisma = db();
    expect(await findTeamMemberByPhone(prisma, ORG, "5521911112222")).toBeNull();
    expect(await findTeamMemberByPhone(prisma, ORG, "112233445566@lid")).toBeNull();
    expect(await findTeamMemberByPhone(prisma, ORG, "5521977776666")).toBeNull();
    expect(await findTeamMemberByPhone(prisma, ORG, "5521955554444")).toBeNull();
    expect(await findTeamMemberByPhone(prisma, ORG, null)).toBeNull();
  });
});

describe("assertTeamPhoneAvailable", () => {
  it("recusa o mesmo WhatsApp em duas pessoas, mas deixa a própria pessoa regravar o dela", async () => {
    const prisma = db();
    await expect(assertTeamPhoneAvailable(prisma, ORG, "552199998888")).rejects.toThrow(/Ana/);
    await expect(assertTeamPhoneAvailable(prisma, ORG, "5521999998888", "u-ana")).resolves.toBeUndefined();
    await expect(assertTeamPhoneAvailable(prisma, ORG, "5521911112222")).resolves.toBeUndefined();
  });
});
