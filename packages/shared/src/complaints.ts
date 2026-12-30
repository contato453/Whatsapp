/**
 * RECLAMAÇÕES — o agente revisor que lê as conversas toda noite.
 *
 * Fonte única dos dois lados: a API valida a resposta da IA contra estas
 * listas, o prompt é montado com elas e a tela as usa para rotular.
 *
 * Decisões do escritório (dezembro de 2026) que explicam o desenho:
 * - só RECLAMAÇÃO. Qualidade da resposta e tempo de resposta são do Quality;
 * - CS e Financeiro sempre SEPARADOS, e quem separa é o ASSUNTO, nunca o
 *   número: a maioria das reclamações do Financeiro aparece no chip da CS;
 * - quem vê cada área é uma lista de PESSOAS, não um papel.
 */

export const COMPLAINT_AREAS = ["cs", "financeiro"] as const;
export type ComplaintArea = (typeof COMPLAINT_AREAS)[number];
export const COMPLAINT_AREA_LABELS: Record<ComplaintArea, string> = {
  cs: "CS",
  financeiro: "Financeiro",
};

export const COMPLAINT_SEVERITIES = ["pesada", "leve"] as const;
export type ComplaintSeverity = (typeof COMPLAINT_SEVERITIES)[number];
export const COMPLAINT_SEVERITY_LABELS: Record<ComplaintSeverity, string> = {
  pesada: "Pesada",
  leve: "Leve",
};

/**
 * O que está em jogo. É a chave das "mais graves": primeiro o risco de perder
 * o cliente, depois o prejuízo que já aconteceu, depois o que pode acontecer.
 * A ORDEM DA LISTA É A ORDEM DO RELATÓRIO.
 */
export const COMPLAINT_IMPACTS = [
  "perda_cliente",
  "prejuizo_ocorrido",
  "risco_prejuizo",
  "erro_escritorio",
  "incomodo",
] as const;
export type ComplaintImpact = (typeof COMPLAINT_IMPACTS)[number];
export const COMPLAINT_IMPACT_LABELS: Record<ComplaintImpact, string> = {
  perda_cliente: "Risco de perder o cliente",
  prejuizo_ocorrido: "Prejuízo já aconteceu",
  risco_prejuizo: "Risco de prejuízo",
  erro_escritorio: "Erro do escritório",
  incomodo: "Incômodo sem prejuízo",
};

/**
 * FATOS que a IA aponta e que o CÓDIGO transforma em gravidade.
 *
 * No primeiro teste a IA dizia direto "pesada" ou "leve", com uma definição
 * aberta ("pode causar prejuízo"), e marcou 183 pesadas onde a leitura humana
 * viu 53. Pergunta objetiva tem resposta estável; julgamento, não.
 *
 * `erro_do_escritorio` é regra do dono do escritório (28/12/2026): todo erro
 * nosso é reclamação pesada, mesmo o que já foi corrigido e não custou nada.
 */
export const COMPLAINT_FACTS = [
  "quer_sair",
  "prejuizo_ocorrido",
  "dados_de_outra_empresa",
  "operacao_parada",
  "vencido_ou_vence_hoje",
  "valor_errado",
  "risco_de_processo_ou_multa",
  "contesta_cobranca_do_escritorio",
  "disse_que_esta_sendo_prejudicado",
  "erro_do_escritorio",
] as const;
export type ComplaintFact = (typeof COMPLAINT_FACTS)[number];

const FACT_IMPACT: Record<ComplaintFact, ComplaintImpact> = {
  quer_sair: "perda_cliente",
  prejuizo_ocorrido: "prejuizo_ocorrido",
  dados_de_outra_empresa: "prejuizo_ocorrido",
  operacao_parada: "prejuizo_ocorrido",
  vencido_ou_vence_hoje: "risco_prejuizo",
  valor_errado: "risco_prejuizo",
  risco_de_processo_ou_multa: "risco_prejuizo",
  contesta_cobranca_do_escritorio: "risco_prejuizo",
  disse_que_esta_sendo_prejudicado: "risco_prejuizo",
  erro_do_escritorio: "erro_escritorio",
};

/** Qualquer fato torna a reclamação pesada; o mais grave dá o impacto. */
export function classifyComplaint(facts: readonly ComplaintFact[]): {
  severity: ComplaintSeverity;
  impact: ComplaintImpact;
} {
  const impact = COMPLAINT_IMPACTS.find((candidate) => facts.some((fact) => FACT_IMPACT[fact] === candidate));
  return impact ? { severity: "pesada", impact } : { severity: "leve", impact: "incomodo" };
}

