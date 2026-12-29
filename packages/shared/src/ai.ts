/**
 * Inteligência artificial — a fonte única do domínio.
 *
 * Tudo o que a API valida, a tela desenha e o motor de atendimento por IA
 * executa sai daqui: provedores, estados, a CONFIGURAÇÃO ESTRUTURADA do
 * agente (campos, e não um prompt solto), as capacidades que viram
 * ferramentas, os gatilhos de transferência, a tabela de preços por modelo e
 * os DTOs. Duplicar qualquer um desses no frontend ou na API é bug — é a
 * mesma regra do resto do `@azvchat/shared`.
 *
 * O desenho tem duas peças separadas de propósito, e a separação é a
 * decisão mais importante aqui:
 *
 *   - o AGENTE (`AiAgent`) é a configuração reutilizável — objetivo, limites,
 *     conhecimento, permissões. Configura-se "IA Comercial" UMA vez;
 *   - a AUTOMAÇÃO (`AiAutomation`) é o gatilho que põe o agente para atender:
 *     "conversa individual que chega neste número, sem responsável, vai para
 *     a IA Comercial". A mesma IA serve a várias automações sem ser
 *     "treinada" de novo em cada uma.
 *
 * Este repositório NÃO tem construtor visual de fluxos, CRM nem follow-up
 * como módulos próprios (ver CLAUDE.md §20). A automação é o "bloco de IA"
 * possível hoje; as ações da IA reutilizam o que existe — etiquetas, notas
 * internas, status do atendimento, o Follow-up Automático (a regra que valer
 * para a conversa), atribuição e transferência de departamento.
 */

import { DEFAULT_SCHEDULE_MODE, type ScheduleMode } from "./attendance.js";
import type { ConversationStatus, ConversationType } from "./enums.js";
import type { AiAttachmentKind } from "./message-media.js";

// ---------------------------------------------------------------------------
// Provedores
// ---------------------------------------------------------------------------

export const AI_PROVIDERS = ["openai"] as const;
export type AiProviderKind = (typeof AI_PROVIDERS)[number];

export const AI_PROVIDER_LABELS: Record<AiProviderKind, string> = {
  openai: "OpenAI",
};

export function isAiProviderKind(value: string): value is AiProviderKind {
  return (AI_PROVIDERS as readonly string[]).includes(value);
}

export const AI_PROVIDER_STATUSES = ["not_connected", "connected", "error"] as const;
export type AiProviderStatus = (typeof AI_PROVIDER_STATUSES)[number];

export const AI_PROVIDER_STATUS_LABELS: Record<AiProviderStatus, string> = {
  not_connected: "Não conectado",
  connected: "Conectado",
  error: "Com erro",
};

/**
 * Modelos conhecidos, com a finalidade escrita para quem escolhe. É o
 * CATÁLOGO DE RESERVA: a lista de verdade vem do provedor (`GET /v1/models`)
 * e é guardada em cache; este catálogo entra quando o provedor não responde
 * e para dar rótulo/finalidade a um id que ele devolve pelado.
 *
 * Preços em DÓLARES POR MILHÃO de tokens, entrada e saída, conforme a tabela
 * pública da OpenAI na data de escrita (dez/2026). Custo é ESTIMATIVA: a
 * tela diz isso, e modelo fora da tabela sai como "sem tabela de preço" em
 * vez de custo zero, que seria mentira mais perigosa. Quem administra pode
 * sobrepor o preço em Consumo e Limites.
 *
 * MODELO TEM PRAZO DE VALIDADE. A OpenAI desliga os antigos com data marcada, e
 * chamada a modelo desligado é erro permanente: a IA larga o cliente no aviso
 * de contingência. `retiresOn` é essa data, e o modelo antigo CONTINUA no
 * catálogo depois dela de propósito: é o que permite traduzir a configuração
 * que ficou para trás (`currentAiModel`) em vez de falhar.
 */
export interface AiModelInfo {
  id: string;
  label: string;
  purpose: string;
  /** USD por 1M tokens de entrada; `null` = preço desconhecido. */
  inputPerMillion: number | null;
  /** USD por 1M tokens de saída; `null` = preço desconhecido. */
  outputPerMillion: number | null;
  /** Recomendado para atendimento (custo/qualidade). */
  recommended?: boolean;
  /** Dia (AAAA-MM-DD, UTC) em que a OpenAI desliga o modelo; ausente = sem data. */
  retiresOn?: string;
}

/**
 * Os três primeiros aceitam ferramenta (function calling) no endpoint que o
 * AZVCHAT usa. Terra, Astra e os Sol mais novos (6.1, 6.2) só aceitam pela
 * Responses API, e por isso não estão aqui nem na lista da tela.
 */
export const AI_MODEL_CATALOG: readonly AiModelInfo[] = [
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    purpose: "Padrão para atendimento: rápido e o mais barato da linha atual",
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    recommended: true,
  },
  {
    id: "gpt-6-sol",
    label: "GPT-6 Sol",
    purpose: "Mais capaz em instruções longas e casos delicados; custa 20 vezes mais que o Luna",
    inputPerMillion: 2,
    outputPerMillion: 10,
  },
  {
    id: "gpt-4.1-mini",
    label: "GPT-4.1 mini",
    purpose: "Geração anterior",
    inputPerMillion: 0.4,
    outputPerMillion: 1.6,
    retiresOn: "2027-01-14",
  },
  {
    id: "gpt-4.1",
    label: "GPT-4.1",
    purpose: "Geração anterior, mais capaz",
    inputPerMillion: 2,
    outputPerMillion: 8,
    retiresOn: "2027-01-14",
  },
  {
    id: "gpt-4o-mini",
    label: "GPT-4o mini",
    purpose: "Geração anterior",
    inputPerMillion: 0.15,
    outputPerMillion: 0.6,
    retiresOn: "2027-01-14",
  },
  {
    id: "gpt-4o",
    label: "GPT-4o",
    purpose: "Geração anterior, mais capaz",
    inputPerMillion: 2.5,
    outputPerMillion: 10,
    retiresOn: "2027-01-14",
  },
  {
    id: "gpt-5-mini",
    label: "GPT-5 mini",
    purpose: "Já desligado pela OpenAI",
    inputPerMillion: 0.25,
    outputPerMillion: 2,
    retiresOn: "2026-12-11",
  },
  {
    id: "gpt-5",
    label: "GPT-5",
    purpose: "Já desligado pela OpenAI",
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    retiresOn: "2026-12-11",
  },
  {
    id: "gpt-5-nano",
    label: "GPT-5 nano",
    purpose: "Já desligado pela OpenAI",
    inputPerMillion: 0.05,
    outputPerMillion: 0.4,
    retiresOn: "2026-12-11",
  },
  {
    id: "gpt-4.1-nano",
    label: "GPT-4.1 nano",
    purpose: "Já desligado pela OpenAI",
    inputPerMillion: 0.1,
    outputPerMillion: 0.4,
    retiresOn: "2026-10-23",
  },
];

export const AI_DEFAULT_MODEL = "gpt-6-luna";

