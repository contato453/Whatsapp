import { z } from "zod";
import type { Logger } from "pino";
import type {
  AzevedoOsCompany,
  AzevedoOsCompanyDetails,
  AzevedoOsContact,
  AzevedoOsGroupCompany,
  AzevedoOsPartner,
  AzevedoOsRequestLink,
  AzevedoOsRequestLinkType,
} from "@azvchat/shared";
import { AppError } from "../lib/errors.js";

/**
 * Variáveis de ambiente da integração, na ordem em que `enabled` as
 * confere. NUNCA são o valor — só o nome, que não é segredo — e servem a
 * três lugares: o aviso do boot (`index.ts`), a mensagem que o card mostra
 * a quem administra (`azevedoOsErrorMessage` no frontend) e a verificação
 * de saúde (`GET /integrations/azevedo-os/health`).
 */
export const AZEVEDO_OS_ENV_VARS = {
  url: "AZEVEDO_OS_API_URL",
  token: "AZEVEDO_OS_API_TOKEN",
} as const;

/**
 * Único ponto do AZVCHAT que fala com o Azevedo-OS.
 *
 * A comunicação é servidor-a-servidor: o token vive só aqui, e nenhuma rota
 * monta `fetch` para o Azevedo-OS por conta própria — do contrário, o
 * cabeçalho de autenticação apareceria em cinco lugares e um deles acabaria
 * vazando o segredo em log ou em resposta.
 *
 * Duas garantias que valem mais que a integração em si:
 *
 * 1. **O AZVCHAT não depende do Azevedo-OS para funcionar.** Toda falha vira
 *    `AzevedoOsError`, que a rota transforma em erro do card — a Inbox, as
 *    mensagens e o atendimento seguem inteiros.
 * 2. **O contrato externo pode mudar sem derrubar nada.** A resposta é
 *    validada com Zod só no que é indispensável (a empresa precisa ter um
 *    `id`), e cada campo é lido por uma lista de nomes aceitos. Campo que
 *    sumiu vira `null` e some do card.
 */

/** Motivo da falha — a rota decide o HTTP e a tela decide o texto. */
export type AzevedoOsFailure =
  | "disabled"
  | "unauthorized"
  | "not_found"
  | "timeout"
  | "unavailable"
  | "invalid_response";

const FAILURES: Record<AzevedoOsFailure, { status: number; code: string; message: string }> = {
  disabled: {
    status: 503,
    code: "azevedo_os_disabled",
    message: "Integração com o Azevedo-OS não configurada.",
  },
  // 401 do Azevedo-OS é problema de configuração da casa, não do usuário:
  // devolver 401 aqui derrubaria a sessão de quem está atendendo.
  unauthorized: {
    status: 502,
    code: "azevedo_os_unauthorized",
    message: "Não foi possível consultar o Azevedo-OS.",
  },
  not_found: {
    status: 404,
    code: "azevedo_os_company_not_found",
    message: "Empresa não encontrada no Azevedo-OS.",
  },
  timeout: {
    status: 504,
    code: "azevedo_os_timeout",
    message: "O Azevedo-OS não respondeu a tempo.",
  },
  unavailable: {
    status: 502,
    code: "azevedo_os_unavailable",
    message: "Não foi possível consultar o Azevedo-OS.",
  },
  invalid_response: {
    status: 502,
    code: "azevedo_os_unavailable",
    message: "Não foi possível consultar o Azevedo-OS.",
  },
};

/**
 * Erro da integração. A mensagem é sempre uma das fixas acima — nada do
 * corpo da resposta externa é repassado, porque resposta de erro de API
 * costuma ecoar o cabeçalho enviado, e o cabeçalho carrega o token.
 */
export class AzevedoOsError extends AppError {
  constructor(public readonly failure: AzevedoOsFailure) {
    const { status, code, message } = FAILURES[failure];
    super(message, status, code);
    this.name = "AzevedoOsError";
  }
}

/**
 * Só o `id` é obrigatório: sem ele não há vínculo possível. Número inteiro
 * também serve — há sistema que devolve id numérico —, e vira string aqui
 * para o resto do AZVCHAT tratar o ponteiro sempre do mesmo jeito.
 */