export const COMPLAINT_SITUATIONS = ["aberta", "resolvida"] as const;
export type ComplaintSituation = (typeof COMPLAINT_SITUATIONS)[number];
export const COMPLAINT_SITUATION_LABELS: Record<ComplaintSituation, string> = {
  aberta: "Em aberto",
  resolvida: "Resolvida",
};

/** A conferência humana. Descartada sai do relatório; não conferida entra. */
export const COMPLAINT_REVIEW_STATUSES = ["pending", "confirmed", "discarded"] as const;
export type ComplaintReviewStatus = (typeof COMPLAINT_REVIEW_STATUSES)[number];
export const COMPLAINT_REVIEW_STATUS_LABELS: Record<ComplaintReviewStatus, string> = {
  pending: "Para conferir",
  confirmed: "Confirmada",
  discarded: "Descartada",
};

export const COMPLAINT_RUN_KINDS = ["nightly", "test"] as const;
export type ComplaintRunKind = (typeof COMPLAINT_RUN_KINDS)[number];
export const COMPLAINT_RUN_KIND_LABELS: Record<ComplaintRunKind, string> = {
  nightly: "Leitura diária",
  test: "Teste",
};
export const COMPLAINT_RUN_STATUSES = ["running", "completed", "partial", "failed"] as const;
export type ComplaintRunStatus = (typeof COMPLAINT_RUN_STATUSES)[number];
export const COMPLAINT_RUN_STATUS_LABELS: Record<ComplaintRunStatus, string> = {
  running: "Lendo",
  completed: "Concluída",
  partial: "Incompleta",
  failed: "Falhou",
};

/** Motivo é CÓDIGO no banco, nunca frase: a tela traduz. */
export const COMPLAINT_FAILURE_LABELS = {
  ai_not_configured: "A inteligência artificial não está configurada.",
  ai_unavailable: "A IA não respondeu (chave, crédito ou serviço fora do ar).",
  budget_blocked: "O orçamento mensal da IA foi atingido.",
  cost_cap: "A leitura parou no teto de custo.",
  some_conversations_failed: "Algumas conversas não puderam ser lidas e ficam para a próxima noite.",
  interrupted: "O sistema reiniciou no meio da leitura.",
  unexpected: "Erro inesperado durante a leitura.",
} as const;
export type ComplaintFailureReason = keyof typeof COMPLAINT_FAILURE_LABELS;

export const COMPLAINT_LIMITS = {
  /** Hora (do escritório) da leitura enquanto o envio está desligado. */
  nightlyHour: 3,
  /** Com o envio ligado, a leitura começa este tanto antes do relatório. */
  readLeadMinutes: 10,
  /** Teto de custo da leitura da noite. A normal custa centavos. */
  nightlyCostCapUsd: 0.5,
  /** Teto de custo do teste sobre o período escolhido. */
  testCostCapUsd: 0.6,
  testMaxDays: 45,
  /** Áudio mais longo que isto não é transcrito. */
  maxAudioSeconds: 600,
  /** Caracteres de conversa por chamada. */
  maxCharsPerCall: 10_000,
  /** Mensagens anteriores que vão junto só como contexto. */
  contextMessages: 25,
  /** Mensagens em volta de cada candidata que vão para a conferência. */
  checkWindow: 15,
  /** Conversa nunca lida: até onde a leitura da noite volta. */
  firstReadHours: 24,
  topCount: 10,
  companyRankingCount: 5,
} as const;

export const COMPLAINT_DEFAULTS = {
  sendTime: "19:00",
} as const;

export interface ComplaintAccessDto {
  /** Áreas que esta pessoa vê. */
  areas: ComplaintArea[];
  /** Áreas em que ela confirma ou descarta. */
  reviewAreas: ComplaintArea[];
  /** Configura o módulo (só administrador). */
  canConfigure: boolean;
}

export interface ComplaintDto {
  id: string;
  area: ComplaintArea;
  /** A IA ficou em dúvida sobre a área; por isso caiu no Financeiro. */
  areaUncertain: boolean;
  severity: ComplaintSeverity;
  impact: ComplaintImpact;
  situation: ComplaintSituation;
  reviewStatus: ComplaintReviewStatus;
  reviewNote: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  companyName: string;
  complainantName: string | null;
  reason: string;
  excerpt: string;
  handledByName: string | null;
  outcome: string | null;
  repeatCount: number;
  fromAudio: boolean;
  occurredAt: string;
  conversationId: string | null;
  instanceName: string | null;
}