/** "gpt-4.1-2025-04-14" sai do ar junto com "gpt-4.1": a data do id não conta. */
function withoutSnapshotDate(modelId: string): string {
  return modelId.replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

/** Dia em que o modelo (de chat ou de transcrição) sai do ar, ou `null`. */
export function aiModelRetiresOn(modelId: string): string | null {
  const id = withoutSnapshotDate(modelId);
  const info =
    AI_MODEL_CATALOG.find((model) => model.id === id) ?? AI_TRANSCRIPTION_MODELS.find((model) => model.id === id);
  return info?.retiresOn ?? null;
}

export function isAiModelRetired(modelId: string, now: Date = new Date()): boolean {
  const retiresOn = aiModelRetiresOn(modelId);
  return retiresOn != null && now.getTime() >= Date.parse(`${retiresOn}T00:00:00Z`);
}

/** " (sai do ar em 14/01/2027)" para as listas de escolha; vazio sem data. */
export function aiModelRetirementSuffix(model: { retiresOn?: string }): string {
  if (!model.retiresOn) return "";
  const [year, month, day] = model.retiresOn.split("-");
  return ` (sai do ar em ${day}/${month}/${year})`;
}

/**
 * O modelo de CHAT que deve ser chamado agora, a partir do configurado. Antes
 * da data de desligamento vale a escolha gravada, sem exceção; a partir dela, o
 * padrão do sistema responde no lugar. É REDE DE SEGURANÇA, e não o caminho da
 * troca: quem troca é a pessoa, na tela, testando. O que isto impede é o agente
 * esquecido num modelo morto parar de atender o cliente na virada do dia.
 *
 * Toda leitura de modelo configurado passa por aqui, ANTES da chamada, para o
 * consumo ser registrado com o modelo que de fato respondeu.
 */
export function currentAiModel(configured: string | null | undefined, now: Date = new Date()): string {
  const model = configured?.trim();
  if (!model || isAiModelRetired(model, now)) return AI_DEFAULT_MODEL;
  return model;
}

/** Informação do catálogo para um id de modelo, ou `null` se não conhecemos. */
export function aiModelInfo(modelId: string): AiModelInfo | null {
  return AI_MODEL_CATALOG.find((model) => model.id === modelId) ?? null;
}

/**
 * Preço por modelo, com a sobreposição da organização por cima do catálogo.
 * Devolve `null` quando NINGUÉM sabe o preço — e aí o custo não é calculado,
 * em vez de sair zero.
 */
export interface AiModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

export type AiPricingOverrides = Record<string, AiModelPricing>;

export function resolveModelPricing(
  modelId: string,
  overrides: AiPricingOverrides | null | undefined,
): AiModelPricing | null {
  const override = overrides?.[modelId];
  if (override) return override;
  const info = aiModelInfo(modelId);
  if (info && info.inputPerMillion != null && info.outputPerMillion != null) {
    return { inputPerMillion: info.inputPerMillion, outputPerMillion: info.outputPerMillion };
  }
  return null;
}

/** Um dólar em "micros" — a unidade em que o custo é guardado no banco (inteiro). */
export const AI_USD_MICROS = 1_000_000;

/**
 * Custo estimado de uma chamada, em micro-dólares. `null` quando o modelo
 * não tem preço conhecido: a chamada é registrada com os tokens, e o custo
 * dela some dos totais em vez de entrar como zero.
 */
export function estimateCostMicros(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  overrides?: AiPricingOverrides | null,
): number | null {
  const pricing = resolveModelPricing(modelId, overrides);
  if (!pricing) return null;
  const usd =
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion;
  return Math.round(usd * AI_USD_MICROS);
}

export function formatUsdFromMicros(micros: number | null): string {
  if (micros == null) return "—";
  const usd = micros / AI_USD_MICROS;
  return `US$ ${usd.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: usd < 1 ? 4 : 2 })}`;
}

// ---------------------------------------------------------------------------
// Transcrição de áudio — a IA "ouvindo" o cliente
// ---------------------------------------------------------------------------

/**
 * Modelos que transcrevem áudio, com o preço POR MINUTO.
 *
 * POR MINUTO, e não por token, de propósito: o `whisper-1` é cobrado por
 * minuto, e os modelos novos por token de ÁUDIO — uma unidade que ninguém
 * consegue estimar antes de mandar o arquivo, e que a resposta nem sempre
 * informa. A DURAÇÃO existe nas duas pontas (o WhatsApp já a manda, e ela fica
 * em `metadata.durationSeconds`), então é ela que serve de régua. O custo aqui
 * é estimativa, como todo o resto do módulo; sem preço no catálogo ou sem
 * duração conhecida, o custo fica NULO e a tela avisa — nunca zero.
 *
 * A tabela de preço do escritório (`pricingOverrides`) NÃO vale aqui: ela é
 * por milhão de tokens, outra unidade. Preço de transcrição que mudar entra
 * neste catálogo.
 */
export interface AiTranscriptionModelInfo {
  id: string;
  label: string;
  purpose: string;
  /** USD por minuto de áudio. Nulo = preço desconhecido. */
  perMinute: number | null;
  /** Mesmo significado do `retiresOn` do modelo de chat. */
  retiresOn?: string;
}

export const AI_TRANSCRIPTION_MODELS: readonly AiTranscriptionModelInfo[] = [
  {
    id: "gpt-4o-mini-transcribe",
    label: "GPT-4o mini transcribe",
    purpose: "Padrão até sair do ar: bom em português falado e o mais barato por minuto",
    perMinute: 0.003,
    retiresOn: "2027-02-26",
  },
  {
    id: "gpt-transcribe",
    label: "GPT transcribe",
    purpose: "Linha atual, mais precisa; substitui os demais a partir de 26/02/2027",
    perMinute: 0.0045,
  },
  {
    id: "gpt-4o-transcribe",
    label: "GPT-4o transcribe",
    purpose: "Mais preciso em áudio ruim, com ruído ou sotaque carregado; custa o dobro",
    perMinute: 0.006,
    retiresOn: "2027-02-26",
  },
  {
    id: "whisper-1",
    label: "Whisper",
    purpose: "Geração anterior, estável; serve de alternativa se os novos falharem",
    perMinute: 0.006,
    retiresOn: "2027-02-26",
  },
];

export const AI_DEFAULT_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

/** Quem assume quando o modelo de transcrição configurado (ou o padrão) sai do ar. */
export const AI_TRANSCRIPTION_SUCCESSOR = "gpt-transcribe";

/**
 * QUEM transcreve o áudio do cliente: a OpenAI (padrão, paga por minuto) ou o
 * Whisper rodando no PRÓPRIO servidor do AZVCHAT (sem custo de API, mas mais
 * lento e ocupando memória da VPS). Decisão do escritório em 27/12/2026, depois
 * de testar os dois com 20 áudios reais: o Whisper "medium" com a lista de
 * palavras abaixo chegou perto da OpenAI em valores, nomes e termos, levando
 * cerca de 1,2 s por segundo de áudio num processador só.
 *
 * Vale para o ÁUDIO de WhatsApp (atendimento por IA, Quality, Maya e a
 * transcrição de áudios antigos pela chave de leitura). A gravação de LIGAÇÃO
 * continua na OpenAI: meia hora de chamada levaria meia hora de servidor.
 */
export const AI_TRANSCRIPTION_ENGINES = ["openai", "local"] as const;
export type AiTranscriptionEngine = (typeof AI_TRANSCRIPTION_ENGINES)[number];

export const AI_TRANSCRIPTION_ENGINE_LABELS: Record<AiTranscriptionEngine, string> = {
  openai: "OpenAI (pago por minuto, mais rápido)",
  local: "Servidor do escritório (Whisper, sem custo de API)",
};

/**
 * O "vocabulário" que vai junto com o áudio para o Whisper local, como dica de
 * grafia. No teste de 26/12/2026 foi ele que consertou os termos ("INSS" saía
 * "NCS", "RioCard" saía "Ricardo"), enquanto o modelo maior consertou valores e
 * nomes; nenhum termo da lista apareceu em áudio que não o dizia. Só termos do
 * ofício e nomes da EQUIPE: nome de cliente aqui enviesaria a transcrição de
 * quem não é ele. Sem números, pelo mesmo motivo.
 */
export const AI_LOCAL_TRANSCRIPTION_PROMPT =
  "Atendimento por WhatsApp da Azevedo Assessoria, escritorio de contabilidade em Niteroi. " +
  "Termos comuns: INSS, FGTS, CNPJ, CPF, rescisão, admissão, demissão, férias, aviso prévio, holerite, " +
  "folha de pagamento, pró-labore, décimo terceiro, Simples Nacional, DAS, DEFIS, nota fiscal, " +
  "certificado digital, certificadora, ASO, CTPS, eSocial, RioCard, IBS, CBS, sindicato, carta de oposição. " +
  "Atendentes: Damiana e Priscila.";

/**
 * Como o ANEXO aparece PARA O MODELO no contexto do turno. As marcas moram aqui
 * porque dois lugares precisam concordar palavra por palavra: o motor, que
 * monta a linha da mensagem, e o prompt, que ensina o modelo a reconhecê-las.
 * Divergindo, o modelo leria "[áudio transcrito]" sem nunca ter sido avisado do
 * que isso significa — e trataria a leitura automática (que erra nome, valor e
 * CNPJ) como se o cliente tivesse digitado.
 *
 * `unavailable` é tão importante quanto `ok`: sem uma marca própria para "não
 * consegui ler", o anexo ilegível viraria um rótulo genérico e a IA seguiria a
 * conversa como se nada tivesse sido mandado.
 */
export const AI_ATTACHMENT_CONTEXT_LABELS: Record<AiAttachmentKind, { ok: string; unavailable: string }> = {
  audio: { ok: "[áudio transcrito]", unavailable: "[áudio que não foi possível transcrever]" },
  image: { ok: "[imagem descrita]", unavailable: "[imagem que não foi possível ver]" },
  document: { ok: "[documento lido]", unavailable: "[documento que não foi possível ler]" },
};

/**
 * Idioma informado ao provedor. A casa atende em português do Brasil, e a
 * dica reduz o caso clássico de transcrição errada: áudio curto ("oi", "tá
 * bom") que o modelo "ouve" em espanhol ou italiano.
 */
export const AI_TRANSCRIPTION_LANGUAGE = "pt";

export const AI_TRANSCRIPTION_LIMITS = {
  /**
   * Dez minutos. Acima disso não é recado, é reunião gravada: a transcrição
   * estouraria o contexto do turno e o custo por mensagem deixaria de ser
   * previsível. O áudio continua na conversa para a equipe ouvir.
   */
  maxSeconds: 600,
  /** Teto da API de transcrição da OpenAI é 25 MB; ficamos com folga. */
  maxBytes: 24 * 1024 * 1024,
} as const;

/**
 * A IMAGEM é lida pelo MESMO modelo de chat do agente, e por isso não tem
 * catálogo nem configuração de modelo própria: os modelos que o atendimento já
 * usa (linha GPT-4.1/4o/5) enxergam imagem, e o custo sai em token de entrada,
 * já coberto por `estimateCostMicros` e pela tabela de preço do escritório.
 * Modelo sem visão simplesmente recusa a chamada, e o anexo fica marcado como
 * não lido — o mesmo caminho de qualquer outra falha do provedor.
 */
export const AI_VISION_LIMITS = {
  /** Teto nosso, bem abaixo do que o provedor aceita: foto de celular passa longe disso. */
  maxBytes: 8 * 1024 * 1024,
  /**
   * A descrição é para o modelo entender o que veio, não para virar redação:
   * o teto de saída segura o custo de cada imagem em algo previsível.
   */
  maxOutputTokens: 400,
} as const;

/**
 * DOCUMENTO é lido AQUI (pdf-parse/mammoth/texto puro, o mesmo extrator da base
 * de conhecimento) e não custa chamada nenhuma — por isso não tem interruptor
 * de escritório, só a capacidade do agente. PDF digitalizado sem texto real cai
 * em `empty`: extrair imagem de página e passar por visão seria outro desenho,
 * com outro custo, e está registrado como limitação.
 */
export const AI_DOCUMENT_LIMITS = {
  maxBytes: 12 * 1024 * 1024,
  /** Extensões que o extrator sabe abrir; o resto vira `unsupported`. */
  extensions: ["pdf", "docx", "txt"],
} as const;

export function aiTranscriptionModelInfo(modelId: string): AiTranscriptionModelInfo | null {
  return AI_TRANSCRIPTION_MODELS.find((model) => model.id === modelId) ?? null;
}

/** Custo estimado da transcrição. Nulo quando falta preço OU duração. */
export function estimateTranscriptionCostMicros(modelId: string, seconds: number | null): number | null {
  const info = aiTranscriptionModelInfo(modelId);
  if (!info || info.perMinute == null) return null;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.round((seconds / 60) * info.perMinute * AI_USD_MICROS);
}

// ---------------------------------------------------------------------------
// Estados
// ---------------------------------------------------------------------------

export const AI_AGENT_STATUSES = ["draft", "active", "inactive"] as const;
export type AiAgentStatus = (typeof AI_AGENT_STATUSES)[number];

export const AI_AGENT_STATUS_LABELS: Record<AiAgentStatus, string> = {
  draft: "Rascunho",
  active: "Ativo",
  inactive: "Inativo",
};

export const AI_AGENT_STATUS_COLORS: Record<AiAgentStatus, string> = {
  draft: "#64748b",
  active: "#16a34a",
  inactive: "#b45309",
};

/**
 * Estados de uma SESSÃO de atendimento por IA (um atendimento, numa
 * conversa, por um agente). `active` é o único em que a IA responde.
 */
export const AI_SESSION_STATUSES = [
  "active",
  "resolved",
  "transferred",
  "stopped",
  "limit_reached",
  "error",
  "expired",
] as const;
export type AiSessionStatus = (typeof AI_SESSION_STATUSES)[number];

export const AI_SESSION_STATUS_LABELS: Record<AiSessionStatus, string> = {
  active: "Em atendimento",
  resolved: "Resolvido pela IA",
  transferred: "Transferido para humano",
  stopped: "Interrompido pela equipe",
  limit_reached: "Limite atingido",
  error: "Encerrado por erro",
  expired: "Tempo máximo atingido",
};

export const AI_SESSION_STATUS_COLORS: Record<AiSessionStatus, string> = {
  active: "#4f46e5",
  resolved: "#16a34a",
  transferred: "#0284c7",
  stopped: "#64748b",
  limit_reached: "#b45309",
  error: "#dc2626",
  expired: "#b45309",
};

/** Motivos de encerramento, gravados na sessão e no histórico da conversa. */
export const AI_SESSION_END_REASONS = [
  "resolved_by_ai",
  "customer_requested_human",
  "ai_transfer",
  "human_takeover",
  "stopped_by_user",
  "message_limit",
  "attempt_limit",
  "duration_limit",
  "provider_error",
  "budget_exceeded",
  "agent_disabled",
  // Desligar a AUTOMAÇÃO também alcança a sessão que ela abriu. Motivo
  // separado de `agent_disabled` de propósito: o agente continua no ar
  // atendendo pelas outras portas, e quem lê o histórico precisa saber qual
  // das duas chaves parou este atendimento.
  "automation_disabled",
  // A TERCEIRA porta: a sessão que um bloco "Atendimento por IA" abriu
  // dentro de um FLUXO. Desligar ou excluir o fluxo para a IA dele junto, e
  // o motivo é separado dos outros dois pelo mesmo raciocínio — quem lê o
  // histórico precisa saber qual das três chaves parou este atendimento.
  "flow_disabled",
  // O agente passou a não atender este TIPO de conversa (ex.: "não responde
  // grupo") com o atendimento já em andamento. Motivo próprio porque o agente
  // continua no ar, e quem lê o histórico precisa saber que foi a regra de
  // tipo, e não um interruptor, que tirou a IA desta conversa.
  "conversation_type_excluded",
  // O agente deixou de atender o DEPARTAMENTO da conversa (desmarcado no
  // cadastro dele, ou a conversa mudou para um setor que ele não atende).
  // Separado do tipo pelo mesmo motivo: o histórico diz qual regra parou.
  "department_excluded",
  // O agente está restrito às conversas escolhidas (o piloto) e esta conversa
  // saiu da lista, ou a restrição acabou de ser ligada sem ela. Separado do
  // departamento porque a conversa pode continuar num setor que o agente
  // atende: o que a tirou foi a lista.
  "conversation_not_selected",
  "conversation_archived",
] as const;
export type AiSessionEndReason = (typeof AI_SESSION_END_REASONS)[number];

export const AI_SESSION_END_REASON_LABELS: Record<AiSessionEndReason, string> = {
  resolved_by_ai: "A IA concluiu o atendimento",
  customer_requested_human: "O cliente pediu um atendente",
  ai_transfer: "A IA transferiu conforme as regras",
  human_takeover: "Um atendente assumiu a conversa",
  stopped_by_user: "Encerrado manualmente pela equipe",
  message_limit: "Limite de mensagens da IA atingido",
  attempt_limit: "Limite de tentativas sem resolver",
  duration_limit: "Tempo máximo sob atendimento da IA",
  provider_error: "Falha do provedor de IA",
  budget_exceeded: "Orçamento mensal de IA atingido",
  agent_disabled: "O agente foi desativado",
  automation_disabled: "A automação que iniciou o atendimento foi desligada",
  flow_disabled: "O fluxo que iniciou o atendimento foi desligado",
  conversation_type_excluded: "O agente deixou de atender este tipo de conversa",
  department_excluded: "O agente não atende o departamento desta conversa",
  conversation_not_selected: "A conversa saiu da lista de conversas do agente",
  conversation_archived: "A conversa foi arquivada",
};

// ---------------------------------------------------------------------------
// Configuração do agente — CAMPOS ESTRUTURADOS, não um prompt só
// ---------------------------------------------------------------------------

export const AI_TONES = ["professional", "friendly", "formal", "consultive", "custom"] as const;
export type AiTone = (typeof AI_TONES)[number];
export const AI_TONE_LABELS: Record<AiTone, string> = {
  professional: "Profissional",
  friendly: "Amigável",
  formal: "Formal",
  consultive: "Consultivo",
  custom: "Personalizado",
};

export const AI_RESPONSE_LENGTHS = ["very_short", "short", "medium", "detailed"] as const;
export type AiResponseLength = (typeof AI_RESPONSE_LENGTHS)[number];
export const AI_RESPONSE_LENGTH_LABELS: Record<AiResponseLength, string> = {
  very_short: "Muito curto",
  short: "Curto",
  medium: "Médio",
  detailed: "Detalhado",
};

export const AI_EMOJI_USAGES = ["no", "moderate", "yes"] as const;
export type AiEmojiUsage = (typeof AI_EMOJI_USAGES)[number];
export const AI_EMOJI_USAGE_LABELS: Record<AiEmojiUsage, string> = {
  no: "Não",
  moderate: "Moderadamente",
  yes: "Sim",
};

export const AI_COLLECTION_ORDERS = ["free", "defined"] as const;
export type AiCollectionOrder = (typeof AI_COLLECTION_ORDERS)[number];
export const AI_COLLECTION_ORDER_LABELS: Record<AiCollectionOrder, string> = {
  free: "Livre / inteligente (a IA decide a ordem natural)",
  defined: "Ordem definida (na sequência da lista)",
};

/**
 * Nomes técnicos das FERRAMENTAS que a IA pode pedir. Cada uma é executada
 * pelo BACKEND (`services/ai/actions.ts`), que confere a permissão
 * estruturada do agente ANTES de fazer qualquer coisa — nunca o prompt.
 */
export const AI_TOOL_NAMES = [
  "save_collected_data",
  "update_contact_name",
  "add_tag",
  "remove_tag",
  "add_internal_note",
  "set_conversation_status",
  "schedule_followup",
  "search_knowledge_base",
  "lookup_company",
  "transfer_to_human",
  "forward_request",
  "finish_conversation",
  "react_to_message",
  "search_company_drive",
  "read_company_drive_file",
  "send_company_drive_file",
] as const;
export type AiToolName = (typeof AI_TOOL_NAMES)[number];

/**
 * Os emojis com que a IA pode reagir a uma mensagem do cliente. Lista
 * fechada de propósito: reação é o fecho de uma conversa (o cliente
 * agradeceu), e um emoji fora do tom da casa no grupo do cliente seria pior
 * do que nenhum.
 */
export const AI_REACTION_EMOJIS = ["👍", "✅"] as const;
export type AiReactionEmoji = (typeof AI_REACTION_EMOJIS)[number];

export const AI_TOOL_LABELS: Record<AiToolName, string> = {
  save_collected_data: "Registrar dado coletado",
  update_contact_name: "Atualizar nome do contato",
  add_tag: "Adicionar etiqueta",
  remove_tag: "Remover etiqueta",
  add_internal_note: "Registrar nota interna",
  set_conversation_status: "Alterar status do atendimento",
  schedule_followup: "Iniciar follow-up automático",
  search_knowledge_base: "Consultar base de conhecimento",
  lookup_company: "Consultar empresa (Azevedo-OS)",
  transfer_to_human: "Transferir para humano",
  forward_request: "Passar solicitação à supervisão",
  finish_conversation: "Finalizar atendimento",
  react_to_message: "Reagir à mensagem do cliente",
  search_company_drive: "Procurar na pasta do Drive da empresa",
  read_company_drive_file: "Ler arquivo do Drive da empresa",
  send_company_drive_file: "Enviar PDF do Drive da empresa",
};

/**
 * O que a IA PODE FAZER — as permissões estruturadas. Cada capacidade
 * libera ZERO ou UMA ferramenta: desligada, a ferramenta nem é oferecida ao
 * modelo, e se ele a pedir mesmo assim o backend recusa e registra.
 *
 * `answer_questions` e `ask_questions` não têm ferramenta: são instruções
 * de conduta (entram no prompt), e existem como caixa para o administrador
 * desenhar o agente que só coleta, ou o que só responde.
 */
export interface AiCapabilityDefinition {
  key: AiCapabilityKey;
  label: string;
  description: string;
  tool: AiToolName | null;
  default: boolean;
}

export const AI_CAPABILITY_KEYS = [
  "answer_questions",
  "ask_questions",
  "listen_audio",
  "read_images",
  "read_documents",
  "collect_data",
  "update_contact_name",
  "add_tags",
  "remove_tags",
  "add_internal_note",
  "set_status",
  "schedule_followup",
  "search_knowledge",
  "lookup_company",
  "transfer",
  "forward_requests",
  "finish",
  "react",
  "search_drive",
  "read_drive",
  "send_drive_pdf",
  "send_links",
] as const;
export type AiCapabilityKey = (typeof AI_CAPABILITY_KEYS)[number];

export const AI_CAPABILITIES: readonly AiCapabilityDefinition[] = [
  {
    key: "answer_questions",
    label: "Responder perguntas",
    description: "Explica serviços, tira dúvidas e responde ao que o cliente pergunta.",
    tool: null,
    default: true,
  },
  {
    key: "ask_questions",
    label: "Fazer perguntas",
    description: "Pergunta ao cliente o que precisa para entender a necessidade.",
    tool: null,
    default: true,
  },
  {
    key: "listen_audio",
    label: "Ouvir áudios do cliente",
    description:
      "O áudio que o cliente manda é transcrito e entra no atendimento como texto. Desligada, a IA sabe que não ouviu e pede para o cliente escrever.",
    tool: null,
    default: true,
  },
  {
    key: "read_images",
    label: "Ver imagens do cliente",
    description:
      "A foto que o cliente manda é descrita (inclusive o texto visível nela) e entra no atendimento. Desligada, a IA sabe que não viu e pede para o cliente escrever.",
    tool: null,
    default: true,
  },
  {
    key: "read_documents",
    label: "Ler documentos do cliente",
    description:
      "PDF, DOCX e TXT recebidos têm o texto extraído e entram no atendimento. A leitura é feita aqui, sem custo de provedor.",
    tool: null,
    default: true,
  },
  {
    key: "collect_data",
    label: "Coletar dados",
    description: "Registra os dados da seção \"Dados a coletar\" conforme o cliente informa.",
    tool: "save_collected_data",
    default: true,
  },
  {
    key: "update_contact_name",
    label: "Atualizar o nome do contato",
    description:
      "Quando a conversa ainda aparece pelo telefone, grava o nome que o cliente informou como nome da conversa.",
    tool: "update_contact_name",
    default: true,
  },
  {
    key: "add_tags",
    label: "Adicionar etiquetas",
    description: "Aplica etiquetas já cadastradas à conversa (ex.: \"Lead\", \"Abertura de empresa\").",
    tool: "add_tag",
    default: true,
  },
  {
    key: "remove_tags",
    label: "Remover etiquetas",
    description: "Tira etiquetas da conversa.",
    tool: "remove_tag",
    default: false,
  },
  {
    key: "add_internal_note",
    label: "Registrar nota interna",
    description:
      "Escreve nota interna na conversa (o cliente nunca vê). É o registro de oportunidade/atividade da casa.",
    tool: "add_internal_note",
    default: true,
  },
  {
    key: "set_status",
    label: "Alterar o status do atendimento",
    description: "Muda entre Aberto, Aguardando cliente e Aguardando interno.",
    tool: "set_conversation_status",
    default: true,
  },
  {
    key: "schedule_followup",
    label: "Iniciar follow-up automático",
    description:
      "Quando o cliente diz que vai retornar, põe a conversa em Aguardando cliente e inicia a regra de Follow-up Automático que valer para ela. A IA não cria regra: usa a que a equipe cadastrou.",
    tool: "schedule_followup",
    default: false,
  },
  {
    key: "search_knowledge",
    label: "Consultar base de conhecimento",
    description: "Busca nas fontes autorizadas deste agente antes de responder.",
    tool: "search_knowledge_base",
    default: true,
  },
  {
    key: "lookup_company",
    label: "Consultar a empresa vinculada (Azevedo-OS)",
    description:
      "Lê o cadastro da empresa vinculada à conversa (nome, CNPJ, regime, status). Nunca dados financeiros.",
    tool: "lookup_company",
    default: false,
  },
  {
    key: "transfer",
    label: "Transferir atendimento",
    description: "Passa a conversa para um atendente humano, com resumo.",
    tool: "transfer_to_human",
    default: true,
  },
  // Pedido do Lincoln (22/12/2026): "quando o cliente fizer uma solicitação e
  // a gente tem que cumprir alguma tarefa interna aqui [...] ele deveria fazer
  // um resumo e passar para o superior o que aquele cliente de fato está
  // buscando ou quer". Diferente de transferir: o grupo do cliente é fixo, e a
  // IA segue respondendo as outras dúvidas depois de passar o pedido.
  {
    key: "forward_requests",
    label: "Passar solicitações à supervisão",
    description:
      "Quando o cliente pede algo que depende de tarefa da equipe, a IA resume o pedido, manda o resumo no grupo da supervisão e segue atendendo. Precisa do grupo escolhido em Transferência.",
    tool: "forward_request",
    default: false,
  },
  {
    key: "finish",
    label: "Finalizar atendimento",
    description: "Marca a conversa como concluída quando o cliente foi atendido por completo.",
    tool: "finish_conversation",
    default: true,
  },
  {
    key: "react",
    label: "Reagir à mensagem do cliente",
    description:
      "Quando o cliente só agradece ou se despede, a IA reage à mensagem dele com 👍 (ou ✅, se o cliente for bem amigável) em vez de mandar mais um texto.",
    tool: "react_to_message",
    default: false,
  },
  // As três do Drive (pedido do Lincoln, 20/12/2026: "lê e responde e também
  // pode enviar arquivo no grupo se tiver em PDF, como contrato social,
  // alterações, alvará"). Separadas de propósito: ler é uma coisa, MANDAR um
  // arquivo do cliente no grupo é outra, e o escritório pode querer só a
  // primeira. A pasta é sempre a da empresa vinculada à conversa, nunca uma
  // que o modelo escolha, e a do Financeiro e a do certificado ficam de fora
  // (quem garante é o Portal, ver a seção 15 do CLAUDE.md).
  {
    key: "search_drive",
    label: "Procurar documentos na pasta do Drive da empresa",
    description:
      "Procura arquivos pelo nome na pasta do Drive da empresa vinculada à conversa. Nunca a pasta do Financeiro nem a do certificado digital.",
    tool: "search_company_drive",
    default: false,
  },
  {
    key: "read_drive",
    label: "Ler documentos do Drive da empresa",
    description: "Lê o texto de um PDF, Word ou documento do Google da pasta da empresa para responder ao cliente.",
    tool: "read_company_drive_file",
    default: false,
  },
  {
    key: "send_drive_pdf",
    label: "Enviar PDF do Drive da empresa no grupo",
    description:
      "Manda no grupo um PDF da pasta da empresa (contrato social, alterações, alvará) quando o cliente pede o documento.",
    tool: "send_company_drive_file",
    default: false,
  },
  {
    key: "send_links",
    label: "Enviar links autorizados",
    description: "Só os links da lista abaixo podem ser enviados ao cliente.",
    tool: null,
    default: false,
  },
];

export const AI_CAPABILITY_BY_KEY: ReadonlyMap<AiCapabilityKey, AiCapabilityDefinition> = new Map(
  AI_CAPABILITIES.map((capability) => [capability.key, capability]),
);

/** Capacidade que libera esta ferramenta (ferramenta sem capacidade não existe). */
export function capabilityForTool(tool: AiToolName): AiCapabilityDefinition | null {
  return AI_CAPABILITIES.find((capability) => capability.tool === tool) ?? null;
}

/**
 * Quando TRANSFERIR PARA HUMANO. Cada gatilho é uma instrução ao modelo e,
 * para os de limite, também uma regra que o backend aplica sozinho — o
 * modelo não é a única defesa.
 */
export const AI_HANDOFF_TRIGGER_KEYS = [
  "customer_requests_human",
  "cannot_answer",
  "insufficient_info",
  "attempt_limit",
  "message_limit",
  "dissatisfaction",
  "complaint",
  "cancellation_request",
  "discount_request",
  "specific_department",
] as const;
export type AiHandoffTriggerKey = (typeof AI_HANDOFF_TRIGGER_KEYS)[number];

export const AI_HANDOFF_TRIGGER_LABELS: Record<AiHandoffTriggerKey, string> = {
  customer_requests_human: "Cliente solicitar atendente humano",
  cannot_answer: "IA não souber responder",
  insufficient_info: "IA não tiver informação suficiente",
  attempt_limit: "Limite de tentativas atingido",
  message_limit: "Limite de interações atingido",
  dissatisfaction: "Cliente demonstrar insatisfação",
  complaint: "Cliente fizer reclamação",
  cancellation_request: "Cliente pedir cancelamento",
  discount_request: "Cliente pedir desconto",
  specific_department: "Assunto exigir departamento específico",
};

export const AI_BEHAVIOR_KEYS = [
  "no_repeat_questions",
  "no_fabrication",
  "admit_unknown",
  "consult_knowledge_first",
  "transfer_out_of_scope",
  "use_collected_data",
  "consider_history",
  "avoid_long_answers",
] as const;
export type AiBehaviorKey = (typeof AI_BEHAVIOR_KEYS)[number];

export const AI_BEHAVIOR_LABELS: Record<AiBehaviorKey, string> = {
  no_repeat_questions: "Não repetir pergunta já respondida",
  no_fabrication: "Não inventar informações",
  admit_unknown: "Admitir quando não souber",
  consult_knowledge_first: "Consultar a base antes de responder quando necessário",
  transfer_out_of_scope: "Transferir quando estiver fora da competência",
  use_collected_data: "Utilizar dados já coletados",
  consider_history: "Considerar o histórico da conversa",
  avoid_long_answers: "Evitar respostas excessivamente longas",
};

export const AI_ASSIGNEE_MODES = ["rules", "unassigned", "specific"] as const;
export type AiAssigneeMode = (typeof AI_ASSIGNEE_MODES)[number];
export const AI_ASSIGNEE_MODE_LABELS: Record<AiAssigneeMode, string> = {
  rules: "Automático (responsável padrão do departamento/número)",
  unassigned: "Sem responsável (fica na fila)",
  specific: "Pessoa específica",
};

/** Um dado que a IA deve coletar. `key` é o nome técnico que o modelo usa. */
export interface AiCollectField {
  key: string;
  label: string;
  required: boolean;
  /** Dica de formato para o modelo, ex.: "CNPJ com 14 dígitos". */
  hint: string;
}

/** Campos sugeridos na tela — a lista final é livre. */
export const AI_SUGGESTED_COLLECT_FIELDS: readonly AiCollectField[] = [
  { key: "nome", label: "Nome", required: true, hint: "Como o cliente quer ser chamado" },
  { key: "cpf_cnpj", label: "CPF/CNPJ", required: false, hint: "Só dígitos, 11 ou 14" },
  { key: "empresa", label: "Empresa", required: false, hint: "Razão social ou nome fantasia" },
  { key: "servico_interesse", label: "Serviço de interesse", required: true, hint: "" },
  { key: "cidade", label: "Cidade", required: false, hint: "" },
  { key: "faturamento", label: "Faturamento", required: false, hint: "Faixa aproximada mensal" },
  { key: "email", label: "E-mail", required: false, hint: "" },
];

export interface AiAgentConfig {
  identity: {
    /** Apresentação enviada ao cliente ao iniciar, quando `sendGreeting`. */
    greeting: string;
    sendGreeting: boolean;
  };
  objective: string;
  canDo: {
    instructions: string;
    capabilities: Record<AiCapabilityKey, boolean>;
    /** Links que a IA pode enviar (vale só com `send_links` ligado). */
    allowedLinks: string[];
  };
  cannotDo: string;
  limits: {
    maxAiMessages: number;
    maxFailedAttempts: number;
    /** Nulo = sem limite de tempo. */
    maxDurationMinutes: number | null;
  };
  handoff: {
    triggers: Record<AiHandoffTriggerKey, boolean>;
    customTriggers: string;
    departmentId: string | null;
    assigneeMode: AiAssigneeMode;
    assigneeUserId: string | null;
    /**
     * Conversa de GRUPO da equipe que recebe, pelo WhatsApp, o resumo de cada
     * solicitação passada e de cada transferência (pode ser de outro número).
     * Nulo = ninguém é avisado fora da nota interna.
     */
    notifyConversationId: string | null;
    /** Mensagem ao cliente quando a IA transfere por decisão própria. */
    transferMessage: string;
    /** Mensagem ao cliente quando a IA para por erro, limite ou orçamento. */
    fallbackMessage: string;
    /**
     * RETORNO NO MESMO DIA (pedido do Lincoln, 28/12/2026): o assunto que a IA
     * passou à equipe (passar só o assunto, ou passar a solicitação) e que
     * ninguém da equipe respondeu até `sameDayReturnMinutesBeforeClose`
     * minutos antes do fim do expediente faz a IA voltar ao cliente com
     * `sameDayReturnMessage` e avisar o grupo da supervisão. Uma vez por
     * assunto. A equipe entrando na conversa encerra a IA e leva junto os
     * retornos pendentes: aí quem responde é ela.
     */
    sameDayReturn: boolean;
    sameDayReturnMinutesBeforeClose: number;
    sameDayReturnMessage: string;
  };
  communication: {
    tone: AiTone;
    customTone: string;
    responseLength: AiResponseLength;
    emojis: AiEmojiUsage;
    useFirstName: boolean;
    oneQuestionAtATime: boolean;
    avoidJargon: boolean;
    customInstructions: string;
  };
  behaviors: Record<AiBehaviorKey, boolean>;
  dataCollection: {
    order: AiCollectionOrder;
    fields: AiCollectField[];
  };
  knowledge: {
    /** Respostas rápidas que valem para a conversa entram como conhecimento. */
    includeQuickReplies: boolean;
    /** Deixa o modelo usar conhecimento geral quando a base não cobre. */
    allowGeneralKnowledge: boolean;
  };
  advanced: {
    additionalInstructions: string;
    /** Nulo = modelo padrão do sistema. */
    model: string | null;
    temperature: number | null;
    /** Quantas mensagens recentes da conversa vão a cada chamada. */
    contextMessageLimit: number;
    /**
     * Tempo de resposta, em segundos, para simular uma pessoa digitando, para
     * o atendimento não parecer instantâneo/robótico. Na resposta a uma
     * mensagem do cliente ele é contado a partir da CHEGADA da mensagem (o
     * debounce e o tempo do modelo já estão dentro dele): 10 é "a resposta
     * sai uns 10 s depois que o cliente escreveu", e não 10 s a mais por cima
     * do que o modelo demorou. Sem mensagem do cliente para medir (aviso de
     * encerramento pela varredura, por exemplo), vale como espera antes de
     * enviar. 0 (padrão) é imediato, o comportamento de sempre.
     */
    responseDelaySeconds: number;
    /**
     * O mesmo tempo, só para a PRIMEIRA mensagem da IA no atendimento.
     * Nulo (padrão) usa `responseDelaySeconds`. Existe porque quem chega
     * escrevendo estranha a resposta imediata, e quem já está conversando
     * estranha a demora: o caso de origem é 15 s na primeira e 10 s depois.
     */
    firstResponseDelaySeconds: number | null;
    /**
     * Mostrar "digitando..." no WhatsApp enquanto a resposta não sai, a
     * partir de `typingAfterSeconds` depois da mensagem do cliente. Desligado
     * por padrão: liga junto com um tempo de resposta, senão a resposta sai
     * antes de o aviso aparecer.
     */
    typingIndicator: boolean;
    typingAfterSeconds: number;
    /**
     * Quando este agente pode iniciar atendimento, em relação ao expediente
     * de `AttendanceSettings` — "a qualquer hora" (padrão, o comportamento
     * de sempre), "só dentro" ou "só fora" do horário cadastrado. Vale para
     * as duas portas de entrada (automação de IA e bloco de fluxo): quem
     * decide é o AGENTE, não quem o chamou. Fora da janela permitida, a IA
     * simplesmente não começa — a mensagem cai no aviso automático de "fora
     * do expediente" (zero configuração) se nenhum fluxo a capturar antes.
     */
    scheduleMode: ScheduleMode;
    /**
     * Em que TIPO de conversa este agente pode iniciar atendimento:
     * qualquer uma (padrão), só individual ou só grupo. Morava na automação
     * de IA e veio para o agente porque é uma característica DELE — o caso
     * de origem é "a IA não responde grupo", e com o campo na automação o
     * bloco "Atendimento por IA" do construtor de fluxos não o enxergava,
     * então um fluxo ainda punha a IA dentro do grupo. Aqui vale para as
     * duas portas de entrada, como o `scheduleMode` logo acima.
     */
    conversationType: AiAgentConversationType;
  };
}

// ---------------------------------------------------------------------------
// Tipo de conversa que o agente atende
// ---------------------------------------------------------------------------

export const AI_AGENT_CONVERSATION_TYPES = ["any", "individual", "group"] as const;
export type AiAgentConversationType = (typeof AI_AGENT_CONVERSATION_TYPES)[number];
export const AI_AGENT_CONVERSATION_TYPE_LABELS: Record<AiAgentConversationType, string> = {
  any: "Qualquer conversa",
  individual: "Só conversa individual (não responde grupo)",
  group: "Só grupo",
};
export const AI_AGENT_CONVERSATION_TYPE_HINTS: Record<AiAgentConversationType, string> = {
  any: "O agente pode começar atendimento em conversa individual e em grupo.",
  individual:
    "O agente nunca começa atendimento em grupo, venha ele de uma automação de IA ou de um bloco de fluxo. Pelo fluxo, o grupo segue pela saída \"Transferido / encerrado\".",
  group: "O agente só começa atendimento em grupo; conversa individual não entra nele.",
};

export const AI_CONFIG_LIMITS = {
  maxAiMessages: { min: 1, max: 200, default: 20 },
  maxFailedAttempts: { min: 1, max: 20, default: 3 },
  maxDurationMinutes: { min: 5, max: 7 * 24 * 60 },
  contextMessageLimit: { min: 4, max: 60, default: 20 },
  temperature: { min: 0, max: 2 },
  allowedLinks: { max: 30 },
  collectFields: { max: 20 },
  // Teto de 60s: mais que isso é o cliente achando que a IA travou, não que
  // está digitando — e o debounce de entrada (2,5s) já é uma espera à parte.
  responseDelaySeconds: { min: 0, max: 60, default: 0 },
  typingAfterSeconds: { min: 0, max: 30, default: 5 },
  // Até 4 horas antes do fim do expediente; 0 é "no fechamento", que costuma
  // ser tarde demais para o cliente ler antes de ir embora.
  sameDayReturnMinutesBeforeClose: { min: 0, max: 240, default: 30 },
} as const;

export const AI_DEFAULT_TRANSFER_MESSAGE =
  "Vou encaminhar você para um de nossos atendentes, que continua daqui. Só um instante.";
export const AI_DEFAULT_FALLBACK_MESSAGE =
  "Neste momento vou encaminhar você para um de nossos atendentes. Em breve alguém continua o atendimento.";
/**
 * O retorno do mesmo dia: em primeira pessoa, sem falar da equipe como
 * terceiros e sem prometer prazo (regras do Lincoln de 21/12/2026).
 */
export const AI_DEFAULT_SAME_DAY_RETURN_MESSAGE =
  "Ainda estou verificando o que você me pediu e trago o retorno por aqui assim que tiver.";

function recordOf<K extends string>(keys: readonly K[], value: (key: K) => boolean): Record<K, boolean> {
  return Object.fromEntries(keys.map((key) => [key, value(key)])) as Record<K, boolean>;
}

/** Configuração de fábrica de um agente novo — tudo ligado no que é seguro. */
export function defaultAiAgentConfig(): AiAgentConfig {
  return {
    identity: { greeting: "Olá! Sou a assistente virtual do escritório.", sendGreeting: true },
    objective: "",
    canDo: {
      instructions: "",
      capabilities: recordOf(AI_CAPABILITY_KEYS, (key) => AI_CAPABILITY_BY_KEY.get(key)?.default ?? false),
      allowedLinks: [],
    },
    cannotDo:
      "- não conceder descontos nem negociar valores;\n- não prometer prazos;\n- não dar parecer jurídico ou contábil conclusivo;\n- não cancelar contratos nem alterar cobranças;\n- não fornecer informações internas;\n- não inventar informações nem afirmar algo sem dados suficientes.",
    limits: {
      maxAiMessages: AI_CONFIG_LIMITS.maxAiMessages.default,
      maxFailedAttempts: AI_CONFIG_LIMITS.maxFailedAttempts.default,
      maxDurationMinutes: null,
    },
    handoff: {
      triggers: recordOf(AI_HANDOFF_TRIGGER_KEYS, () => true),
      customTriggers: "",
      departmentId: null,
      assigneeMode: "rules",
      assigneeUserId: null,
      notifyConversationId: null,
      transferMessage: AI_DEFAULT_TRANSFER_MESSAGE,
      fallbackMessage: AI_DEFAULT_FALLBACK_MESSAGE,
      // Desligado de fábrica: um agente que já existe não passa a mandar
      // mensagem nova ao cliente só porque o sistema foi atualizado.
      sameDayReturn: false,
      sameDayReturnMinutesBeforeClose: AI_CONFIG_LIMITS.sameDayReturnMinutesBeforeClose.default,
      sameDayReturnMessage: AI_DEFAULT_SAME_DAY_RETURN_MESSAGE,
    },
    communication: {
      tone: "professional",
      customTone: "",
      responseLength: "short",
      emojis: "no",
      useFirstName: true,
      oneQuestionAtATime: true,
      avoidJargon: true,
      customInstructions: "",
    },
    behaviors: recordOf(AI_BEHAVIOR_KEYS, () => true),
    dataCollection: { order: "free", fields: [] },
    knowledge: { includeQuickReplies: false, allowGeneralKnowledge: false },
    advanced: {
      additionalInstructions: "",
      model: null,
      temperature: null,
      contextMessageLimit: AI_CONFIG_LIMITS.contextMessageLimit.default,
      responseDelaySeconds: AI_CONFIG_LIMITS.responseDelaySeconds.default,
      firstResponseDelaySeconds: null,
      typingIndicator: false,
      typingAfterSeconds: AI_CONFIG_LIMITS.typingAfterSeconds.default,
      scheduleMode: DEFAULT_SCHEDULE_MODE,
      conversationType: "any",
    },
  };
}

/** A ferramenta está liberada nesta configuração? Fonte única para API e tela. */
export function agentAllowsTool(config: AiAgentConfig, tool: AiToolName): boolean {
  const capability = capabilityForTool(tool);
  if (!capability) return false;
  return config.canDo.capabilities[capability.key] === true;
}

// ---------------------------------------------------------------------------
// Base de conhecimento
// ---------------------------------------------------------------------------

export const AI_KNOWLEDGE_KINDS = ["text", "faq", "url", "document"] as const;
export type AiKnowledgeKind = (typeof AI_KNOWLEDGE_KINDS)[number];
export const AI_KNOWLEDGE_KIND_LABELS: Record<AiKnowledgeKind, string> = {
  text: "Texto livre",
  faq: "Perguntas e respostas",
  url: "Link (URL)",
  document: "Documento (PDF, DOCX, TXT)",
};

/**
 * `url` e `document` só mudam COMO o texto chegou até o campo `content` —
 * a tela extrai e a equipe revisa/edita antes de salvar. Depois de salvo,
 * a fonte se comporta EXATAMENTE como `text` (mesmo `chunkSource`, mesma
 * busca lexical): não existe reextração automática nem arquivo guardado.
 */
export const AI_KNOWLEDGE_EXTRACTED_KINDS: readonly AiKnowledgeKind[] = ["url", "document"];

/** Teto do conteúdo de uma fonte — é texto, não anexo. */
export const AI_KNOWLEDGE_MAX_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Orçamento
// ---------------------------------------------------------------------------

export const AI_BUDGET_POLICIES = ["alert_only", "block_new", "transfer_human"] as const;
export type AiBudgetPolicy = (typeof AI_BUDGET_POLICIES)[number];
export const AI_BUDGET_POLICY_LABELS: Record<AiBudgetPolicy, string> = {
  alert_only: "Apenas alertar",
  block_new: "Bloquear novas conversas por IA",
  transfer_human: "Encaminhar novos atendimentos direto para humano",
};
export const AI_BUDGET_POLICY_DESCRIPTIONS: Record<AiBudgetPolicy, string> = {
  alert_only: "A IA continua atendendo; os administradores recebem o aviso.",
  block_new:
    "Conversa nova não entra na IA e fica exatamente como chegou. Atendimento em andamento é encerrado com a mensagem de fallback.",
  transfer_human:
    "Conversa nova vai para o departamento/responsável de transferência do agente, como se a IA tivesse transferido. Atendimento em andamento é encerrado com a mensagem de fallback.",
};

export const AI_BUDGET_ALERT_THRESHOLDS = [50, 80, 90, 100] as const;

// ---------------------------------------------------------------------------
// Automação (o "bloco de IA")
// ---------------------------------------------------------------------------

/** Valor do seletor de departamento da tela para "só conversa sem departamento". */
export const AI_AUTOMATION_NO_DEPARTMENT = "none";

// ---------------------------------------------------------------------------
// Origem da mensagem
// ---------------------------------------------------------------------------

/** `Message.metadata.origem` de tudo o que a IA envia. */
export const AI_MESSAGE_ORIGIN = "ai";

export interface AiMessageOriginMetadata {
  origem: typeof AI_MESSAGE_ORIGIN;
  aiAgentId: string;
  aiAgentName: string;
  aiSessionId: string;
  aiProvider: AiProviderKind;
  aiModel: string;
}

export function isAiMessage(metadata: unknown): metadata is AiMessageOriginMetadata {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as { origem?: unknown }).origem === AI_MESSAGE_ORIGIN
  );
}