const idSchema = z.union([z.string(), z.number()]).transform((value) => String(value).trim());
const rawCompanySchema = z.object({ id: idSchema.refine((value) => value.length > 0) }).passthrough();
const rawListSchema = z.union([
  z.array(rawCompanySchema),
  z.object({ data: z.array(rawCompanySchema) }),
  z.object({ companies: z.array(rawCompanySchema) }),
  z.object({ results: z.array(rawCompanySchema) }),
]);
const rawSingleSchema = z.union([
  rawCompanySchema,
  z.object({ data: rawCompanySchema }),
  z.object({ company: rawCompanySchema }),
]);

type RawCompany = z.infer<typeof rawCompanySchema>;

/**
 * Nomes aceitos para cada campo, do mais provável para o menos. O contrato
 * publicado é camelCase; snake_case e os nomes em português entram porque
 * a mesma informação costuma trocar de roupa entre a API e o banco de
 * origem, e um rename lá não pode esvaziar o card aqui.
 */
const FIELD_ALIASES = {
  companyNumber: ["companyNumber", "company_number", "numero", "numeroEmpresa"],
  legalName: ["legalName", "legal_name", "razaoSocial", "razao_social"],
  tradeName: ["tradeName", "trade_name", "nomeFantasia", "nome_fantasia"],
  cnpj: ["cnpj", "document", "documento"],
  status: ["status", "situacao"],
  // O Azevedo-OS manda o rótulo pronto ao lado do código, de propósito, para
  // não existir um segundo dicionário de status deste lado do muro.
  statusLabel: ["statusLabel", "status_label", "situacaoRotulo"],
  taxRegime: ["taxRegime", "tax_regime", "regimeTributario", "regime_tributario"],
  payrollInfo: ["payrollInfo", "payroll_info", "folhaPagamento", "folha_pagamento"],
  contacts: ["contacts", "contatos"],
  requestLinks: ["requestLinks", "request_links", "linksDeSolicitacao", "links_de_solicitacao"],
} as const;

const REQUEST_LINK_ALIASES = {
  type: ["type", "slug", "tipo"],
  label: ["label", "name", "nome"],
  url: ["url", "link"],
} as const;

const CONTACT_ALIASES = {
  name: ["name", "nome"],
  role: ["type", "role", "tipo", "cargo", "funcao"],
  phone: ["phone", "telefone", "celular"],
  email: ["email", "e-mail"],
} as const;

/** Texto útil ou nada: string vazia e espaço em branco viram `null`. */
function readText(raw: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function readContacts(raw: Record<string, unknown>): AzevedoOsContact[] {
  for (const key of FIELD_ALIASES.contacts) {
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    return value
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map((item) => ({
        name: readText(item, CONTACT_ALIASES.name) ?? "",
        role: readText(item, CONTACT_ALIASES.role),
        phone: readText(item, CONTACT_ALIASES.phone),
        email: readText(item, CONTACT_ALIASES.email),
      }))
      // Contato sem nome não diz nada a quem atende e ainda ocupa uma linha.
      .filter((contact) => contact.name.length > 0);
  }
  return [];
}

/* --------------------------------------------------------------- *
 * Cadastro estendido (para a IA)
 * --------------------------------------------------------------- */

/**
 * Nomes aceitos para o cadastro estendido. O contrato publicado será
 * camelCase; os nomes em português entram pelo mesmo motivo do resto do
 * arquivo: um rename lá não pode esvaziar o que a IA sabe aqui.
 */
const DETAIL_ALIASES = {
  email: ["email", "e-mail"],
  phone: ["phone", "telefone"],
  address: ["address", "endereco"],
  zipCode: ["zipCode", "zip_code", "cep"],
  addressComplement: ["addressComplement", "address_complement", "complemento"],
  openingDate: ["openingDate", "opening_date", "dataAbertura", "data_abertura"],
  mainActivity: ["mainActivity", "main_activity", "cnaePrincipal", "cnae_principal"],
  secondaryActivities: ["secondaryActivities", "secondary_activities", "cnaesSecundarios", "cnaes_secundarios"],
  legalNature: ["legalNature", "legal_nature", "naturezaJuridica", "natureza_juridica"],
  size: ["size", "porte"],
  stateRegistration: ["stateRegistration", "state_registration", "inscricaoEstadual", "inscricao_estadual"],
  municipalRegistration: [
    "municipalRegistration",
    "municipal_registration",
    "inscricaoMunicipal",
    "inscricao_municipal",
  ],
  employeeCount: ["employeeCount", "employee_count", "vidas", "funcionarios"],
  partners: ["partners", "socios"],
  groupName: ["groupName", "group_name", "grupoNome", "grupo_nome"],
  groupCompanies: ["groupCompanies", "group_companies", "empresasDoGrupo", "empresas_do_grupo"],
} as const;

const PARTNER_ALIASES = {
  name: ["name", "nome"],
  role: ["role", "cargo", "qualificacao"],
  document: ["document", "cpfCnpj", "cpf_cnpj", "documento"],
  share: ["share", "percentual", "participacao"],
  legalRepresentative: ["legalRepresentative", "legal_representative", "responsavelLegal", "responsavel_legal"],
} as const;

/** O cadastro estendido pode vir dentro de `details` ou solto na empresa. */
const DETAILS_CONTAINER = ["details", "detalhes", "cadastro"] as const;

function readRecords(raw: Record<string, unknown>, keys: readonly string[]): Record<string, unknown>[] {
  for (const key of keys) {
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
  }
  return [];
}

/** Lista de textos ("cnaesSecundarios" pode vir como array) vira uma linha só. */
function readTextOrList(raw: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = raw[key];
    if (Array.isArray(value)) {
      const itens = value
        .map((item) => (typeof item === "string" ? item.trim() : typeof item === "number" ? String(item) : ""))
        .filter((item) => item.length > 0);
      if (itens.length > 0) return itens.join("; ");
    }
  }
  return readText(raw, keys);
}

