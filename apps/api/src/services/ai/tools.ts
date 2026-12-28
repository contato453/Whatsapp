import {
  AI_REACTION_EMOJIS,
  AI_SETTABLE_STATUSES,
  agentAllowsTool,
  type AiAgentConfig,
  type AiToolName,
} from "@azvchat/shared";
import type { AiToolDefinition } from "./provider.js";

/**
 * As ferramentas oferecidas ao modelo — só as que a configuração do agente
 * libera. Desligada na tela, a ferramenta nem aparece para o modelo; e se
 * ele a pedir pelo nome mesmo assim, `actions.ts` recusa de novo. Duas
 * camadas de propósito: o prompt não é controle de acesso.
 */

export interface ToolContext {
  /** Há fonte de conhecimento vinculada? Sem fonte, a busca não é oferecida. */
  hasKnowledge: boolean;
  /** Conversa vinculada a empresa do Azevedo-OS e integração ligada. */
  canLookupCompany: boolean;
  /** Etiquetas que valem para esta conversa (nome) — vão no schema como enum. */
  tagNames: string[];
  /** Campos de coleta configurados (chave) — vão no schema como enum. */
  collectFieldKeys: string[];
  /**
   * Há uma mensagem do cliente com id do WhatsApp para reagir, e o número
   * sabe reagir. Opcional: quem não informa (testador antigo) não ganha a
   * ferramenta.
   */
  canReact?: boolean;
  /** Há grupo da supervisão configurado para receber a solicitação passada. */
  canForward?: boolean;
}

function definition(
  name: AiToolName,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): AiToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
    },
  };
}