/**
 * `Message.metadata.teamMember` da mensagem RECEBIDA que veio do celular de
 * alguém da equipe (o WhatsApp pessoal cadastrado no usuário). No WhatsApp ela
 * chega igual à do cliente; a marca é o que faz a IA lê-la como fala de um
 * atendente, e não do cliente, no histórico dos turnos seguintes.
 */
export const TEAM_MEMBER_METADATA_KEY = "teamMember";

export interface TeamMemberMessageMark {
  userId: string;
  name: string;
}

export function readTeamMemberMark(metadata: unknown): TeamMemberMessageMark | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const mark = (metadata as Record<string, unknown>)[TEAM_MEMBER_METADATA_KEY];
  if (typeof mark !== "object" || mark === null) return null;
  const { userId, name } = mark as { userId?: unknown; name?: unknown };
  if (typeof userId !== "string" || typeof name !== "string") return null;
  return { userId, name };
}

/** Grava a marca preservando o resto do objeto (menções, transcrição...). */
export function withTeamMemberMark(metadata: unknown, mark: TeamMemberMessageMark): Record<string, unknown> {
  const base = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  return { ...base, [TEAM_MEMBER_METADATA_KEY]: mark };
}

// ---------------------------------------------------------------------------
// Correção de resposta da IA (treino pela conversa)
// ---------------------------------------------------------------------------