function readBoolean(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (raw[key] === true) return true;
  }
  return false;
}

/** Participação: número vira "50%", texto passa como veio. */
function readShare(raw: Record<string, unknown>): string | null {
  for (const key of PARTNER_ALIASES.share) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) return `${value}%`;
  }
  return readText(raw, PARTNER_ALIASES.share);
}

function readPartners(raw: Record<string, unknown>): AzevedoOsPartner[] {
  return readRecords(raw, DETAIL_ALIASES.partners)
    .map((item) => ({
      name: readText(item, PARTNER_ALIASES.name) ?? "",
      role: readText(item, PARTNER_ALIASES.role),
      document: readText(item, PARTNER_ALIASES.document),
      share: readShare(item),
      legalRepresentative: readBoolean(item, PARTNER_ALIASES.legalRepresentative),
    }))
    .filter((partner) => partner.name.length > 0);
}

function readGroupCompanies(raw: Record<string, unknown>): AzevedoOsGroupCompany[] {
  return readRecords(raw, DETAIL_ALIASES.groupCompanies)
    .map((item) => ({
      legalName: readText(item, FIELD_ALIASES.legalName) ?? "",
      tradeName: readText(item, FIELD_ALIASES.tradeName),
      cnpj: readText(item, FIELD_ALIASES.cnpj),
      companyNumber: readText(item, FIELD_ALIASES.companyNumber),
    }))
    .filter((company) => company.legalName.length > 0);
}

/**
 * O cadastro estendido, ou `undefined` quando o Azevedo-OS não mandou nada
 * dele. Devolver um objeto vazio faria a IA "saber" que a empresa não tem
 * endereço nem sócio, quando o certo é "não foi informado".
 */
export function readCompanyDetails(raw: Record<string, unknown>): AzevedoOsCompanyDetails | undefined {
  let source = raw;
  for (const key of DETAILS_CONTAINER) {
    const value = raw[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      source = value as Record<string, unknown>;
      break;
    }
  }
  const details: AzevedoOsCompanyDetails = {
    email: readText(source, DETAIL_ALIASES.email),
    phone: readText(source, DETAIL_ALIASES.phone),
    address: readText(source, DETAIL_ALIASES.address),
    zipCode: readText(source, DETAIL_ALIASES.zipCode),
    addressComplement: readText(source, DETAIL_ALIASES.addressComplement),
    openingDate: readText(source, DETAIL_ALIASES.openingDate),
    mainActivity: readText(source, DETAIL_ALIASES.mainActivity),
    secondaryActivities: readTextOrList(source, DETAIL_ALIASES.secondaryActivities),
    legalNature: readText(source, DETAIL_ALIASES.legalNature),
    size: readText(source, DETAIL_ALIASES.size),
    stateRegistration: readText(source, DETAIL_ALIASES.stateRegistration),
    municipalRegistration: readText(source, DETAIL_ALIASES.municipalRegistration),
    employeeCount: readText(source, DETAIL_ALIASES.employeeCount),
    partners: readPartners(source),
    groupName: readText(source, DETAIL_ALIASES.groupName),
    groupCompanies: readGroupCompanies(source),
  };
  const hasAnything = Object.values(details).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== null,
  );
  return hasAnything ? details : undefined;
}

