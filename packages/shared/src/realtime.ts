import type { CallEndReason } from "./call-progress.js";
import type { AiBudgetPolicy, AiSessionDto } from "./ai.js";
import type { ConversationAutomationDto } from "./conversation-automation.js";
import type { ConnectionStatus, MessageStatus } from "./enums.js";

/**
 * Nomes e payloads dos eventos Socket.IO trocados entre API e frontend.
 * Payloads carregam DTOs serializados (datas como string ISO).
 */
export const RealtimeEvents = {
  MessageNew: "message:new",
  MessageStatus: "message:status",
  MessageReaction: "message:reaction",
  MessageUpdated: "message:updated",
  /** Chamada tocando agora — aviso na tela do atendente responsável. */
  CallIncoming: "call:incoming",
  /**
   * Mudança de estado de UMA chamada (tocando → atendida → encerrada). O painel
   * do discador acompanha por aqui: numa chamada de SAÍDA a tela dispara, mas
   * quem avisa que o outro lado atendeu ou desligou é este evento. Vai para a
   * audiência da conversa, como os demais eventos de chamada.
   */
  CallStatus: "call:status",
  ConversationUpdated: "conversation:updated",
  /**
   * Leitura de uma conversa mudou — e é a única coisa do sistema que vai
   * para UMA PESSOA, e não para a audiência da conversa: leitura é estado
   * pessoal. Mandá-lo para a sala da conversa zeraria o aviso de quem não
   * leu, que é exatamente o defeito que a leitura por usuário conserta.
   */
  ConversationRead: "conversation:read",
  /**
   * As conversas FIXADAS no topo da lista de UMA pessoa mudaram. Vai para a
   * sala pessoal (`user:<id>`), como `conversation:read`, porque fixar é
   * preferência de quem fixou: mandá-lo à audiência da conversa reordenaria
   * a lista de todo mundo. Carrega o mapa inteiro (no máximo 3), nunca um
   * patch. Não confundir com `conversation:pinned-items`, que é a fixação de
   * MENSAGEM dentro da conversa, essa sim da equipe.
   */
  ConversationPins: "conversation:pins",
  GroupParticipants: "group:participants",
  InternalNote: "note:new",
  /**
   * Fixações (pin) da conversa mudaram — fixar, desafixar ou substituir a
   * mais antiga. Carrega a LISTA INTEIRA (no máximo 3, ver `MAX_PINNED_ITEMS`
   * em `lib/pinned-items.ts` na API), porque reenviar tudo é mais simples do
   * que sincronizar patches e o tamanho já é pequeno por construção. Evento
   * próprio, e não `conversation:updated`: aquele DTO é o da LISTA da Inbox,
   * publicado a cada card, e carregar fixações nele pagaria a consulta em
   * toda linha — o mesmo motivo pelo qual `scheduledPendingCount` fica de
   * fora dele. Também não é `message:updated`: fixação pode ser de uma NOTA
   * interna, que não é `Message`.
   */
  PinnedItems: "conversation:pinned-items",
  /**
   * Oportunidade do CRM criada, movida, editada, ganha, perdida ou reaberta —
   * um evento só, carregando o DTO INTEIRO do card.
   *
   * Um evento em vez de seis porque o Kanban precisa da mesma coisa em todos
   * os casos: a versão atual do card, para trocá-lo de coluna ou tirá-lo do
   * quadro quando ele deixa de casar com o filtro. Patches por tipo de
   * mudança obrigariam a tela a reconstruir o card a partir de fragmentos, e
   * um fragmento perdido deixaria dois usuários com quadros diferentes.
   *
   * A audiência é a MESMA do atendimento (`conversationAudience`), calculada
   * pela conversa vinculada; oportunidade sem conversa usa a chave de número
   * `"none"`. Ver `lib/crm-events.ts` na API.
   */
  CrmOpportunity: "crm:opportunity",
  InstanceStatus: "instance:status",
  InstanceQr: "instance:qr",
  /** Quantos agendamentos pendentes a conversa tem agora. */
  ScheduledPending: "scheduled:pending",
  /**
   * Follow-up automático da conversa mudou (iniciou, avançou de etapa,
   * foi cancelado, pausado, retomado, adiado ou concluído). Carrega o
   * estado inteiro da execução ativa (ou `null`, quando não há mais
   * nenhuma) — mesma ideia do `PinnedItems`: reenviar tudo é mais simples
   * do que sincronizar patch, e o payload é pequeno por construção.
   */
  FollowUpUpdated: "followup:updated",
  /** Falta pouco para o horário de uso fechar — aviso na tela. */
  SessionClosing: "session:closing",
  /** O horário fechou: a sessão acabou de ser encerrada. */
  SessionClosed: "session:closed",
  /**
   * O atendimento por IA de uma conversa mudou: começou, respondeu (contador
   * de mensagens), transferiu, foi assumido ou encerrado. Carrega a sessão
   * inteira (ou `null` quando nunca houve) — é a faixa "Atendimento por IA"
   * da Inbox. Vai para a `conversationAudience()` da conversa, como todo
   * evento de conversa. Evento próprio, e não `conversation:updated`, pelo
   * mesmo motivo das fixações: aquele DTO é o da lista, e carregar a sessão
   * de IA nele pagaria uma consulta por linha.
   */
  AiSession: "ai:session",
  /**
   * O ATENDIMENTO AUTOMÁTICO da conversa mudou: uma sessão de IA começou ou
   * terminou, ou um fluxo do construtor entrou, saiu ou foi assumido por um
   * atendente. Carrega o estado inteiro (IA e fluxo juntos), nunca um patch —
   * mesma ideia das fixações, e pelo mesmo motivo: reenviar duas linhas é
   * mais simples do que sincronizar duas fontes.
   *
   * Existe separado do `ai:session` porque o consumidor é outro: aquele
   * carrega a sessão inteira para a faixa do topo da conversa ABERTA, este é
   * o chip dos cards da LISTA, que precisa saber de todas as conversas
   * visíveis ao mesmo tempo — e que também acende para fluxo, que não tem
   * sessão de IA nenhuma. Vai para a `conversationAudience()` de sempre.
   */
  ConversationAutomation: "conversation:automation",
  /**
   * O consumo de IA cruzou um degrau do orçamento mensal (50/80/90/100%).
   * Vai para a sala da organização (só administradores a ouvem).
   */
  AiBudgetAlert: "ai:budget-alert",
  /**
   * Um disparo de análise do QUALITY mudou de estado (na fila → transcrevendo →
   * analisando → concluída/falhou). Vai SÓ para a sala da organização, que é a
   * sala de administrador — nenhum atendente pode saber que a avaliação existe.
   * Carrega o disparo inteiro, nunca um patch: a tela troca a linha da lista.
   */
  QualityRun: "quality:run",
  /**
   * O disco do servidor passou de `DISK_ALERT_PERCENT` — ou voltou para baixo
   * dele, e aí o evento vem com `alert: false` para a faixa SUMIR sem reload.
   * Vai para a sala da organização (só administradores a ouvem). Carrega a
   * leitura inteira (`DiskStatusDto`), nunca um patch.
   */
  SystemDisk: "system:disk",
} as const;