/**
 * A equipe corrige uma resposta que a IA mandou, e a correção vira uma
 * pergunta e resposta na base do agente que respondeu. A fonte de verdade é
 * a fonte de conhecimento (`AiKnowledgeSource.correctedMessageId`); a marca
 * no `metadata` da mensagem é só o RECIBO que a bolha desenha ("corrigida por
 * Fulano em 22/12"), e viaja pelo `message:updated` de sempre, sem evento
 * novo. A correção NUNCA muda o que o cliente recebeu: a mensagem enviada
 * continua igual, e o que muda é o que a IA responde da próxima vez.
 */
export const AI_CORRECTION_METADATA_KEY = "aiCorrection";

export interface AiCorrectionMarker {
  sourceId: string;
  byUserId: string | null;
  byName: string;
  /** ISO da última gravação da correção. */
  at: string;
}

export function readAiCorrection(metadata: unknown): AiCorrectionMarker | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[AI_CORRECTION_METADATA_KEY];
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.sourceId !== "string" || typeof value.byName !== "string" || typeof value.at !== "string") return null;
  return {
    sourceId: value.sourceId,
    byUserId: typeof value.byUserId === "string" ? value.byUserId : null,
    byName: value.byName,
    at: value.at,
  };
}

/** Grava (ou tira, com `null`) a marca, PRESERVANDO o resto do metadata. */
export function withAiCorrection(metadata: unknown, marker: AiCorrectionMarker | null): Record<string, unknown> {
  const base = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...(metadata as Record<string, unknown>) } : {};
  if (marker) base[AI_CORRECTION_METADATA_KEY] = marker;
  else delete base[AI_CORRECTION_METADATA_KEY];
  return base;
}