/** Mesmo formato do slug de página do Azevedo-OS (ver `requestLinkTypeFromVariable`). */
const REQUEST_LINK_TYPE = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;

/**
 * Só endereço http(s) passa. A URL vai parar no texto que o cliente recebe e
 * num link clicável da Inbox, e o contrato externo é lido com tolerância: um
 * `javascript:` ou um texto qualquer no lugar da URL não pode atravessar só
 * porque veio no campo certo.
 */
function readHttpUrl(raw: Record<string, unknown>): string | null {
  const value = readText(raw, REQUEST_LINK_ALIASES.url);
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Tipo e rótulo de um link (ou de um tipo do catálogo). Slug fora do formato é
 * descartado em vez de virar variável que ninguém consegue escrever. O rótulo
 * cai no slug quando o Azevedo-OS não manda o dele.
 */
function readRequestLinkType(item: Record<string, unknown>): AzevedoOsRequestLinkType | null {
  const type = readText(item, REQUEST_LINK_ALIASES.type)?.toLowerCase() ?? null;
  if (!type || !REQUEST_LINK_TYPE.test(type)) return null;
  return { type, label: readText(item, REQUEST_LINK_ALIASES.label) ?? type };
}

function readRequestLinks(raw: Record<string, unknown>): AzevedoOsRequestLink[] {
  for (const key of FIELD_ALIASES.requestLinks) {
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    const vistos = new Set<string>();
    const links: AzevedoOsRequestLink[] = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      // Link marcado com status diferente de ativo não vira variável: o
      // contrato manda só os vivos, e isto é a rede de proteção para o dia
      // em que ele passar a mandar todos com o estado ao lado.
      const status = readText(record, ["status", "situacao"]);
      if (status && !["active", "ativo"].includes(status.toLowerCase())) continue;
      const tipo = readRequestLinkType(record);
      const url = readHttpUrl(record);
      // Um link vivo por tipo e empresa é regra de lá; se vier repetido, o
      // primeiro vence, para a variável nunca trocar de link entre leituras.
      if (!tipo || !url || vistos.has(tipo.type)) continue;
      vistos.add(tipo.type);
      links.push({ ...tipo, url });
    }
    return links;
  }
  return [];
}

/* --------------------------------------------------------------- *
 * Filtros por característica do cliente (regime tributário e folha)
 * --------------------------------------------------------------- */

/**
 * Os dois endpoints que servem os filtros da Inbox. Eles existem porque o
 * recorte é de CONVERSAS, que só existem no banco do AZVCHAT, enquanto o
 * regime e a folha só existem no do Azevedo-OS: sem uma consulta capaz de
 * cruzar os dois bancos, o caminho é pedir a lista de identificadores das
 * empresas que batem com o critério e recortar as conversas por ela.
 *
 * Perceba o que NÃO se pede: a empresa inteira. Só os ids atravessam, porque
 * é só disso que o recorte precisa, e mandar o cadastro completo arrastaria
 * junto campo que não pode sair de lá.
 */

/** Uma opção com a contagem crua do Azevedo-OS (a contagem não sai da API). */
const facetOptionSchema = z.object({
  value: z.string().trim().min(1),
  label: z.string().trim().min(1).optional(),
  count: z.number().optional(),
});

const facetFieldSchema = z.object({
  options: z.array(facetOptionSchema).default([]),
  noneCount: z.number().optional(),
});

const rawFacetsSchema = z.union([
  z.object({ taxRegime: facetFieldSchema, payroll: facetFieldSchema }),
  z.object({ data: z.object({ taxRegime: facetFieldSchema, payroll: facetFieldSchema }) }),
]);

/** A lista de ids aceita as três formas que o contrato pode tomar. */
const rawIdsSchema = z.union([
  z.array(z.string()),
  z.object({ data: z.array(z.string()), truncated: z.boolean().optional() }),
  z.object({ ids: z.array(z.string()), truncated: z.boolean().optional() }),
]);

