import type {
  AzevedoOsCompany,
  AzevedoOsCompanyDto,
  AzevedoOsFacetsDto,
  AzevedoOsFieldFacets,
  AzevedoOsHealthDto,
} from "@azvchat/shared";
import type { IntegrationToken } from "@azvchat/database";
import type { AzevedoOsClient, AzevedoOsCompanyFacets } from "../../services/azevedo-os-client.js";

/** DTO do token de integração para a tela de administração. */
export interface IntegrationTokenDto {
  id: string;
  name: string;
  /** Prefixo visível — o token em claro NUNCA sai daqui depois da criação. */
  tokenPrefix: string;
  whatsappInstanceId: string;
  /** Nome do número autorizado, quando ele ainda existe. */
  instanceName: string | null;
  active: boolean;
  lastUsedAt: string | null;
  usageCount: number;
  /** Destino no CRM de quem chega por este token; nulo = só envia mensagem. */
  crmPipelineId: string | null;
  crmPipelineName: string | null;
  /** Nula com funil = a primeira etapa do funil. */
  crmStageId: string | null;
  crmStageName: string | null;
  /** Preenchido = o token só manda PDF, e só neste grupo. */
  documentConversationId: string | null;
  documentGroupName: string | null;
  createdAt: string;
}

/**
 * Serializa o token para a tela. NUNCA inclui `tokenHash` — o segredo (e o
 * hash dele) fica no banco e só o valor em claro, mostrado uma vez na criação,
 * volta pela rota de criação.
 */
export function serializeIntegrationToken(
  token: IntegrationToken & {
    instance?: { name: string } | null;
    crmPipeline?: { name: string } | null;
    crmStage?: { name: string } | null;
    documentConversation?: { title: string; customTitle: string | null } | null;
  },
): IntegrationTokenDto {
  return {
    id: token.id,
    name: token.name,
    tokenPrefix: token.tokenPrefix,
    whatsappInstanceId: token.whatsappInstanceId,
    instanceName: token.instance?.name ?? null,
    active: token.active,
    lastUsedAt: token.lastUsedAt ? token.lastUsedAt.toISOString() : null,
    usageCount: token.usageCount,
    crmPipelineId: token.crmPipelineId,
    crmPipelineName: token.crmPipeline?.name ?? null,
    crmStageId: token.crmStageId,
    crmStageName: token.crmStage?.name ?? null,
    documentConversationId: token.documentConversationId,
    documentGroupName: token.documentConversation?.customTitle ?? token.documentConversation?.title ?? null,
    createdAt: token.createdAt.toISOString(),
  };
}

/**
 * DTO da empresa do Azevedo-OS.
 *
 * A empresa não é entidade do Prisma daqui, mas a regra da casa vale igual:
 * a resposta é montada campo a campo, nunca repassando o objeto recebido de
 * fora. Assim, campo novo (ou inesperado) do Azevedo-OS não atravessa a API
 * até o navegador sem alguém decidir que ele deve aparecer.
 *
 * `webUrl` é decidido no servidor porque depende de `AZEVEDO_OS_WEB_URL`,
 * configuração que o frontend não conhece — e vem nulo quando o endereço
 * real do Azevedo-OS não foi configurado.
 */
export function serializeAzevedoOsCompany(
  company: AzevedoOsCompany,
  webUrl: string | null,
): AzevedoOsCompanyDto {
  return {
    id: company.id,
    companyNumber: company.companyNumber,
    legalName: company.legalName,
    tradeName: company.tradeName,
    cnpj: company.cnpj,
    status: company.status,
    statusLabel: company.statusLabel,
    taxRegime: company.taxRegime,
    payrollInfo: company.payrollInfo,
    contacts: company.contacts.map((contact) => ({
      name: contact.name,
      role: contact.role,
      phone: contact.phone,
      email: contact.email,
    })),
    // A URL é o próprio link que o cliente abre sem login: sai para quem já
    // enxerga a conversa (é para mandar a ele), e para mais ninguém — esta
    // função só é chamada por rota que validou o acesso à conversa.
    requestLinks: company.requestLinks.map((link) => ({
      type: link.type,
      label: link.label,
      url: link.url,
    })),
    webUrl,
  };
}

/**
 * DTO das facetas que alimentam os dois seletores da Inbox.
 *
 * **A contagem do Azevedo-OS não atravessa.** Ele manda quantas empresas há
 * em cada valor, e é útil — mas do lado de cá o número seria lido como
 * quantidade de conversas, e "Simples (191)" ao lado de uma lista com doze
 * linhas faria a equipe achar que o filtro está quebrado. A contagem é usada
 * aqui mesmo, e só para uma decisão: oferecer ou não o "Sem informação".
 */
export function serializeAzevedoOsFacets(facets: AzevedoOsCompanyFacets): AzevedoOsFacetsDto {
  const field = (raw: AzevedoOsCompanyFacets["taxRegime"]): AzevedoOsFieldFacets => ({
    options: raw.options.map((option) => ({ value: option.value, label: option.label })),
    hasNone: raw.noneCount > 0,
  });
  return { taxRegime: field(facets.taxRegime), payroll: field(facets.payroll) };
}

/**
 * DTO da verificação de saúde, só para admin (`GET
 * /integrations/azevedo-os/health`). `reachable` chega pronto de quem
 * chamou a rota — é o resultado de uma consulta ao vivo feita ali, e esta
 * função só empacota o que o client já sabe sobre si mesmo.
 */
export function serializeAzevedoOsHealth(
  client: Pick<AzevedoOsClient, "enabled" | "missingVars" | "lastSuccessAt">,
  reachable: boolean | null,
): AzevedoOsHealthDto {
  return {
    configured: client.enabled,
    missingVars: [...client.missingVars],
    reachable,
    lastSuccessAt: client.lastSuccessAt ? client.lastSuccessAt.toISOString() : null,
  };
}