export const AI_CORRECTION_QUESTION_MAX_CHARS = 2000;
export const AI_CORRECTION_ANSWER_MAX_CHARS = 4000;
const AI_CORRECTION_TITLE_PREFIX = "Correção: ";

/** Título da fonte: o começo da pergunta, para a lista da base se ler sozinha. */
export function aiCorrectionTitle(question: string): string {
  const flat = question.replace(/\s+/g, " ").trim();
  const room = 120 - AI_CORRECTION_TITLE_PREFIX.length;
  const cut = flat.length > room ? `${flat.slice(0, room - 1).trimEnd()}…` : flat;
  return `${AI_CORRECTION_TITLE_PREFIX}${cut || "resposta da IA"}`;
}

/**
 * O conteúdo no formato P:/R: que a base já entende (`chunkSource` corta FAQ
 * por bloco separado por linha em branco). A pergunta vira UMA linha e a
 * resposta perde as linhas em branco de dentro: uma linha vazia no meio
 * partiria o par em dois trechos, e a resposta seria achada sem a pergunta.
 */
export function aiCorrectionContent(question: string, answer: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  const a = answer
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .trim();
  return `P: ${q}\nR: ${a}`;
}

/** Desfaz `aiCorrectionContent`, para a tela abrir a correção para editar. */
export function parseAiCorrectionContent(content: string): { question: string; answer: string } {
  const match = /^P:\s*([^\n]*)\nR:\s*([\s\S]*)$/.exec(content.trim());
  if (!match) return { question: "", answer: content.trim() };
  return { question: (match[1] ?? "").trim(), answer: (match[2] ?? "").trim() };
}