export interface AzevedoOsFacetField {
  options: Array<{ value: string; label: string }>;
  /** Quantas empresas estão com o campo em branco. Decide o "Sem informação". */
  noneCount: number;
}

export interface AzevedoOsCompanyFacets {
  taxRegime: AzevedoOsFacetField;
  payroll: AzevedoOsFacetField;
}

export interface AzevedoOsCompanyIds {
  ids: string[];
  /**
   * O Azevedo-OS teve mais empresas do que o teto dele e cortou a lista.
   * Não pode ser engolido: recorte truncado mostraria menos conversas do que
   * existem parecendo estar funcionando, que é o pior defeito possível aqui.
   */
  truncated: boolean;
}

/**
 * Critério do recorte. Pelo menos um dos dois vem preenchido, e cada um
 * aceita VÁRIOS valores: o filtro da Inbox é multisseleção, e os valores
 * marcados somam entre si. O Azevedo-OS recebe a lista separada por vírgula,
 * que é o formato que o endpoint de lá já aceita.
 */
export interface AzevedoOsCompanyCriteria {
  taxRegime?: string[];
  payroll?: string[];
}

/**
 * Rótulo de reserva quando o Azevedo-OS não mandar o dele: a chave do enum
 * fica legível, e nunca fica em branco. Não é dicionário de tradução, é rede
 * de proteção — quem nomeia o vocabulário continua sendo o dono do cadastro.
 */
function fallbackLabel(value: string): string {
  const texto = value.replace(/_/g, " ").trim();
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

function normalizeFacetField(raw: z.infer<typeof facetFieldSchema>): AzevedoOsFacetField {
  return {
    options: raw.options.map((option) => ({
      value: option.value.trim(),
      label: option.label?.trim() || fallbackLabel(option.value.trim()),
    })),
    noneCount: typeof raw.noneCount === "number" && raw.noneCount > 0 ? raw.noneCount : 0,
  };
}

export function normalizeCompany(raw: RawCompany): AzevedoOsCompany {
  const record = raw as Record<string, unknown>;
  return {
    id: raw.id,
    companyNumber: readText(record, FIELD_ALIASES.companyNumber),
    legalName: readText(record, FIELD_ALIASES.legalName),
    tradeName: readText(record, FIELD_ALIASES.tradeName),
    cnpj: readText(record, FIELD_ALIASES.cnpj),
    status: readText(record, FIELD_ALIASES.status),
    statusLabel: readText(record, FIELD_ALIASES.statusLabel),
    taxRegime: readText(record, FIELD_ALIASES.taxRegime),
    payrollInfo: readText(record, FIELD_ALIASES.payrollInfo),
    contacts: readContacts(record),
    requestLinks: readRequestLinks(record),
    details: readCompanyDetails(record),
  };
}

/** A lista de tipos aceita as mesmas três formas da lista de empresas. */
const rawRequestLinkTypesSchema = z.union([
  z.array(z.unknown()),
  z.object({ data: z.array(z.unknown()) }),
  z.object({ types: z.array(z.unknown()) }),
]);

/** Um arquivo achado na pasta do Drive da empresa (ver `searchCompanyDrive`). */
export interface AzevedoOsDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  modifiedAt: string | null;
  /** Caminho da pasta dentro da pasta da empresa, para o agente dizer onde achou. */
  folder: string;
  /** Só PDF pode ser mandado no grupo (decisão do Lincoln, 20/12/2026). */
  sendable: boolean;
}

export interface AzevedoOsDriveSearch {
  files: AzevedoOsDriveFile[];
  truncated: boolean;
  /** Falso quando a empresa não tem pasta no Drive: nada a procurar, não é falha. */
  folderConfigured: boolean;
}

export interface AzevedoOsDriveDownload {
  data: Buffer;
  mimeType: string;
  filename: string;
  sendable: boolean;
}

/**
 * Ler a pasta do Drive desce várias pastas, uma chamada ao Google por pasta.
 * O timeout das outras rotas (5 s) é para a Inbox não ficar pendurada; aqui
 * quem espera é o agente, e meio minuto ainda é menos que a espera da
 * resposta dele.
 */