export interface ComplaintSummaryDto {
  total: number;
  heavy: number;
  light: number;
  open: number;
  confirmed: number;
  top: ComplaintDto[];
  companies: Array<{ name: string; total: number; heavy: number }>;
}

export interface ComplaintRunDto {
  id: string;
  kind: ComplaintRunKind;
  status: ComplaintRunStatus;
  failureReason: ComplaintFailureReason | null;
  periodFrom: string;
  periodTo: string;
  conversationCount: number;
  processedCount: number;
  failedCount: number;
  complaintCount: number;
  costMicros: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface ComplaintViewerDto {
  userId: string;
  areas: ComplaintArea[];
  reviewAreas: ComplaintArea[];
}

export interface ComplaintSettingsDto {
  enabled: boolean;
  /** Enquanto desligado, nada sai no WhatsApp. */
  sendEnabled: boolean;
  /** Hora do relatório, de segunda a sexta. */
  sendTime: string;
  model: string | null;
  instanceIds: string[];
  excludedConversationIds: string[];
  csConversationId: string | null;
  financeiroConversationId: string | null;
  viewers: ComplaintViewerDto[];
}

/** Quem lê o grupo de destino DENTRO do AZVCHAT sem estar na lista da área. */
export interface ComplaintExposureDto {
  area: ComplaintArea;
  names: string[];
  /** Estes estão na lista e NÃO podem ver esta área: o envio fica travado. */
  blocked: string[];
}

export interface ComplaintSettingsOptionsDto {
  instances: Array<{ id: string; name: string }>;
  users: Array<{ id: string; name: string; isAdmin: boolean }>;
  groups: Array<{ id: string; title: string; instanceName: string | null }>;
  /** Conversas individuais dos números lidos: só para deixar de fora. */
  individuals: Array<{ id: string; title: string; instanceName: string | null }>;
}

/** Ordem das mais graves. Vale para o top 10 da tela e para o do WhatsApp. */
export function compareComplaints(
  a: Pick<ComplaintDto, "severity" | "impact" | "repeatCount" | "situation" | "occurredAt">,
  b: Pick<ComplaintDto, "severity" | "impact" | "repeatCount" | "situation" | "occurredAt">,
): number {
  return (
    COMPLAINT_SEVERITIES.indexOf(a.severity) - COMPLAINT_SEVERITIES.indexOf(b.severity) ||
    COMPLAINT_IMPACTS.indexOf(a.impact) - COMPLAINT_IMPACTS.indexOf(b.impact) ||
    COMPLAINT_SITUATIONS.indexOf(a.situation) - COMPLAINT_SITUATIONS.indexOf(b.situation) ||
    b.repeatCount - a.repeatCount ||
    Date.parse(b.occurredAt) - Date.parse(a.occurredAt)
  );
}

/**
 * O resumo de uma área. A tela e a mensagem do WhatsApp usam ESTA função: duas
 * contas separadas fariam o grupo receber um número e a tela mostrar outro.
 * Descartada não conta em lugar nenhum.
 */
export function summarizeComplaints(items: Array<ComplaintDto & { companyKey?: string }>): ComplaintSummaryDto {
  const valid = items.filter((item) => item.reviewStatus !== "discarded");
  const companies = new Map<string, { name: string; total: number; heavy: number }>();
  for (const item of valid) {
    const key = item.companyKey ?? item.companyName;
    const entry = companies.get(key) ?? { name: item.companyName, total: 0, heavy: 0 };
    entry.total += 1;
    if (item.severity === "pesada") entry.heavy += 1;
    companies.set(key, entry);
  }
  const heavy = valid.filter((item) => item.severity === "pesada").length;
  return {
    total: valid.length,
    heavy,
    light: valid.length - heavy,
    open: valid.filter((item) => item.situation === "aberta").length,
    confirmed: valid.filter((item) => item.reviewStatus === "confirmed").length,
    top: [...valid].sort(compareComplaints).slice(0, COMPLAINT_LIMITS.topCount),
    companies: [...companies.values()]
      .sort((a, b) => b.total - a.total || b.heavy - a.heavy || a.name.localeCompare(b.name, "pt-BR"))
      .slice(0, COMPLAINT_LIMITS.companyRankingCount),
  };
}
