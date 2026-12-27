import { brazilPhoneVariants } from "@azvchat/shared";

/**
 * QUEM É DA EQUIPE, dentro da conversa.
 *
 * A resposta mandada por um número do escritório que não está entre os lidos,
 * ou pelo celular de alguém da equipe, chega como mensagem RECEBIDA, e num
 * grupo o remetente costuma vir só com o @lid, sem telefone. No primeiro teste
 * milhares dessas mensagens foram lidas como se o cliente as tivesse escrito.
 * Por isso, além do telefone, valem o nome e a assinatura "*Nome:*".
 */
export interface TeamDirectory {
  phones: ReadonlySet<string>;
  /** JIDs de pessoas da equipe cuja conversa individual foi deixada de fora. */
  externalIds: ReadonlySet<string>;
  names: readonly string[];
}

export const normalizeName = (value: string | null | undefined): string =>
  (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Nome igual ao do cadastro, ou começando por ele ("Azevedo Assessoria
 * Empresarial"). O começo só vale para nome com sobrenome: "Ana" casaria com
 * qualquer cliente chamada Ana Paula.
 */
export function isTeamName(value: string | null | undefined, names: readonly string[]): boolean {
  const name = normalizeName(value);
  return name !== "" && names.some((team) => name === team || (team.includes(" ") && name.startsWith(`${team} `)));
}

const SIGNATURE = /^\s*\*([^*\n]{3,40}):\*/;

export function signatureOf(content: string | null): string | null {
  return content?.match(SIGNATURE)?.[1] ?? null;
}

export function buildTeamDirectory(input: {
  instancePhones: Array<string | null>;
  users: Array<{ name: string; whatsappPhone?: string | null }>;
  excludedPeople: Array<{ externalChatId: string; title: string | null }>;
}): TeamDirectory {
  const phones = [
    ...input.instancePhones,
    ...input.users.map((user) => user.whatsappPhone ?? null),
    ...input.excludedPeople.map((person) =>
      person.externalChatId.endsWith("@s.whatsapp.net") ? (person.externalChatId.split("@")[0] ?? null) : null,
    ),
  ];
  return {
    phones: new Set(phones.flatMap((phone) => (phone ? brazilPhoneVariants(phone.replace(/\D/g, "")) : []))),
    externalIds: new Set(input.excludedPeople.map((person) => person.externalChatId)),
    names: [
      ...new Set([...input.users.map((user) => user.name), ...input.excludedPeople.map((p) => p.title)].map(normalizeName)),
    ].filter((name) => name.length >= 3),
  };
}