export const AZEVEDO_OS_DRIVE_TIMEOUT_MS = 30_000;
/** Mesmo teto do lado de lá: PDF de cliente maior que isto é engano. */
export const AZEVEDO_OS_DRIVE_MAX_BYTES = 15 * 1024 * 1024;

const rawDriveSearchSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      mimeType: z.string(),
      size: z.number().nullable().optional(),
      modifiedAt: z.string().nullable().optional(),
      folder: z.string().optional(),
      sendable: z.boolean().optional(),
    }),
  ),
  truncated: z.boolean().optional(),
  folderConfigured: z.boolean().optional(),
});

export interface AzevedoOsPlan {
  /** Código estável (`premium`), o único comparado em código. Plano novo pode não ter. */
  code: string | null;
  label: string;
}

const rawPlansSchema = z.object({
  data: z.array(
    z.object({ id: idSchema, plan: z.string().trim().nullish(), planLabel: z.string().trim().min(1).nullish() }),
  ),
});

/** Cabe no endereço, e é o teto que o Azevedo-OS aceita por consulta. */
const PLANS_PER_CALL = 100;

export interface AzevedoOsClient {
  /** Falso quando falta URL ou token: a tela avisa em vez de tentar. */
  readonly enabled: boolean;
  /** Nomes das variáveis que faltam (vazio quando `enabled` é true). */
  readonly missingVars: readonly string[];
  /**
   * Instante da última consulta que teve sucesso — `null` se nunca houve
   * nenhuma. Só em memória: é telemetria operacional, não dado de negócio,
   * e reinicia com o processo (ver a verificação de saúde).
   */
  readonly lastSuccessAt: Date | null;
  searchCompanies(term: string, limit: number): Promise<AzevedoOsCompany[]>;
  getCompany(id: string): Promise<AzevedoOsCompany>;
  /** Valores possíveis de regime e folha, para montar os seletores. */
  companyFacets(): Promise<AzevedoOsCompanyFacets>;
  /** Ids das empresas que batem com o critério — só os ids. */
  companyIds(criteria: AzevedoOsCompanyCriteria): Promise<AzevedoOsCompanyIds>;
  /** Plano contratado de cada empresa (só o nome, nunca valor). Fora do mapa = desconhecido. */
  companyPlans(ids: string[]): Promise<Map<string, AzevedoOsPlan>>;
  /** Tipos de link de solicitação que uma empresa pode ter (catálogo, sem URL). */
  requestLinkTypes(): Promise<AzevedoOsRequestLinkType[]>;
  /** Endereço da empresa no Azevedo-OS; `null` quando não configurado. */
  companyWebUrl(id: string): string | null;
  /**
   * Procura arquivos na pasta do Drive DA EMPRESA. O Portal resolve a pasta
   * pelo id e deixa de fora a do Financeiro e a do certificado: daqui não sai
   * pasta nenhuma, e quem chama passa sempre o id da empresa da conversa.
   */
  searchCompanyDrive(companyId: string, query: string): Promise<AzevedoOsDriveSearch>;
  /** Baixa um arquivo da pasta da empresa. De outra empresa responde `not_found`. */
  downloadCompanyDriveFile(companyId: string, fileId: string): Promise<AzevedoOsDriveDownload>;
}

export interface AzevedoOsClientOptions {
  baseUrl?: string | null;
  token?: string | null;
  /** Modelo da URL da empresa na web, com `{id}` onde entra o identificador. */
  webUrlTemplate?: string | null;
  timeoutMs: number;
  logger: Logger;
  /** Injetado nos testes; em produção é o `fetch` global do Node. */
  fetchImpl?: typeof fetch;
}

