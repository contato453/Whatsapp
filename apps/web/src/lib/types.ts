import type {
  AiAttachmentInsight,
  AiSessionDto,
  AutomationExecutionStatus,
  AutomationFlowStatus,
  CallEndReason,
  AutomationGraph,
  AutomationTriggerType,
  ConnectionStatus,
  CrmAssignmentMode,
  CrmActivityPriority,
  CrmActivityStatus,
  CrmActivityType,
  CrmEventType,
  CrmOpportunityStatus,
  CrmStageActionTrigger,
  CrmStageActionType,
  CrmStageType,
  ConversationStatus,
  ConversationType,
  DashboardPeriod,
  MessageDirection,
  MessageStatus,
  MessageType,
  NotificationSound,
  NotificationVolume,
  ConfigurableRole,
  ParticipantClientRole,
  PermissionAction,
  QuickReplyMediaType,
  ScheduleMode,
  UserRole,
} from "@azvchat/shared";

/** DTOs retornados pela API (datas como string ISO). */

/**
 * Usuário como ele aparece dentro do trabalho de outro: responsável pela
 * conversa, autor de nota, opção no seletor de atribuição. É tudo o que a
 * API devolve para quem não administra usuários.
 */
export interface UserDirectoryDto {
  id: string;
  name: string;
  role: UserRole;
  status: "active" | "inactive";
  /** Tem foto de perfil interna — a imagem vem por /users/:id/avatar */
  hasAvatar: boolean;
}

/** Cadastro completo: só chega para o próprio usuário (/auth/me) e para o administrador. */
/**
 * Os MÓDULOS ligados no escritório. Não é permissão: permissão diz o que cada
 * perfil pode fazer com um recurso que existe, isto diz se o recurso existe.
 */
export interface OrganizationFeaturesDto {
  /** CRM (Kanban) ligado — o interruptor de Configurações. */
  crm: boolean;
}

export interface UserDto extends UserDirectoryDto {
  /**
   * O que ESTA pessoa pode fazer agora, resolvido pela API a partir do
   * catálogo e da configuração da organização.
   *
   * A tela decide o que mostrar por esta lista, NUNCA deduzindo pelo papel:
   * deduzir faria a tela de Permissões virar mentira visual — botão
   * aparecendo para quem a API recusa, ou escondido para quem ela aceita.
   */
  permissions: PermissionAction[];
  /**
   * Viaja junto com a sessão pelo mesmo motivo das permissões: a tela precisa
   * das duas coisas no mesmo instante. Deduzir "o CRM existe" sem perguntar
   * faria o menu aparecer para um escritório que o desligou.
   */
  features: OrganizationFeaturesDto;
  email: string;
  /** Prefixa as mensagens enviadas com o nome do atendente */
  signMessages: boolean;
  /** WhatsApp pessoal ("55" + DDD + número): a IA reconhece a equipe que responde pelo celular */
  whatsappPhone: string | null;
  /** Som do aviso de mensagem recebida — "none" desliga */
  notificationSound: NotificationSound;
  /** Volume do aviso de mensagem recebida */
  notificationVolume: NotificationVolume;
  /** Último acesso ao sistema — null se nunca entrou */
  lastLoginAt: string | null;
  createdAt: string;
}

/**
 * Usuário na tela de usuários: inclui as conexões de WhatsApp e os
 * departamentos liberados, os dois já dentro da resposta de `GET /users`.
 * Lista vazia = não enxerga conversa alguma por ali — não existe "sem
 * marcação = vê tudo" (ver `lib/access.ts` na API).
 */
export interface RolePermissionOverrideDto {
  role: ConfigurableRole;
  action: PermissionAction;
  allowed: boolean;
  updatedAt: string;
  updatedBy: UserDirectoryDto | null;
}

// `features` e `permissions` ficam de fora: são da SESSÃO de quem está
// logado, e não do cadastro de terceiros que a tela de Usuários lista.
export interface UserWithAccessDto extends Omit<UserDto, "permissions" | "features"> {
  whatsappInstanceIds: string[];
  departmentIds: string[];
}