/** Estado de um disparo de análise do Quality. Só administradores ouvem. */
export type { QualityRunPayload } from "./quality.js";

/** Sessão de IA de uma conversa mudou. `session` nulo = nenhuma sessão. */
export interface AiSessionPayload {
  conversationId: string;
  session: AiSessionDto | null;
}

/**
 * Estado do atendimento automático de uma conversa, para o card da lista.
 * As duas pontas podem vir nulas ao mesmo tempo (nada automático rodando) —
 * é assim que o chip SOME da tela sem reload.
 */
export interface ConversationAutomationPayload {
  conversationId: string;
  automation: ConversationAutomationDto;
}

export interface AiBudgetAlertPayload {
  threshold: number;
  percent: number;
  spentMicros: number;
  monthlyBudgetCents: number;
  /** Política aplicada ao cruzar 100%. */
  policy: AiBudgetPolicy;
}

/**
 * Aviso de que o horário de uso do sistema está para fechar.
 *
 * Vai só para quem a restrição alcança (quem não é supervisor, com a
 * restrição ligada), e é reenviado a cada minuto enquanto durar a contagem
 * — assim o aviso na tela conta para trás sozinho, sem o frontend precisar
 * manter um relógio próprio que erraria se a aba dormisse.
 */
export interface SessionClosingPayload {
  minutesLeft: number;
  /** "HH:MM" do fechamento, no fuso do escritório. */
  closesAt: string;
}

/**
 * A sessão foi encerrada pelo fim do horário. O servidor já recusa qualquer
 * requisição desta pessoa; o evento existe para a aba parada saber disso na
 * hora, em vez de mostrar uma Inbox congelada até alguém clicar em algo.
 */
export interface SessionClosedPayload {
  reason: "login_schedule";
  message: string;
}

/**
 * Contador de mensagens agendadas ainda por sair de uma conversa.
 *
 * `pending` é o único status que entra: `sent`, `failed` e `canceled` já
 * saíram da fila. Tentativa que falhou e será repetida continua `pending`
 * (só sobe `attempts`), então o número não muda por causa de retentativa.
 */