export function createAzevedoOsClient(options: AzevedoOsClientOptions): AzevedoOsClient {
  const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "") ?? "";
  const token = options.token?.trim() ?? "";
  const enabled = baseUrl.length > 0 && token.length > 0;
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger;

  const missingVars: string[] = [];
  if (baseUrl.length === 0) missingVars.push(AZEVEDO_OS_ENV_VARS.url);
  if (token.length === 0) missingVars.push(AZEVEDO_OS_ENV_VARS.token);

  // Só em memória, de propósito (ver o comentário na interface): não vale
  // uma migration, e reiniciar o processo já é o pior caso ("nunca").
  let lastSuccessAt: Date | null = null;
  function markSuccess(): void {
    lastSuccessAt = new Date();
  }

  async function fetchRaw(path: string, timeoutMs: number, accept: string): Promise<Response> {
    if (!enabled) throw new AzevedoOsError("disabled");
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        headers: {
          // O token só existe nesta linha. Nunca vai para log, para o banco
          // nem para qualquer resposta do AZVCHAT.
          Authorization: `Bearer ${token}`,
          Accept: accept,
        },
        // Timeout curto e explícito: a Inbox não pode ficar pendurada
        // esperando um sistema externo que caiu.
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      logger.warn({ event: "azevedo_os_request_failed", path, timedOut }, "azevedo_os_request_failed");
      throw new AzevedoOsError(timedOut ? "timeout" : "unavailable");
    }

    if (!response.ok) {
      logger.warn({ event: "azevedo_os_response_error", path, status: response.status });
      if (response.status === 401 || response.status === 403) {
        throw new AzevedoOsError("unauthorized");
      }
      if (response.status === 404) throw new AzevedoOsError("not_found");
      throw new AzevedoOsError("unavailable");
    }
    return response;
  }

  async function call(path: string, timeoutMs = options.timeoutMs): Promise<unknown> {
    const response = await fetchRaw(path, timeoutMs, "application/json");
    try {
      return await response.json();
    } catch {
      logger.warn({ event: "azevedo_os_invalid_json", path });
      throw new AzevedoOsError("invalid_response");
    }
  }

  return {
    enabled,
    missingVars,
    get lastSuccessAt() {
      return lastSuccessAt;
    },

    async searchCompanies(term, limit) {
      const params = new URLSearchParams({ search: term, limit: String(limit) });
      const payload = await call(`/companies?${params.toString()}`);
      const parsed = rawListSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/companies" });
        throw new AzevedoOsError("invalid_response");
      }
      const list = Array.isArray(parsed.data)
        ? parsed.data
        : "data" in parsed.data
          ? parsed.data.data
          : "companies" in parsed.data
            ? parsed.data.companies
            : parsed.data.results;
      markSuccess();
      return list.slice(0, limit).map(normalizeCompany);
    },

    async getCompany(id) {
      const payload = await call(`/companies/${encodeURIComponent(id)}`);
      const parsed = rawSingleSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/companies/:id" });
        throw new AzevedoOsError("invalid_response");
      }
      const company =
        "id" in parsed.data
          ? parsed.data
          : "data" in parsed.data
            ? parsed.data.data
            : parsed.data.company;
      markSuccess();
      return normalizeCompany(company);
    },

    async companyFacets() {
      const payload = await call("/company-facets");
      const parsed = rawFacetsSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/company-facets" });
        throw new AzevedoOsError("invalid_response");
      }
      const data = "data" in parsed.data ? parsed.data.data : parsed.data;
      markSuccess();
      return {
        taxRegime: normalizeFacetField(data.taxRegime),
        payroll: normalizeFacetField(data.payroll),
      };
    },

    async companyIds(criteria) {
      const params = new URLSearchParams();
      if (criteria.taxRegime?.length) params.set("taxRegime", criteria.taxRegime.join(","));
      if (criteria.payroll?.length) params.set("payroll", criteria.payroll.join(","));
      // Chamar sem critério nenhum pediria a base inteira, e o Azevedo-OS
      // recusa com 400. Barrar aqui evita gastar a viagem para descobrir isso.
      if ([...params.keys()].length === 0) return { ids: [], truncated: false };

      const payload = await call(`/company-ids?${params.toString()}`);
      const parsed = rawIdsSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/company-ids" });
        throw new AzevedoOsError("invalid_response");
      }
      markSuccess();
      if (Array.isArray(parsed.data)) return { ids: parsed.data, truncated: false };
      const ids = "data" in parsed.data ? parsed.data.data : parsed.data.ids;
      return { ids, truncated: parsed.data.truncated === true };
    },

    async companyPlans(ids) {
      const plans = new Map<string, AzevedoOsPlan>();
      const unique = [...new Set(ids)];
      for (let start = 0; start < unique.length; start += PLANS_PER_CALL) {
        const slice = unique.slice(start, start + PLANS_PER_CALL);
        const payload = await call(`/company-plans?${new URLSearchParams({ ids: slice.join(",") }).toString()}`);
        const parsed = rawPlansSchema.safeParse(payload);
        if (!parsed.success) {
          logger.warn({ event: "azevedo_os_unexpected_payload", path: "/company-plans" });
          throw new AzevedoOsError("invalid_response");
        }
        for (const item of parsed.data.data) {
          if (item.planLabel) plans.set(item.id, { code: item.plan || null, label: item.planLabel });
        }
      }
      if (unique.length > 0) markSuccess();
      return plans;
    },

    async requestLinkTypes() {
      const payload = await call("/request-link-types");
      const parsed = rawRequestLinkTypesSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/request-link-types" });
        throw new AzevedoOsError("invalid_response");
      }
      const list = Array.isArray(parsed.data)
        ? parsed.data
        : "data" in parsed.data
          ? parsed.data.data
          : parsed.data.types;
      markSuccess();
      const vistos = new Set<string>();
      return list.flatMap((item) => {
        if (typeof item !== "object" || item === null) return [];
        const tipo = readRequestLinkType(item as Record<string, unknown>);
        if (!tipo || vistos.has(tipo.type)) return [];
        vistos.add(tipo.type);
        return [tipo];
      });
    },

    async searchCompanyDrive(companyId, query) {
      const params = new URLSearchParams({ q: query });
      const payload = await call(
        `/company-drive/${encodeURIComponent(companyId)}?${params.toString()}`,
        AZEVEDO_OS_DRIVE_TIMEOUT_MS,
      );
      const parsed = rawDriveSearchSchema.safeParse(payload);
      if (!parsed.success) {
        logger.warn({ event: "azevedo_os_unexpected_payload", path: "/company-drive/:id" });
        throw new AzevedoOsError("invalid_response");
      }
      markSuccess();
      return {
        files: parsed.data.data.map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: f.size ?? null,
          modifiedAt: f.modifiedAt ?? null,
          folder: f.folder ?? "",
          sendable: f.sendable === true,
        })),
        truncated: parsed.data.truncated === true,
        folderConfigured: parsed.data.folderConfigured !== false,
      };
    },

    async downloadCompanyDriveFile(companyId, fileId) {
      const response = await fetchRaw(
        `/company-drive/${encodeURIComponent(companyId)}/${encodeURIComponent(fileId)}`,
        AZEVEDO_OS_DRIVE_TIMEOUT_MS,
        "*/*",
      );
      const data = Buffer.from(await response.arrayBuffer());
      if (data.byteLength > AZEVEDO_OS_DRIVE_MAX_BYTES) throw new AzevedoOsError("invalid_response");
      let filename = "documento";
      try {
        filename = decodeURIComponent(response.headers.get("X-File-Name") ?? "") || filename;
      } catch {
        /* nome torto: fica o genérico, o arquivo é o que importa */
      }
      markSuccess();
      return {
        data,
        mimeType: (response.headers.get("Content-Type") ?? "application/octet-stream").split(";")[0]!.trim(),
        filename,
        sendable: response.headers.get("X-File-Sendable") === "true",
      };
    },

    companyWebUrl(id) {
      const template = options.webUrlTemplate?.trim();
      // Sem o endereço real configurado não há link: botão que abre uma URL
      // inventada é pior do que botão nenhum.
      if (!template) return null;
      return template.replace("{id}", encodeURIComponent(id));
    },
  };
}

/**
 * Repassa o erro, e para quem administra soma QUAL variável falta —
 * pedido explícito de 03/09/2026: o card dizia "não configurada" e ponto,
 * o que obrigava quem administra a adivinhar entre `AZEVEDO_OS_API_URL` e
 * `AZEVEDO_OS_API_TOKEN` (ou os dois) antes de abrir o `.env`. Nunca o
 * valor — só o nome, que não é segredo.
 *
 * Só reescreve quando as três condições batem: é `AzevedoOsError`, é
 * exatamente a falha `disabled` (as outras — timeout, 404, resposta
 * estranha — já dizem o que houve) e quem pediu é admin. Qualquer outro
 * erro sai como chegou.
 */
export function withAdminDetails(
  err: unknown,
  isAdmin: boolean,
  missingVars: readonly string[],
): never {
  if (err instanceof AzevedoOsError && err.failure === "disabled" && isAdmin && missingVars.length > 0) {
    throw new AppError(err.message, err.statusCode, err.code, { missingVars: [...missingVars] });
  }
  throw err;
}