export interface InstanceDto {
  id: string;
  name: string;
  phoneNumber: string | null;
  departmentId: string | null;
  defaultAssigneeId: string | null;
  /** Número de backup: conversa nova nele já nasce arquivada. */
  isBackup: boolean;
  status: ConnectionStatus;
  provider: string;
  lastConnectionAt: string | null;
  lastDisconnectionAt: string | null;
  /** Última mensagem recebida do cliente neste número. Null = nenhuma. */
  lastInboundAt: string | null;
  /**
   * Saúde do recebimento (só AstraCalls). `recoveredLiveAt` preenchido = o
   * webhook falhou nos últimos 30 min e mensagens chegaram pela releitura.
   */
  inbound: {
    lastWebhookAt: string | null;
    recoveredLiveAt: string | null;
    recoveredLiveCount: number;
  } | null;
  createdAt: string;
}

/**
 * Token da API de integração (envio por sistema externo). O valor em claro
 * NUNCA vem aqui — só na resposta da criação, uma única vez. Esta é a linha da
 * lista de administração.
 */
export interface IntegrationTokenDto {
  id: string;
  name: string;
  tokenPrefix: string;
  whatsappInstanceId: string;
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

/** Grupo que pode receber PDF de um token. */
export interface IntegrationTokenGroupDto {
  id: string;
  title: string;
  whatsappInstanceId: string;
  instanceName: string;
}

export interface DepartmentDto {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  /** Responsável padrão: assume as conversas que entram sem ninguém */
  defaultAssigneeId: string | null;
  /**
   * Departamento interno: as conversas dele ficam fora dos NÚMEROS
   * (dashboard, atrasados agora, relatório por atendente). Não é
   * arquivamento — elas continuam na lista, contando não lidas e tocando o
   * som —, e não muda quem enxerga o quê.
   */
  isInternal: boolean;
  /**
   * Quem atua no departamento, supervisores primeiro. Só vem na listagem
   * completa (/departments); em /departments/mine fica ausente.
   */
  members?: Array<{ id: string; name: string; role: UserRole }>;
}

/** Departamento a que uma etiqueta ou resposta rápida está vinculada. */
export interface ResourceDepartmentDto {
  id: string;
  name: string;
  color: string | null;
}

export interface TagDto {
  id: string;
  name: string;
  color: string;
  /** Vale para todos os departamentos. Ligada, `departments` vem vazia. */
  isGeneral: boolean;
  /**
   * Todos os departamentos da etiqueta, inclusive os que o usuário não
   * acessa: nome de departamento não é dado sensível, e sem a lista completa
   * ele não entenderia por que a edição é recusada. Quem barra a gravação
   * parcial é a API.
   */
  departments: ResourceDepartmentDto[];
}

export interface ConversationDto {
  id: string;
  whatsappInstanceId: string;
  instanceName: string | null;
  instanceStatus: ConnectionStatus | null;
  externalChatId: string;
  type: ConversationType;
  /** Nome efetivo: o próprio, quando existe; senão o do WhatsApp. */
  title: string;
  /** Nome definido pela equipe (null = usando o do WhatsApp). */
  customTitle: string | null;
  /** Nome que veio do WhatsApp, exibido como referência. */
  whatsappTitle: string;
  hasAvatar: boolean;
  status: ConversationStatus;
  assignedUser: UserDirectoryDto | null;
  /**
   * Atendimento coletivo ("@todos"): a conversa é de todo o departamento.
   * Nunca vem junto de `assignedUser` — as duas coisas se excluem no banco.
   */
  assignedToAll: boolean;
  department: DepartmentDto | null;
  tags: TagDto[];
  /** Nulo = não arquivada. Arquivada não conta em número nenhum do sistema. */
  archivedAt: string | null;
  /** Quem arquivou; nulo no arquivamento automático do número de backup. */
  archivedBy: UserDirectoryDto | null;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  /**
   * Referência externa: ou o código do cadastro digitado no escritório
   * ("EMPRESA 001"), ou o identificador da empresa no Azevedo-OS — quem
   * diz qual é `externalSource`.
   */
  externalReference: string | null;
  /**
   * `manual` = código digitado; `azevedo-os` = empresa vinculada pela
   * integração (`AZEVEDO_OS_SOURCE`); nulo = sem referência. A tela precisa
   * saber: o identificador do Azevedo-OS é interno e não vira chip.
   */
  externalSource: string | null;
  createdAt: string;
}

export interface MessageReactionDto {
  emoji: string;
  senderName: string | null;
  fromMe: boolean;
}

export interface QuotedPreviewDto {
  id: string | null;
  senderName: string | null;
  content: string | null;
  type: string;
}

/** Uma linha do registro de Ligações. */
export interface CallLogDto {
  /** Id da mensagem de chamada (também usado para baixar a gravação). */
  id: string;
  conversationId: string;
  contactName: string | null;
  contactPhone: string | null;
  instanceName: string | null;
  instanceId: string | null;
  direction: "inbound" | "outbound";
  /** ringing | accepted | missed | rejected */
  status: string;
  /**
   * Motivo do fim (ocupado, não atendeu, número sem WhatsApp, cancelada por
   * nós...). Nulo nas ligações de antes deste registro: não se inventa motivo.
   */
  endReason: CallEndReason | null;
  isVideo: boolean;
  durationSeconds: number | null;
  hasRecording: boolean;
  /**
   * O sistema esperava uma gravação e o AstraCalls respondeu que ela não
   * existe (atendida fora do sistema, apagada lá). A linha diz isso em texto,
   * sem player, download nem IA.
   */
  recordingMissing: boolean;
  /**
   * Análise da gravação pela IA: `none` = nunca pedida; `transcribed` =
   * transcrita, sem resumo (gravação sem fala, ou o resumo falhou); `ready` =
   * transcrição e resumo prontos.
   */
  analysis: "none" | "transcribed" | "ready";
  timestamp: string;
}

export interface CallLogResponse {
  calls: CallLogDto[];
  total: number;
}

export interface MessageDto {
  id: string;
  conversationId: string;
  externalMessageId: string | null;
  reactions: MessageReactionDto[];
  quoted: QuotedPreviewDto | null;
  senderExternalId: string | null;
  senderName: string | null;
  senderPhone: string | null;
  direction: MessageDirection;
  type: MessageType;
  content: string | null;
  hasMedia: boolean;
  mimeType: string | null;
  filename: string | null;
  quotedMessageId: string | null;
  timestamp: string;
  status: MessageStatus;
  sentByUserId: string | null;
  deletedAt: string | null;
  editedAt: string | null;
  /** Dados extras por tipo — em enquetes traz { pollOptions } */
  metadata: {
    pollOptions?: string[];
    selectableCount?: number;
    /**
     * Votos da enquete, por votante (telefone/JID → seleção atual). O WhatsApp
     * manda a seleção completa a cada voto, então cada entrada é o voto ATUAL
     * daquela pessoa. Apure com `tallyPollVotes` de `@azvchat/shared`.
     */
    votes?: Record<string, { names: string[]; voterName: string | null; at: string }>;
    /**
     * Duração do áudio em segundos, quando conhecida. O player usa como total
     * porque o navegador não lê a duração de um OGG/Opus sem baixar tudo — sem
     * ela, a barra e o tempo da nota de voz recebida ficam zerados.
     */
    durationSeconds?: number;
    callStatus?: string;
    isVideo?: boolean;
    /**
     * JIDs marcados na mensagem ("@"). Vem do WhatsApp (recebidas) ou do
     * envio (enviadas) — nunca é deduzido do texto, porque o texto sozinho
     * não diz quem foi notificado.
     */
    mentions?: string[];
    /**
     * Histórico de edições: o que a mensagem dizia ANTES de cada correção,
     * do mais antigo para o mais recente. Chega pelo mesmo `metadata` que
     * já viajava no DTO, então o evento `message:updated` não mudou de
     * forma. Leia com `readMessageVersions` de `@azvchat/shared`.
     */
    versions?: Array<{ content: string | null; at: string }>;
    /**
     * O cliente editou e o WhatsApp não entregou o texto novo. A bolha
     * mostra o conteúdo anterior com aviso, em vez de fingir que está
     * atualizada.
     */
    editedContentUnavailable?: boolean;
    /**
     * O que a IA entendeu do ANEXO, quando o atendimento por IA o leu (ver
     * `services/ai/attachments.ts`): transcrição do áudio, descrição da imagem
     * ou texto do documento. A bolha mostra abaixo da mídia, para a equipe ver
     * o que a IA leu — sem isso, o resumo da transferência citaria conteúdo que
     * ninguém consegue conferir sem abrir o arquivo. Leia com
     * `readAiAttachmentInsight` de `@azvchat/shared`, que acha a chave certa
     * sozinha.
     */
    audioTranscript?: AiAttachmentInsight;
    imageDescription?: AiAttachmentInsight;
    documentText?: AiAttachmentInsight;
  } | null;
}

export interface GroupDetailDto {
  id: string;
  name: string;
  description: string | null;
  participantCount: number;
  participants: Array<{
    id: string;
    externalContactId: string;
    phoneNumber: string;
    /**
     * Nome já decidido pela API — nunca nulo. A cadeia (customName, agenda
     * do número, pushName, telefone, rótulo neutro) é resolvida no
     * serializer; a tela só exibe.
     */
    name: string;
    /** O nome exibido é o próprio telefone: não repetir na segunda linha. */
    nameIsPhone: boolean;
    /** Existe algum nome de verdade (não é telefone nem rótulo neutro). */
    hasKnownName: boolean;
    customName: string | null;
    whatsappName: string | null;
    /** Administrador do GRUPO no WhatsApp — vem do sync, ninguém edita. */
    isAdmin: boolean;
    /** Papel da pessoa dentro do cliente, marcado pela equipe. */
    clientRole: ParticipantClientRole | null;
    /**
     * Em quantos grupos da organização a pessoa está. A edição vale para
     * todos eles (é o aviso mostrado antes de salvar); 1 é o piso.
     */
    groupCount: number;
    hasAvatar: boolean;
  }>;
}

export interface ConversationFileDto {
  id: string;
  type: MessageType;
  filename: string | null;
  mimeType: string | null;
  direction: MessageDirection;
  senderName: string | null;
  timestamp: string;
}

export interface NoteDto {
  id: string;
  conversationId?: string;
  content: string;
  user: UserDirectoryDto | null;
  createdAt: string;
}

export interface AssignmentHistoryDto {
  id: string;
  action: string;
  performedBy: UserDirectoryDto | null;
  note: string | null;
  createdAt: string;
}

/**
 * Fixação (pin) de mensagem OU nota interna, nunca as duas — `kind` diz
 * qual dos dois vem preenchido. Fixação é INTERNA ao AZVCHAT: destaca algo
 * no topo da conversa só para a equipe, e nunca é enviada ao WhatsApp.
 */
export interface PinnedItemDto {
  id: string;
  kind: "message" | "note";
  pinnedAt: string;
  pinnedBy: UserDirectoryDto | null;
  message: MessageDto | null;
  note: NoteDto | null;
}

/**
 * Conversa aberta: o DTO da lista mais o que só o detalhe carrega.
 * `scheduledPendingCount` e `pinnedItems` não existem na lista de
 * propósito (um count/consulta a mais por linha sairia caro na tela mais
 * usada). Depois da carga inicial, `pinnedItems` é mantido em dia pelo
 * evento `conversation:pinned-items`.
 */
export interface ConversationDetailConversationDto extends ConversationDto {
  scheduledPendingCount: number;
  pinnedItems: PinnedItemDto[];
  /**
   * Telefone da conversa individual (só dígitos), resolvido na API — vem
   * também quando o endereço é "@lid", a partir do contato, do registro da
   * pessoa ou dos grupos. Null = nenhuma fonte conhece o número.
   */
  contactPhone: string | null;
}

export interface ConversationDetailDto {
  conversation: ConversationDetailConversationDto;
  group: GroupDetailDto | null;
  assignmentHistory: AssignmentHistoryDto[];
  notes: NoteDto[];
  /**
   * Atendimento por IA mais recente da conversa (ativo ou encerrado); nulo
   * quando nunca houve. Depois da carga, o evento `ai:session` mantém em dia.
   */
  aiSession: AiSessionDto | null;
}

export interface ScheduledMessageDto {
  id: string;
  conversationId: string;
  content: string;
  scheduledFor: string;
  status: "pending" | "sent" | "failed" | "canceled";
  error: string | null;
  createdBy: UserDirectoryDto | null;
  createdAt: string;
}

/** Mídia anexada à resposta — o binário vem por /quick-replies/:id/media. */
export interface QuickReplyMediaDto {
  type: QuickReplyMediaType;
  mimeType: string;
  filename: string | null;
}

export interface QuickReplyDto {
  id: string;
  shortcut: string;
  title: string | null;
  content: string;
  /** Vale para todos os departamentos. Ligada, `departments` vem vazia. */
  isGeneral: boolean;
  /** Lista completa — ver a observação em TagDto. */
  departments: ResourceDepartmentDto[];
  media: QuickReplyMediaDto | null;
  /** Último ENVIO pelo composer; null = nunca usada desde que existe o registro. */
  lastUsedAt: string | null;
  createdAt: string;
}

/* ------------------------------------------------------------------ *
 * Follow-up automático
 * ------------------------------------------------------------------ */

export type FollowUpRuleStatus = "active" | "inactive";
export type FollowUpTimeUnit = "minutes" | "hours" | "days";
export type FollowUpStepAction = "send_message" | "add_tag" | "remove_tag" | "change_status";
export type FollowUpTrigger = "waiting_client";
export type FollowUpExecutionStatus = "active" | "paused" | "canceled" | "completed" | "failed";
export type FollowUpLogEventType =
  | "started"
  | "step_executed"
  | "step_failed"
  | "restarted"
  | "canceled"
  | "paused"
  | "resumed"
  | "postponed"
  | "completed";

export interface FollowUpRuleStepDto {
  id: string;
  order: number;
  waitAmount: number;
  waitUnit: FollowUpTimeUnit;
  action: FollowUpStepAction;
  messageContent: string | null;
  tagId: string | null;
  newStatus: ConversationStatus | null;
}

export interface FollowUpRuleDto {
  id: string;
  name: string;
  description: string | null;
  status: FollowUpRuleStatus;
  isGeneral: boolean;
  departments: ResourceDepartmentDto[];
  trigger: FollowUpTrigger;
  respectBusinessHours: boolean;
  whatsappInstance: { id: string; name: string } | null;
  finalizeOnComplete: boolean;
  finalizeReason: string;
  finalizeTag: { id: string; name: string; color: string } | null;
  steps: FollowUpRuleStepDto[];
  createdAt: string;
  updatedAt: string;
  /** Só na listagem — ver `lib/serialize.ts` (`serializeFollowUpRule` + estatísticas na rota). */
  activeExecutions?: number;
  messagesSent?: number;
}

export interface FollowUpExecutionLogDto {
  id: string;
  eventType: FollowUpLogEventType;
  stepOrder: number | null;
  actorUserId: string | null;
  messageId: string | null;
  detail: string | null;
  createdAt: string;
}

export interface FollowUpExecutionDto {
  id: string;
  ruleId: string;
  ruleName: string | null;
  conversationId: string;
  conversation?: {
    id: string;
    title: string;
    departmentId: string | null;
    departmentName: string | null;
    instanceId: string | null;
    instanceName: string | null;
  } | null;
  status: FollowUpExecutionStatus;
  currentStepOrder: number;
  totalSteps?: number;
  nextRunAt: string | null;
  pauseUntil: string | null;
  startedAt: string;
  finishedAt: string | null;
  finishReason: string | null;
  messagesSentCount: number;
  logs?: FollowUpExecutionLogDto[];
}

export interface AgentReportRowDto {
  user: UserDto;
  messagesSent: number;
  conversationsHandled: number;
  /** Média em segundos; null quando não houve resposta a medir */
  avgResponseSeconds: number | null;
  responsesMeasured: number;
  conversationsResolved: number;
  /** Fila atual da pessoa, por status — não depende do período */
  queue: QueueByStatusDto;
  /** Soma da fila: aberto + AG. cliente + AG. operacional */
  openNow: number;
}

export interface QueueByStatusDto {
  open: number;
  waitingClient: number;
  waitingInternal: number;
}

/**
 * Linha da tabela que não pertence a ninguém: as conversas órfãs e as
 * coletivas ("@todos"). Só fila — mensagens, tempo médio e concluídas são
 * medidas de uma PESSOA, e zero ali seria lido como "não trabalhou".
 */
export interface AgentReportQueueRowDto {
  queue: QueueByStatusDto;
  openNow: number;
}

export interface AgentReportDto {
  from: string;
  to: string;
  rows: AgentReportRowDto[];
  /** Conversas sem responsável de verdade (nem pessoa, nem @todos). */
  unassigned: AgentReportQueueRowDto;
  /** Atendimento coletivo: sem dono por decisão, não por falta. */
  allUsers: AgentReportQueueRowDto;
  totals: {
    messagesReceived: number;
    messagesSent: number;
    conversationsResolved: number;
    /** Soma das três colunas de fila, incluindo as linhas sem dono. */
    openNow: number;
    /**
     * Total de cada coluna de status, para o cabeçalho. Inclui as linhas de
     * sem responsável e de @todos: o número do cabeçalho tem que bater com a
     * soma do que está visível na coluna.
     */
    queue: QueueByStatusDto;
  };
  /** Os filtros como a API os aplicou — a tela confere o que pediu. */
  filters: { departmentId: string[]; instanceId: string[] };
  /** true quando o período estourou o teto e os números ficaram parciais */
  truncated: boolean;
}

/** Uma linha do ranking das conversas mais ativas do período. */
export interface DashboardRankingRowDto {
  conversationId: string;
  /** Já resolvido pela API: `customTitle` vence `title`, como na Inbox. */
  title: string;
  type: ConversationType;
  /** Existe foto de perfil? Buscada por `ConversationAvatar`, como na Inbox. */
  hasAvatar: boolean;
  instanceName: string | null;
  /** Responsável pelo atendimento; `null` quando a conversa está sem dono. */
  assignee: { userId: string; name: string; hasAvatar: boolean } | null;
  /** Atendimento coletivo ("@todos"): sem dono por decisão, não por falta. */
  assignedToAll: boolean;
  received: number;
  sent: number;
  total: number;
}

/**
 * Uma linha do top de usuários. `received` é o que o cliente mandou nas
 * conversas em que a pessoa é a responsável.
 */
export interface DashboardTopUserDto {
  userId: string;
  name: string;
  role: UserRole;
  hasAvatar: boolean;
  sent: number;
  received: number;
  total: number;
}

export interface DashboardStatsDto {
  period: DashboardPeriod;
  periodStart: string;
  /** Nulo nos atalhos, que valem "até agora". */
  periodEnd: string | null;
  generatedAt: string;
  /** Devolvidos como a API os aplicou, para a tela conferir o que desenhou. */
  filters: {
    instanceIds: string[];
    statuses: ConversationStatus[];
    /** Ids de departamento, mais o sentinela "sem departamento". */
    departmentIds: string[];
    /** Ids de pessoa, mais "sem responsável" e o coletivo "@todos". */
    assignedUserIds: string[];
  };
  /** Limite vigente nos parâmetros de atendimento, para a tela dizer contra o que mede. */
  responseLimitMinutes: number;
  timezone: string;
  conversations: {
    /** Soma exata dos quatro status abaixo — vem do mesmo agrupamento. */
    active: number;
    byStatus: Record<ConversationStatus, number>;
    /** Arquivadas no recorte — estado de agora, fora da soma de ativas. */
    archived: number;
  };
  /** Estado agora, sem relação com o período escolhido. */
  overdue: {
    count: number;
    /** Maior espera em minutos de expediente, ou null quando não há atraso. */
    oldestWaitingMinutes: number | null;
  };
  instances: {
    connected: number;
    disconnected: number;
    byStatus: Record<ConnectionStatus, number>;
  };
  messages: {
    received: number;
    sent: number;
  };
  /** Ligações (fora da conta de mensagens desde que a tela de Ligações existe). */
  calls: {
    received: number;
    made: number;
  };
  ranking: DashboardRankingRowDto[];
  /** `null` para quem não é supervisor — o bloco não aparece na tela dele. */
  topUsers: DashboardTopUserDto[] | null;
  /** Um ponto por dia civil do período, inclusive os zerados. */
  timeline: DashboardTimelinePointDto[];
  /** Só as células com movimento; a grade vazia é desenhada pela tela. */
  hourly: DashboardHourlyCellDto[];
}

/** Mensagens de um dia do período, no fuso do escritório. */
export interface DashboardTimelinePointDto {
  /** "AAAA-MM-DD" no fuso configurado. */
  date: string;
  received: number;
  sent: number;
}

/** Uma célula do mapa dia da semana × hora, somando os dias do período. */
export interface DashboardHourlyCellDto {
  /** 0 = domingo ... 6 = sábado. */
  weekday: number;
  /** 0 a 23. */
  hour: number;
  received: number;
  sent: number;
}

/**
 * Como o recorte por característica do cliente saiu na última consulta de
 * `GET /conversations`. Vem nulo quando nenhum dos dois filtros está ativo.
 */
export interface CompanyFilterStateDto {
  /** O Azevedo-OS não respondeu: a lista veio SEM o recorte. */
  unavailable: boolean;
  /** O portal cortou a lista de empresas no teto dele. */
  truncated: boolean;
  /** Conversas do recorte atual que ficaram de fora por não terem empresa. */
  unlinkedExcluded: number;
}

/* ------------------------------------------------------------------ *
 * Automações
 * ------------------------------------------------------------------ */

export interface AutomationFlowSummaryDto {
  id: string;
  name: string;
  description: string | null;
  status: AutomationFlowStatus;
  triggerType: AutomationTriggerType;
  whatsappInstanceId: string | null;
  instanceName: string | null;
  /** `null` = fluxo GERAL (sem classificação de departamento). */
  departmentId: string | null;
  departmentName: string | null;
  departmentColor: string | null;
  /** Decidido pela API (`canWriteAutomationConfig`) — a tela nunca deduz pelo papel. */
  canEdit: boolean;
  priority: number;
  cooldownMinutes: number;
  scheduleMode: ScheduleMode;
  hasPublishedVersion: boolean;
  executionsCount: number;
  updatedAt: string;
}

export interface AutomationFlowDetailDto extends AutomationFlowSummaryDto {
  triggerConfig: Record<string, unknown> | null;
  draftGraph: AutomationGraph;
  publishedGraph: AutomationGraph | null;
  publishedVersion: number | null;
}

export interface AutomationTemplateSummaryDto {
  key: string;
  name: string;
  description: string;
  category: string;
  triggerType: AutomationTriggerType;
}

export interface AutomationFlowProblemDto {
  nodeId?: string;
  message: string;
}

export interface AutomationExecutionLogDto {
  id: string;
  at: string;
  nodeId: string | null;
  nodeType: string | null;
  level: string;
  event: string;
  message: string | null;
  data: Record<string, unknown> | null;
}

export interface AutomationExecutionSummaryDto {
  id: string;
  /** `null` quando o fluxo é de uma área que a pessoa não enxerga. */
  flowId: string | null;
  flowName: string;
  /** Houve automação de outra área: sem nome, passos nem contexto. */
  flowHidden: boolean;
  conversationId: string;
  conversationTitle: string;
  whatsappInstanceId: string;
  status: AutomationExecutionStatus;
  triggerType: AutomationTriggerType;
  resultSummary: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface AutomationExecutionDetailDto extends AutomationExecutionSummaryDto {
  context: Record<string, unknown>;
  currentNodeId: string | null;
  logs: AutomationExecutionLogDto[];
}

// ============================================================
// CRM
// ============================================================

export interface CrmStageActionDto {
  id: string;
  stageId: string;
  trigger: CrmStageActionTrigger;
  type: CrmStageActionType;
  tagId: string | null;
  userId: string | null;
  departmentId: string | null;
  delayMinutes: number;
  content: string | null;
  /** Só de `auto_assign`: nulo = usa a regra de distribuição do funil. */
  assignmentMode: CrmAssignmentMode | null;
  position: number;
}

export interface CrmStageDto {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  color: string;
  probability: number;
  type: CrmStageType;
  /** Dias para o card ser considerado parado. Null = etapa sem prazo. */
  slaDays: number | null;
  actions: CrmStageActionDto[];
}

export interface CrmPipelineDto {
  id: string;
  name: string;
  description: string | null;
  color: string;
  isActive: boolean;
  isDefault: boolean;
  position: number;
  /** Mesmo contrato de etiqueta e resposta rápida: geral OU departamentos. */
  isGeneral: boolean;
  departments: DepartmentDto[];
  /** Etiqueta que cria oportunidade sozinha. Null = criação automática desligada. */
  autoCreateTagId: string | null;
  /** Distribuição automática das oportunidades novas. */
  assignmentMode: CrmAssignmentMode;
  assignmentFixedUserId: string | null;
  /** Pool do rodízio. VAZIO = todo mundo que enxerga a conversa. */
  assigneeIds: string[];
  stages: CrmStageDto[];
}

/**
 * O card do Kanban e a linha da tabela — o mesmo DTO, porque é ele que viaja
 * no evento `crm:opportunity` do socket.
 *
 * O contato NÃO é cadastro do CRM: `conversationId` aponta para a conversa do
 * WhatsApp, e é dela que vêm nome, foto e empresa vinculada.
 */
export interface CrmOpportunityDto {
  id: string;
  title: string;
  pipelineId: string;
  stageId: string;
  stageName: string;
  stageType: CrmStageType;
  stageColor: string;
  stageSlaDays: number | null;
  status: CrmOpportunityStatus;
  conversationId: string | null;
  conversationTitle: string | null;
  conversationHasAvatar: boolean;
  instanceName: string | null;
  contactName: string | null;
  contactPhone: string | null;
  companyReference: string | null;
  companySource: string | null;
  assignedUser: UserDirectoryDto | null;
  department: DepartmentDto | null;
  product: { id: string; name: string } | null;
  value: number;
  discount: number | null;
  /** Valor estimado menos desconto — calculado pela API, nunca na tela. */
  finalValue: number;
  probability: number;
  weightedValue: number;
  expectedCloseDate: string | null;
  origin: string | null;
  tags: TagDto[];
  lossReason: { id: string; name: string } | null;
  lossNote: string | null;
  closedValue: number | null;
  closedAt: string | null;
  notes: string | null;
  position: number;
  stageEnteredAt: string;
  lastInteractionAt: string | null;
  /** Última mensagem da conversa, de qualquer lado — a régua do card vermelho. */
  conversationLastMessageAt: string | null;
  nextActivity: {
    id: string;
    title: string;
    type: CrmActivityType;
    dueAt: string;
    overdue: boolean;
  } | null;
  createdBy: UserDirectoryDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrmActivityDto {
  id: string;
  opportunityId: string;
  opportunityTitle: string | null;
  conversationId: string | null;
  type: CrmActivityType;
  title: string;
  description: string | null;
  assignedUser: UserDirectoryDto | null;
  dueAt: string;
  priority: CrmActivityPriority;
  status: CrmActivityStatus;
  /** Derivado do relógio pela API — não existe status "atrasada" gravado. */
  overdue: boolean;
  completedAt: string | null;
  completedBy: UserDirectoryDto | null;
  createdAt: string;
}

export interface CrmEventDto {
  id: string;
  type: CrmEventType;
  description: string | null;
  /** Null = o sistema (automação de etapa, resposta do cliente). */
  performedBy: UserDirectoryDto | null;
  fromStageId: string | null;
  toStageId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface CrmTotalsDto {
  count: number;
  value: number;
  weightedValue: number;
}

export interface CrmBoardColumnDto {
  stage: CrmStageDto;
  /** Totais da coluna INTEIRA, não só dos cards carregados. */
  totals: CrmTotalsDto;
  averageDaysInStage: number;
  opportunities: CrmOpportunityDto[];
}

export interface CrmBoardDto {
  pipeline: CrmPipelineDto;
  columns: CrmBoardColumnDto[];
  totals: CrmTotalsDto;
}

export interface CrmProductDto {
  id: string;
  name: string;
  defaultValue: number | null;
  active: boolean;
}

export interface CrmLossReasonDto {
  id: string;
  name: string;
  active: boolean;
  position: number;
}

export interface CrmOpportunityDetailDto {
  opportunity: CrmOpportunityDto;
  activities: CrmActivityDto[];
  /** Follow-ups ainda por sair — a equipe precisa ver antes de repetir na mão. */
  followUps: Array<{ id: string; scheduledFor: string; content: string }>;
}

export interface CrmBreakdownRowDto {
  key: string;
  label: string;
  open: number;
  pipelineValue: number;
  won: number;
  lost: number;
  wonValue: number;
  conversionRate: number;
  user?: UserDirectoryDto | null;
}

export interface CrmReportDto {
  period: { from: string; to: string };
  summary: {
    pipeline: CrmTotalsDto;
    created: number;
    won: number;
    lost: number;
    wonValue: number;
    lostValue: number;
    conversionRate: number;
    averageTicket: number;
    averageDaysToClose: number;
  };
  byUser: CrmBreakdownRowDto[];
  byOrigin: CrmBreakdownRowDto[];
  lossReasons: Array<{ id: string; name: string; count: number }>;
}

// ---------------------------------------------------------------------------
// QUALITY — avaliação do atendimento (só administrador)
// ---------------------------------------------------------------------------

/**
 * Os DTOs do Quality vêm do shared, que é a fonte única dos catálogos (assunto,
 * critério, confiança) usada pela API, pelo prompt e por esta tela. Reescrevê-los
 * aqui faria a tela rotular um critério que a API não conhece.
 */
export type {
  QualityActionPlanDto,
  QualityAgentSummaryDto,
  QualityAggregateDto,
  QualityAggregateMetricsDto,
  QualityAvailabilityDto,
  QualityConfidence,
  QualityCriterionKey,
  QualityCriterionScoreDto,
  QualityDepartmentSummaryDto,
  QualityEvaluationDto,
  QualityFailureReason,
  QualityImprovementDto,
  QualityItemStatus,
  QualityMetricsDto,
  QualityOutcome,
  QualityRunDetailDto,
  QualityRunDto,
  QualityRunItemDto,
  QualityRunStatus,
  QualitySettingsDto,
  QualitySkipReason,
  QualitySubject,
  QualityTranscriptDto,
} from "@azvchat/shared";