export interface ScheduledPendingPayload {
  conversationId: string;
  pending: number;
}

/**
 * Quantas mensagens recebidas ESTA PESSOA ainda não leu na conversa.
 *
 * Vai só para as abas de quem leu (sala `user:<userId>`), para a segunda aba
 * da mesma pessoa acompanhar sem recarregar. O contador nunca viaja no DTO da
 * conversa: aquele payload é de audiência, e um número pessoal ali vazaria
 * para todo mundo que enxerga a conversa.
 */
/**
 * As fixadas de UMA pessoa, inteiras — só para as abas dela. Ver
 * `ConversationPinMap` em `conversation-pins.ts`.
 */
export interface ConversationPinsPayload {
  pinned: Record<string, string>;
}

export interface ConversationReadPayload {
  conversationId: string;
  unreadCount: number;
}

/**
 * Estado do follow-up automático ATIVO de uma conversa, para a faixa
 * discreta no topo do chat (seção 26 do pedido). `null` quando não há
 * execução ativa nem pausada — a faixa some da tela.
 */
export interface FollowUpUpdatedPayload {
  conversationId: string;
  execution: {
    id: string;
    ruleId: string;
    ruleName: string;
    status: "active" | "paused";
    /** Etapa que vai rodar (1-based) e total de etapas da regra. */
    currentStepOrder: number;
    totalSteps: number;
    /** ISO da próxima ação; `null` = pausado sem prazo. */
    nextRunAt: string | null;
    departmentId: string | null;
    departmentName: string | null;
  } | null;
}

export interface InstanceStatusPayload {
  instanceId: string;
  status: ConnectionStatus;
  phoneNumber?: string | null;
  reason?: string;
}

export interface InstanceQrPayload {
  instanceId: string;
  qrDataUrl: string;
}

export interface MessageStatusPayload {
  conversationId: string;
  messageId: string;
  status: MessageStatus;
}

/** Estado ao vivo de uma chamada, para o painel do discador. */
export type CallLiveStatus = "ringing" | "accepted" | "ended" | "rejected" | "missed";

export interface CallStatusPayload {
  callId: string;
  conversationId: string;
  status: CallLiveStatus;
  /** Motivo do fim, nos estados terminais (`ended`/`rejected`/`missed`). */
  endReason?: CallEndReason | null;
  /** Chamada de saída: o aparelho do cliente confirmou que está tocando. */
  remoteRinging?: boolean;
}

/** Grupo conhecido de que quem liga participa — diz "de qual cliente" é a pessoa. */
export interface CallerGroupRef {
  /** Conversa do grupo na Inbox; null quando o grupo ainda não virou conversa. */
  conversationId: string | null;
  name: string;
}

/**
 * De onde vem a foto de quem liga. A chave do arquivo nunca viaja — o
 * frontend busca pelo endpoint autenticado correspondente à fonte.
 */
export interface CallerAvatarRef {
  source: "conversation" | "participant";
  id: string;
}

/**
 * Chamada tocando agora. O sistema não atende nem rejeita — este aviso
 * existe para o atendente saber na hora e poder retornar.
 *
 * A identidade de quem liga chega RESOLVIDA pela API (nome, telefone real,
 * grupos, foto): a tela não consulta nada, só desenha. Mesma audiência de
 * sempre — quem não enxerga o número nunca recebe este evento.
 */
export interface CallIncomingPayload {
  conversationId: string;
  /** Id da chamada no provider — necessário para ATENDER/recusar pelo discador. */
  callId: string;
  conversationTitle: string;
  /** Nome resolvido pela API; null = contato não identificado. Nunca é um LID. */
  callerName: string | null;
  /**
   * Telefone REAL, quando alguma fonte o conhece. Chamada por "@lid" sem
   * telefone no cadastro chega com null — os dígitos do LID não são número
   * discável e não podem ser exibidos como se fossem.
   */
  callerPhone: string | null;
  /** Grupos do sistema de que a pessoa participa (vazio em chamada de grupo). */
  callerGroups: CallerGroupRef[];
  /** Foto de quem liga; null = sem foto conhecida (a tela mostra iniciais). */
  callerAvatar: CallerAvatarRef | null;
  isVideo: boolean;
  isGroup: boolean;
  /** Responsável pela conversa; null = ninguém assumiu ainda */
  assignedUserId: string | null;
  instanceId: string;
  /** Nome do número da casa por onde a chamada entrou — o "chip" exibido no aviso. */
  instanceName: string | null;
  at: string;
}