export function buildToolDefinitions(config: AiAgentConfig, context: ToolContext): AiToolDefinition[] {
  const tools: AiToolDefinition[] = [];
  const allow = (tool: AiToolName) => agentAllowsTool(config, tool);

  if (allow("save_collected_data") && context.collectFieldKeys.length > 0) {
    tools.push(
      definition(
        "save_collected_data",
        "Registra um dado que o cliente acabou de informar (um campo por chamada). Use assim que o cliente disser o dado, antes de responder.",
        {
          field: { type: "string", enum: context.collectFieldKeys, description: "Chave do campo" },
          value: { type: "string", description: "Valor informado pelo cliente, como ele disse" },
        },
        ["field", "value"],
      ),
    );
  }
  if (allow("update_contact_name")) {
    tools.push(
      definition(
        "update_contact_name",
        "Grava o nome pelo qual o cliente se apresentou como nome da conversa. Só quando o cliente disser o próprio nome.",
        { name: { type: "string", description: "Nome do cliente" } },
        ["name"],
      ),
    );
  }
  if (allow("add_tag") && context.tagNames.length > 0) {
    tools.push(
      definition(
        "add_tag",
        "Aplica uma etiqueta à conversa para classificar o atendimento.",
        { name: { type: "string", enum: context.tagNames } },
        ["name"],
      ),
    );
  }
  if (allow("remove_tag") && context.tagNames.length > 0) {
    tools.push(
      definition(
        "remove_tag",
        "Remove uma etiqueta da conversa.",
        { name: { type: "string", enum: context.tagNames } },
        ["name"],
      ),
    );
  }
  if (allow("add_internal_note")) {
    tools.push(
      definition(
        "add_internal_note",
        "Escreve uma nota interna na conversa, visível só para a equipe (o cliente nunca vê). Use para registrar oportunidade, contexto ou pendência.",
        { content: { type: "string", description: "Texto da nota, objetivo" } },
        ["content"],
      ),
    );
  }
  if (allow("set_conversation_status")) {
    tools.push(
      definition(
        "set_conversation_status",
        "Muda o status do atendimento. 'waiting_client' quando você fez uma pergunta e espera o cliente; 'waiting_internal' quando depende de alguém do escritório; 'open' quando volta a andar.",
        { status: { type: "string", enum: [...AI_SETTABLE_STATUSES] } },
        ["status"],
      ),
    );
  }
  if (allow("schedule_followup")) {
    tools.push(
      definition(
        "schedule_followup",
        "Quando o cliente diz que vai pensar, verificar ou retornar depois: coloca a conversa em 'aguardando cliente' e inicia o follow-up automático do escritório (a regra cadastrada pela equipe). Encerra sua participação.",
        { reason: { type: "string", description: "Por que o cliente vai retornar, em uma frase" } },
        [],
      ),
    );
  }
  if (allow("search_knowledge_base") && context.hasKnowledge) {
    tools.push(
      definition(
        "search_knowledge_base",
        "Busca na base de conhecimento do escritório. Use antes de responder sobre serviços, preços, prazos, procedimentos ou qualquer informação institucional.",
        { query: { type: "string", description: "Pergunta ou termos de busca" } },
        ["query"],
      ),
    );
  }
  if (allow("lookup_company") && context.canLookupCompany) {
    tools.push(
      definition(
        "lookup_company",
        "Consulta o cadastro da empresa vinculada a esta conversa (nome, CNPJ, situação, regime tributário). Nunca traz dados financeiros.",
        {},
        [],
      ),
    );
  }
  // As três do Drive só existem com a conversa vinculada a uma empresa: sem
  // ela não há pasta, e oferecer a ferramenta só ensinaria o modelo a errar.
  if (allow("search_company_drive") && context.canLookupCompany) {
    tools.push(
      definition(
        "search_company_drive",
        "Procura arquivos pelo NOME na pasta do Drive da empresa vinculada a esta conversa (contrato social, alterações, alvará, certidões, documentos de funcionários). Use palavras do nome do arquivo, como 'contrato social' ou 'alvara'. Devolve nome, id, pasta e se é PDF.",
        { query: { type: "string", description: "Palavras do nome do arquivo, sem acento obrigatório" } },
        ["query"],
      ),
    );
  }
  if (allow("read_company_drive_file") && context.canLookupCompany) {
    tools.push(
      definition(
        "read_company_drive_file",
        "Lê o texto de um arquivo da pasta da empresa (o id vem da busca). Use para responder com o que está no documento, sem colar o documento inteiro na conversa.",
        { fileId: { type: "string", description: "O id do arquivo, como veio da busca" } },
        ["fileId"],
      ),
    );
  }
  if (allow("send_company_drive_file") && context.canLookupCompany) {
    tools.push(
      definition(
        "send_company_drive_file",
        "Manda no grupo um PDF da pasta da empresa (o id vem da busca) quando o cliente pede o documento. Só PDF. Depois escreva uma frase curta apresentando o arquivo, sem colar o conteúdo.",
        { fileId: { type: "string", description: "O id do PDF, como veio da busca" } },
        ["fileId"],
      ),
    );
  }
  if (allow("transfer_to_human")) {
    tools.push(
      definition(
        "transfer_to_human",
        "Passa um assunto, ou a conversa inteira, para um atendente humano. Use quando uma regra de transferência se aplicar. Com scope \"subject\" (o normal) você passa só aquele assunto e CONTINUA respondendo os outros. Com scope \"conversation\" a conversa inteira vai para a equipe e você NÃO responde mais: use só quando o cliente pedir para falar com uma pessoa, perguntar a sério se é robô, repetir que não entendeu, ou estiver irritado com o atendimento.",
        {
          reason: { type: "string", description: "Motivo da transferência, em uma frase" },
          subject: { type: "string", description: "Assunto do atendimento" },
          need: { type: "string", description: "O que o cliente precisa, em uma ou duas frases" },
          summary: { type: "string", description: "Resumo do que foi conversado, para o atendente continuar sem perguntar tudo de novo" },
          scope: {
            type: "string",
            enum: ["subject", "conversation"],
            description: "subject = só este assunto vai para a equipe e você segue atendendo; conversation = a conversa inteira vai para a equipe e você para",
          },
        },
        ["reason", "subject", "need", "summary", "scope"],
      ),
    );
  }
  if (allow("forward_request") && context.canForward) {
    tools.push(
      definition(
        "forward_request",
        "Passa à supervisão uma SOLICITAÇÃO do cliente que depende de tarefa da equipe (admissão, férias, nota fiscal, alteração, documento a emitir, retorno sobre um caso). Resume o que o cliente de fato quer, manda o resumo para a equipe e você CONTINUA atendendo. Use uma vez por pedido. Depois confirme ao cliente que a equipe vai cuidar e retorna por aqui, sem protocolo.",
        {
          request: { type: "string", description: "O que o cliente quer, em uma ou duas frases claras" },
          details: { type: "string", description: "Detalhes que a equipe precisa: nomes, datas, competência, o que o cliente já mandou e o que ainda falta" },
          requester: { type: "string", description: "Nome de quem pediu, se souber" },
        },
        ["request", "details"],
      ),
    );
  }
  if (allow("finish_conversation")) {
    tools.push(
      definition(
        "finish_conversation",
        "Encerra o atendimento como resolvido, quando o cliente foi atendido por completo e se despediu. Depois desta chamada você NÃO responde mais.",
        { summary: { type: "string", description: "Resumo do atendimento em uma ou duas frases" } },
        ["summary"],
      ),
    );
  }
  if (allow("react_to_message") && context.canReact) {
    tools.push(
      definition(
        "react_to_message",
        "Reage à última mensagem do cliente com um emoji, NO LUGAR de responder com texto. Use só quando a mensagem do cliente apenas agradece, confirma ou se despede (\"obrigado\", \"ok, valeu\", \"perfeito, até mais\") e não há nada a responder. Use 👍 por padrão e ✅ quando o cliente for bem caloroso. Depois desta chamada não escreva texto nenhum. Se a mensagem também perguntar ou pedir algo, responda normalmente e não reaja.",
        { emoji: { type: "string", enum: [...AI_REACTION_EMOJIS] } },
        ["emoji"],
      ),
    );
  }
  return tools;
}

/** Ferramentas que ENCERRAM a participação da IA: depois delas não há outra volta ao modelo. */
export const TERMINAL_TOOLS: ReadonlySet<AiToolName> = new Set([
  "transfer_to_human",
  "finish_conversation",
  "schedule_followup",
]);