export interface AiCorrectionDto {
  sourceId: string;
  question: string;
  answer: string;
  active: boolean;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

/** O que a tela precisa para abrir o formulário de correção. */
export interface AiCorrectionContextDto {
  messageId: string;
  agent: { id: string; name: string } | null;
  /** O que a IA respondeu — o texto que o cliente recebeu. */
  aiAnswer: string;
  /** As mensagens do cliente logo antes da resposta, já em texto. */
  suggestedQuestion: string;
  correction: AiCorrectionDto | null;
}

// ---------------------------------------------------------------------------
// Consumo
// ---------------------------------------------------------------------------

export const AI_USAGE_KINDS = ["chat", "transcription", "vision", "test", "connection_test", "models", "quality", "call_summary", "complaints"] as const;
export type AiUsageKind = (typeof AI_USAGE_KINDS)[number];
export const AI_USAGE_KIND_LABELS: Record<AiUsageKind, string> = {
  chat: "Atendimento",
  transcription: "Transcrição de áudio",
  vision: "Leitura de imagem",
  test: "Testador",
  connection_test: "Teste de conexão",
  models: "Lista de modelos",
  quality: "Avaliação de qualidade",
  call_summary: "Resumo de ligação",
  complaints: "Leitura de reclamações",
};

// ---------------------------------------------------------------------------
// Saldo estimado do crédito
// ---------------------------------------------------------------------------

/**
 * A OpenAI não expõe saldo pré-pago pela API, então o saldo da tela é uma
 * CONTA feita aqui: o último saldo informado por quem administra, mais as
 * recargas lançadas depois dele, menos o consumo que o AZVCHAT registra por
 * chamada. Só vale porque a chave é usada apenas pelo AZVCHAT — outro sistema
 * na mesma conta gastaria sem aparecer aqui.
 */
export const AI_CREDIT_ENTRY_KINDS = ["balance", "top_up"] as const;
export type AiCreditEntryKind = (typeof AI_CREDIT_ENTRY_KINDS)[number];
export const AI_CREDIT_ENTRY_KIND_LABELS: Record<AiCreditEntryKind, string> = {
  balance: "Saldo informado",
  top_up: "Recarga",
};
export const AI_CREDIT_ENTRY_KIND_HINTS: Record<AiCreditEntryKind, string> = {
  balance: "O valor que a OpenAI mostra agora. Recomeça a conta a partir daqui, e é assim que a estimativa volta a bater com o real.",
  top_up: "Crédito comprado na OpenAI. Soma ao saldo.",
};

/**
 * Para ONDE foi o crédito. Não é o `AiUsageKind` cru: o atendimento pelo
 * gatilho de automação e o do bloco de fluxo são o mesmo `chat`, e o
 * escritório pergunta por eles separados ("quanto as automações gastam?").
 */
export const AI_SPEND_USES = ["attendance", "flows", "quality", "complaints", "calls", "transcription", "vision", "test", "other"] as const;
export type AiSpendUse = (typeof AI_SPEND_USES)[number];
export const AI_SPEND_USE_LABELS: Record<AiSpendUse, string> = {
  attendance: "Atendimento por IA",
  flows: "Automações (fluxos)",
  quality: "Quality",
  complaints: "Reclamações",
  calls: "Resumo de ligações",
  transcription: "Transcrição de áudio",
  vision: "Leitura de imagem",
  test: "Testador de agente",
  other: "Outros",
};
export const AI_SPEND_USE_HINTS: Record<AiSpendUse, string> = {
  attendance: "Agentes acionados pelas automações de IA",
  flows: 'Agentes acionados pelo bloco "Atendimento por IA" dos fluxos',
  quality: "Avaliações do atendimento",
  complaints: "Leitura das conversas pelo agente revisor",
  calls: "Gravações de ligação resumidas pelo botão da tela de Ligações",
  transcription: "Áudios do cliente e gravações de ligação transcritos pela IA",
  vision: "Fotos e comprovantes lidos pela IA",
  test: "Conversas de teste na tela do agente",
  other: "Teste de conexão e lista de modelos",
};

/** O tipo de chamada que vira cada uso, fora o `chat` (que depende da origem). */
export function aiSpendUseOf(kind: AiUsageKind, fromFlow: boolean): AiSpendUse {
  switch (kind) {
    case "chat":
      return fromFlow ? "flows" : "attendance";
    case "call_summary":
      return "calls";
    case "quality":
    case "complaints":
    case "transcription":
    case "vision":
    case "test":
      return kind;
    default:
      return "other";
  }
}

export interface AiCreditEntryDto {
  id: string;
  kind: AiCreditEntryKind;
  amountCents: number;
  effectiveAt: string;
  note: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface AiSpendUseDto {
  use: AiSpendUse;
  label: string;
  requests: number;
  costMicros: number;
}

export interface AiBalanceDto {
  /** Sem nenhum lançamento, não há saldo a estimar: a tela pede o primeiro. */
  configured: boolean;
  /** De quando a conta parte: o último saldo informado ou a primeira recarga. */
  since: string | null;
  /** Saldo de partida + recargas depois dele, em micro-dólares. */
  creditedMicros: number;
  /** Consumo registrado desde `since`. */
  spentMicros: number;
  /** Pode ficar negativo: é estimativa, e o sinal diz que passou da conta. */
  balanceMicros: number | null;
  /** Chamadas sem preço conhecido desde `since`: o gasto real é maior. */
  unpricedRequests: number;
  byUse: AiSpendUseDto[];
  /** Média diária dos últimos 30 dias (ou desde `since`, se for mais curto). */
  dailyAverageMicros: number | null;
  /** Dias até zerar no ritmo da média; nulo sem consumo ou sem saldo. */
  estimatedDaysLeft: number | null;
  lowBalanceAlertCents: number | null;
  low: boolean;
  /** Última vez que a OpenAI recusou por falta de crédito — o sinal REAL. */
  lastQuotaErrorAt: string | null;
  entries: AiCreditEntryDto[];
}

/** A conta do saldo, pura: a rota junta os números e esta função decide. */
export function computeAiBalance(
  entries: Array<{ kind: AiCreditEntryKind; amountCents: number; effectiveAt: Date; createdAt: Date }>,
): { since: Date | null; creditedMicros: number } {
  // Mesmo instante: vale a ordem em que foram lançados.
  const sorted = [...entries].sort(
    (a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime(),
  );
  const first = sorted[0];
  if (!first) return { since: null, creditedMicros: 0 };
  let anchorIndex = -1;
  sorted.forEach((entry, index) => {
    if (entry.kind === "balance") anchorIndex = index;
  });
  // Sem saldo informado, a conta parte da primeira recarga, com zero; com
  // ele, tudo o que veio ANTES já está dentro do valor lido na OpenAI.
  const start = anchorIndex >= 0 ? anchorIndex : 0;
  const since = (sorted[start] ?? first).effectiveAt;
  const cents = sorted.slice(start).reduce((total, entry) => total + entry.amountCents, 0);
  return { since, creditedMicros: cents * (AI_USD_MICROS / 100) };
}

export const AI_USAGE_OUTCOMES = ["ok", "error", "timeout", "blocked"] as const;
export type AiUsageOutcome = (typeof AI_USAGE_OUTCOMES)[number];
export const AI_USAGE_OUTCOME_LABELS: Record<AiUsageOutcome, string> = {
  ok: "OK",
  error: "Erro",
  timeout: "Timeout",
  blocked: "Bloqueado",
};

export const AI_USAGE_PERIODS = ["today", "7d", "30d", "month"] as const;
export type AiUsagePeriod = (typeof AI_USAGE_PERIODS)[number];
export const AI_USAGE_PERIOD_LABELS: Record<AiUsagePeriod, string> = {
  today: "Hoje",
  "7d": "7 dias",
  "30d": "30 dias",
  month: "Este mês",
};

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface AiProviderDto {
  provider: AiProviderKind;
  status: AiProviderStatus;
  /** Ex.: "sk-••••••••8F2A". A chave completa NUNCA sai da API. */
  apiKeyHint: string | null;
  defaultModel: string | null;
  lastTestedAt: string | null;
  lastTestError: string | null;
  modelsFetchedAt: string | null;
  updatedAt: string | null;
}

export interface AiModelDto extends AiModelInfo {
  /** Veio do provedor (true) ou só do catálogo local (false). */
  fromProvider: boolean;
}

export interface AiProviderBillingDto {
  available: boolean;
  /** Por que não está disponível, em português. */
  reason: string | null;
  /** Custo do mês corrente informado pelo provedor, em micro-dólares. */
  monthCostMicros: number | null;
  checkedAt: string;
}

export interface AiSettingsDto {
  monthlyBudgetCents: number | null;
  alertThresholds: number[];
  budgetPolicy: AiBudgetPolicy;
  timeoutMs: number;
  contextMessageLimit: number;
  pricingOverrides: AiPricingOverrides;
  /** Interruptor do escritório para a transcrição de áudio (custa por minuto). */
  transcribeAudio: boolean;
  /** Modelo que transcreve; nulo na tela significa o padrão do sistema. */
  transcriptionModel: string;
  /** Interruptor do escritório para a leitura de imagem (custa token de visão). */
  describeImages: boolean;
  /** Quem transcreve o áudio: a OpenAI ou o Whisper do próprio servidor. */
  transcriptionEngine: AiTranscriptionEngine;
  /** Só leitura: se o Whisper do servidor está declarado e respondendo. */
  localTranscription: AiLocalTranscriptionStatusDto;
  updatedAt: string | null;
}

/** Estado do Whisper do servidor, para a tela dizer se dá para escolhê-lo. */
export interface AiLocalTranscriptionStatusDto {
  /** A VPS tem o serviço declarado (`LOCAL_TRANSCRIPTION_URL`). */
  configured: boolean;
  /** Respondeu agora há pouco; nulo quando nem está configurado. */
  reachable: boolean | null;
  /** O modelo já está na memória (ele sai sozinho depois de um tempo parado). */
  loaded: boolean | null;
  model: string | null;
}

export interface AiAgentSummaryDto {
  id: string;
  name: string;
  description: string;
  status: AiAgentStatus;
  isGeneral: boolean;
  departments: Array<{ id: string; name: string; color: string | null }>;
  provider: AiProviderKind;
  /** Modelo efetivo (o do agente ou o padrão do sistema). */
  model: string;
  version: number;
  sessionsCount: number;
  costMicros: number;
  knowledgeSourceIds: string[];
  /** Ligado, só atende as conversas escolhidas (o piloto). */
  onlySelectedConversations: boolean;
  /** Quantas conversas estão na lista do agente. */
  selectedConversationsCount: number;
  updatedAt: string;
  createdAt: string;
}

/**
 * Uma conversa da lista do agente. Quem administra vê só as que enxerga
 * (`conversationScope`); as outras entram em `hiddenCount`, e gravar a lista
 * nunca mexe nelas.
 */
export interface AiAgentConversationDto {
  conversationId: string;
  title: string;
  type: ConversationType;
  instanceName: string | null;
  departmentName: string | null;
  addedAt: string;
  addedBy: { id: string; name: string } | null;
  /**
   * O agente atende esta conversa A QUALQUER HORA, mesmo com o horário dele
   * limitado ao expediente (o grupo de teste do Lincoln, 28/12/2026). Vale
   * com a restrição do piloto ligada ou não.
   */
  anyHour: boolean;
}

export interface AiAgentConversationsDto {
  onlySelectedConversations: boolean;
  conversations: AiAgentConversationDto[];
  /** Conversas da lista que esta pessoa não enxerga. */
  hiddenCount: number;
}

/** Candidata a entrar na lista (busca por nome, dentro do alcance de quem busca). */
export interface AiAgentConversationCandidateDto {
  conversationId: string;
  title: string;
  type: ConversationType;
  instanceName: string | null;
  departmentName: string | null;
  lastMessageAt: string | null;
}

/** Teto da lista: piloto é poucos grupos, e a tela carrega tudo de uma vez. */
export const AI_AGENT_MAX_SELECTED_CONVERSATIONS = 500;

export interface AiAgentDto extends AiAgentSummaryDto {
  config: AiAgentConfig;
}

/**
 * Recorte mínimo para QUEM REFERENCIA um agente sem gerenciar IA — hoje, o
 * bloco "Atendimento por IA" do construtor de fluxos. Mesmo padrão de
 * `serializeUserDirectory`: a tela de origem (`ai.agent.manage`/
 * `ai.view_usage`) continua sendo a única a ver custo, sessões e config;
 * quem só tem `automation.manage` recebe apenas o suficiente para escolher
 * um agente numa lista.
 */
export interface AiAgentDirectoryDto {
  id: string;
  name: string;
  status: AiAgentStatus;
}

export interface AiAgentVersionDto {
  id: string;
  version: number;
  model: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
}

export interface AiKnowledgeSourceDto {
  id: string;
  title: string;
  kind: AiKnowledgeKind;
  content: string;
  /** Link ou nome do arquivo de origem — só exibição; nulo em text/faq. */
  sourceRef: string | null;
  active: boolean;
  /** Quantos agentes usam esta fonte. */
  agentsCount: number;
  /** Quais agentes usam (os ids). */
  agentIds: string[];
  /** Nasceu de uma correção feita na conversa: a mensagem corrigida. */
  correctedMessageId: string | null;
  /** Conversa da mensagem corrigida, para a tela levar até ela. */
  correctedConversationId: string | null;
  createdBy: { id: string; name: string } | null;
  updatedAt: string;
}

/** Resultado de uma extração (link ou documento) — nada é gravado ainda. */
export interface AiKnowledgeExtractionResult {
  title: string;
  content: string;
  /** O texto extraído passou do teto e foi cortado. */
  truncated: boolean;
}

export interface AiAutomationDto {
  id: string;
  name: string;
  active: boolean;
  agentId: string;
  agentName: string;
  agentStatus: AiAgentStatus;
  whatsappInstanceId: string | null;
  /** Nulo = qualquer departamento (salvo `onlyWithoutDepartment`). */
  departmentId: string | null;
  /** Só conversa que o número não classificou (departamento nulo). */
  onlyWithoutDepartment: boolean;
  onlyUnassigned: boolean;
  onlyNewConversations: boolean;
  resolvedTagId: string | null;
  priority: number;
  sessionsCount: number;
  /**
   * Quem pede pode gravar nela? Decidido no servidor pela régua da
   * configuração de automação (`canWriteAutomationConfig`): a tela esconde o
   * botão pelo mesmo critério que a API recusa.
   */
  canEdit: boolean;
  createdAt: string;
}

/** Estado vivo de um atendimento por IA — o que a Inbox mostra. */
export interface AiSessionDto {
  id: string;
  conversationId: string;
  agentId: string;
  agentName: string;
  agentVersion: number;
  status: AiSessionStatus;
  aiMessageCount: number;
  customerMessageCount: number;
  startedAt: string;
  lastActivityAt: string;
  endedAt: string | null;
  endReason: AiSessionEndReason | null;
  endedBy: { id: string; name: string } | null;
  collectedData: Record<string, string>;
  summary: string | null;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface AiUsageTotalsDto {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number;
  /** Chamadas cujo modelo não tem preço: o custo delas não está no total. */
  unpricedRequests: number;
}

export interface AiUsageBucketDto extends AiUsageTotalsDto {
  key: string;
  label: string;
}

export interface AiUsageDto {
  period: AiUsagePeriod;
  today: AiUsageTotalsDto;
  month: AiUsageTotalsDto;
  period_totals: AiUsageTotalsDto;
  byAgent: AiUsageBucketDto[];
  byDepartment: AiUsageBucketDto[];
  byModel: AiUsageBucketDto[];
  budget: {
    monthlyBudgetCents: number | null;
    spentMicros: number;
    percent: number | null;
    policy: AiBudgetPolicy;
    blocked: boolean;
  };
}

export interface AiStatsAgentRowDto {
  agentId: string;
  agentName: string;
  sessions: number;
  resolved: number;
  transferred: number;
  resolutionRate: number | null;
  avgMessages: number | null;
  costMicros: number;
  avgCostMicros: number | null;
}

export interface AiStatsDto {
  period: AiUsagePeriod;
  sessions: number;
  active: number;
  resolved: number;
  transferred: number;
  other: number;
  resolutionRate: number | null;
  avgMessages: number | null;
  monthCostMicros: number;
  costMicros: number;
  avgCostMicros: number | null;
  byAgent: AiStatsAgentRowDto[];
}

export interface AiUsageLogDto {
  id: string;
  createdAt: string;
  kind: AiUsageKind;
  outcome: AiUsageOutcome;
  agentId: string | null;
  agentName: string | null;
  conversationId: string | null;
  conversationTitle: string | null;
  sessionId: string | null;
  provider: AiProviderKind;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number | null;
  durationMs: number;
  toolsRequested: string[];
  toolsExecuted: string[];
  toolsBlocked: string[];
  handoffReason: string | null;
  errorCode: string | null;
}

/** Uma mensagem do testador (ou do contexto enviado ao modelo). */
export interface AiChatTurn {
  role: "customer" | "assistant";
  content: string;
}

export interface AiTestDebugDto {
  agentId: string;
  agentVersion: number;
  model: string;
  knowledgeUsed: Array<{ sourceTitle: string; excerpt: string }>;
  toolsRequested: Array<{ name: string; arguments: Record<string, unknown> }>;
  toolsBlocked: Array<{ name: string; reason: string }>;
  toolsExecuted: Array<{ name: string; result: string }>;
  inputTokens: number;
  outputTokens: number;
  costMicros: number | null;
  handoff: { reason: string; summary: string } | null;
  finished: boolean;
}

export interface AiTestResultDto {
  reply: string | null;
  state: Record<string, unknown>;
  ended: "transferred" | "resolved" | null;
  debug: AiTestDebugDto | null;
}

export interface AiTestRequestDto {
  transcript: AiChatTurn[];
  state: Record<string, unknown> | null;
  debug: boolean;
}

/** Status que a IA pode gravar pela ferramenta (concluir é outra ferramenta). */
export const AI_SETTABLE_STATUSES: readonly ConversationStatus[] = [
  "open",
  "waiting_client",
  "waiting_internal",
];

/**
 * O agente atende conversa deste departamento? Os departamentos marcados no
 * agente decidem ONDE ele atende, além de quem o enxerga na tela: geral
 * atende todos; restrito, só os marcados. Conversa SEM departamento passa
 * sempre — é a mesma régua de etiqueta e resposta rápida ("sem departamento
 * aceita qualquer item"), e é como a conversa nasce quando o número não tem
 * departamento padrão: barrá-la deixaria sem IA justamente a triagem.
 */
export function agentServesDepartment(
  agent: { isGeneral: boolean; departmentIds: readonly string[] },
  conversationDepartmentId: string | null,
): boolean {
  if (agent.isGeneral || conversationDepartmentId === null) return true;
  return agent.departmentIds.includes(conversationDepartmentId);
}

/**
 * O agente atende ESTA conversa pela lista do piloto? Restrição desligada
 * (o padrão), passa sempre; ligada, só as conversas da lista. Lista vazia com
 * a restrição ligada não atende ninguém, e está certo: ligar a restrição é
 * dizer "só estas", e nenhuma escolhida é nenhuma.
 */
export function agentServesSelectedConversation(
  agent: { onlySelectedConversations: boolean; conversationIds: readonly string[] },
  conversationId: string,
): boolean {
  if (!agent.onlySelectedConversations) return true;
  return agent.conversationIds.includes(conversationId);
}

/** O agente aceita começar atendimento neste tipo de conversa? */
export function agentAcceptsConversationType(
  agentType: AiAgentConversationType,
  conversationType: ConversationType,
): boolean {
  return agentType === "any" || agentType === conversationType;
}
