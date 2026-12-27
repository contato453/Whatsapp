import path from "node:path";
import { z } from "zod";
import { DEFAULT_MEDIA_MAX_SIZE } from "@azvchat/shared";

/**
 * Variável opcional que também aceita valor vazio. No `.env` de produção o
 * normal é a linha existir sem conteúdo (`AZEVEDO_OS_API_URL=`), e string
 * vazia reprovando no schema derrubaria a API inteira por causa de uma
 * integração desligada.
 */
function optionalEnv<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
    schema.optional(),
  );
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().default(4000),
  API_HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL é obrigatória"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET deve ter pelo menos 16 caracteres"),
  JWT_EXPIRES_IN: z.string().default("12h"),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  WHATSAPP_SESSION_DIR: z.string().default("./data/sessions"),
  WHATSAPP_PROXY_URL: z.string().optional(),

  /**
   * Qual implementação de WhatsAppProvider usar. `qrcode` é o Baileys de
   * sempre (padrão, para não mudar a produção por omissão); `astracalls` é a
   * API HTTP externa do AstraCalls (whatsmeow), que o `index.ts` instancia no
   * lugar do Baileys. A troca é num ponto só — ver o comentário lá.
   */
  WHATSAPP_PROVIDER: z.enum(["qrcode", "astracalls"]).default("qrcode"),
  /**
   * AstraCalls (só quando WHATSAPP_PROVIDER=astracalls). Tudo opcional no
   * schema para não travar o boot do provider Baileys; a validação de
   * "está tudo presente?" é feita no `index.ts`, ao escolher o provider.
   *
   * `ASTRACALLS_API_URL` é a base (ex.: https://astracalls.azvchat.com.br) e
   * `ASTRACALLS_API_KEY` vai no header `X-API-Key` de toda chamada — vive só
   * no processo da API, nunca no navegador (sem `NEXT_PUBLIC_`).
   */
  ASTRACALLS_API_URL: optionalEnv(z.string().url()),
  ASTRACALLS_API_KEY: optionalEnv(z.string().min(1)),
  /**
   * URL pública que o AstraCalls chama (POST) com os eventos da sessão —
   * mensagem recebida, status, etc. Precisa ser alcançável de fora (ex.:
   * https://api.azvchat.com.br/integrations/astracalls/webhook), porque o
   * container do AstraCalls fala com a API pela internet, não pela rede
   * interna do compose.
   */
  ASTRACALLS_WEBHOOK_URL: optionalEnv(z.string().url()),
  /**
   * Segredo que protege a rota de webhook: o AstraCalls não manda o nosso
   * bearer de sessão, então embutimos este segredo na URL/num header e a rota
   * recusa quem não o apresenta. Sem ele a rota fica fechada (503).
   */
  ASTRACALLS_WEBHOOK_SECRET: optionalEnv(z.string().min(16)),
  /**
   * Quantos dias de histórico o AstraCalls devolve ao conectar e no botão
   * "Importar mensagens". Padrão 30. Linha vazia no `.env` usa o padrão —
   * não é obrigatório configurar.
   */
  ASTRACALLS_HISTORY_DAYS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(90).default(30),
  ),
  /**
   * De quanto em quanto o verificador relê mensagens recentes de cada número
   * conectado, para o caso de o webhook não entregar. Padrão 2 minutos.
   */
  ASTRACALLS_INBOUND_SYNC_MS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(15_000).max(30 * 60_000).default(120_000),
  ),
  /**
   * Mensagem recuperada mais nova que esta janela segue o caminho ao vivo
   * (automação uma vez). Mais velha entra como histórico, sem automação.
   * Padrão 15 minutos.
   */
  ASTRACALLS_LIVE_WINDOW_MINUTES: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(24 * 60).default(15),
  ),
  /**
   * Quantos chats a releitura periódica visita por número, depois de
   * ordenar pela atividade mais recente. Padrão 200: o corte fixo de 80
   * deixava conversa ativa de fora. Teto 400, o mesmo da importação
   * completa. Linha vazia no `.env` usa o padrão.
   */
  ASTRACALLS_WATCH_MAX_CHATS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(400).default(200),
  ),
  /**
   * Diretório onde o AstraCalls grava os MP3 das chamadas, compartilhado com
   * a API por volume (ex.: `/recordings`). Só serve para a ferramenta de
   * EXCLUSÃO de gravações por período liberar espaço na VPS — sem ele, a
   * exclusão só limpa o ponteiro no banco e avisa que não pôde apagar o
   * arquivo. Nunca usado para LER a gravação (isso é sempre pela API do
   * AstraCalls, autenticado).
   */
  CALL_RECORDINGS_DIR: optionalEnv(z.string().min(1)),

  MEDIA_DIR: z.string().default("./data/media"),
  // O padrão vem do shared: a tela barra o arquivo grande na prévia com o
  // mesmo número, antes de subir byte nenhum. Apertar ou soltar o limite
  // real continua sendo coisa do `.env` da VPS.
  MEDIA_MAX_SIZE: z.coerce.number().default(DEFAULT_MEDIA_MAX_SIZE),
  /**
   * Depois de quantos dias o ARQUIVO de mídia dos chips de BACKUP sai do
   * servidor (a mensagem fica). Padrão 90, decidido pelo escritório em
   * 17/12/2026, depois de o disco lotar. `0` desliga. O padrão mora aqui, e
   * não só no `.env`, porque o compose da VPS é allowlist de variáveis: uma
   * que não esteja lá nunca chega ao container. Ver `services/media-retention.ts`.
   */
  MEDIA_RETENTION_BACKUP_DAYS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(0).max(3650).default(90),
  ),
  /**
   * Depois de quantos dias o arquivo de VÍDEO de QUALQUER número sai do
   * servidor (a mensagem fica). Padrão 90, decidido em 17/12/2026: vídeo é o
   * que mais pesa e o que menos se reabre meses depois. `0` desliga. Mesmo
   * motivo do padrão no código que a variável de cima.
   */
  MEDIA_RETENTION_VIDEO_DAYS: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(0).max(3650).default(90),
  ),
  LOG_LEVEL: z.string().default("info"),

  /**
   * Integração de leitura com o Azevedo-OS. Tudo opcional: sem URL ou sem
   * token a integração nasce desligada e o card avisa que não está
   * configurada — nenhuma outra parte do sistema é afetada.
   *
   * O token vive SÓ aqui, no processo da API. Não existe variável
   * `NEXT_PUBLIC_` equivalente, e nada disso é serializado para o navegador.
   */
  AZEVEDO_OS_API_URL: optionalEnv(z.string().url()),
  AZEVEDO_OS_API_TOKEN: optionalEnv(z.string().min(1)),
  /**
   * Endereço da empresa na web do Azevedo-OS, com `{id}` onde entra o
   * identificador (ex.: `https://gestao.exemplo.com.br/empresas/{id}`).
   * A rota real é do Azevedo-OS, não daqui: sem esta variável o botão
   * "Abrir no Azevedo-OS" simplesmente não aparece, em vez de levar a um
   * link inventado.
   */
  AZEVEDO_OS_WEB_URL: optionalEnv(
    z.string().url().refine((value) => value.includes("{id}"), {
      message: "deve conter {id}, onde entra o identificador da empresa",
    }),
  ),
  /** Timeout da chamada ao Azevedo-OS, curto de propósito (ver o client). */
  AZEVEDO_OS_TIMEOUT_MS: z.coerce.number().min(500).max(30_000).default(5000),

  /**
   * Whisper rodando no PRÓPRIO servidor (serviço `services/whisper`), para
   * transcrever áudio sem pagar a OpenAI. Só o endereço interno da rede do
   * Docker (ex.: http://azvwhisper:9000), nunca exposto para fora. Vazio, a
   * opção nem aparece como disponível na tela, e a transcrição segue na OpenAI.
   */
  LOCAL_TRANSCRIPTION_URL: optionalEnv(z.string().url()),

  /**
   * Integração de escrita, sentido inverso da anterior: o Azevedo-OS chama
   * PARA CÁ, para mandar lembrete de cobrança por WhatsApp. Escopo fixo de
   * propósito — um único WhatsAppInstance pré-cadastrado, nunca escolhido
   * por parâmetro da chamada. Um token vazado manda mensagem só por este
   * número, nunca pelos outros da empresa.
   *
   * As duas juntas: sem token OU sem instance, a rota nasce desligada
   * (503), nunca aberta por omissão.
   */
  FINANCEIRO_LEMBRETE_TOKEN: optionalEnv(z.string().min(16)),
  FINANCEIRO_WHATSAPP_INSTANCE_ID: optionalEnv(z.string().uuid()),

  /**
   * Maya no WhatsApp (ver `services/maya-whatsapp.ts` e CLAUDE.md §25): a
   * assistente do Azevedo OS respondendo num grupo daqui. Usa o mesmo token e
   * o mesmo projeto da integração de leitura (`AZEVEDO_OS_API_*`); o endereço
   * da função sai do `AZEVEDO_OS_API_URL`, e `MAYA_WHATSAPP_URL` só existe
   * para sobrepor. Sem `MAYA_GRUPO` e `MAYA_TELEFONE`, nada liga.
   */
  MAYA_WHATSAPP_URL: optionalEnv(z.string().url()),
  /** JID do grupo (`...@g.us`) ou o nome exato do grupo. */
  MAYA_GRUPO: optionalEnv(z.string().min(1)),
  /** O único número que aciona a Maya no grupo; com DDD, 55 opcional. */
  MAYA_TELEFONE: optionalEnv(z.string().regex(/^\+?[\d\s().-]{10,20}$/, "MAYA_TELEFONE deve ser um telefone com DDD")),
  /** Hora do resumo diário, "HH:MM" no fuso de Brasília. Vazio: sem resumo. */
  MAYA_RESUMO_HORARIO: optionalEnv(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "MAYA_RESUMO_HORARIO deve ser HH:MM")),
  /** Dias do resumo, 0 = domingo: "1-5" (dias úteis), "1,3,5", "0-6". */
  MAYA_RESUMO_DIAS: z.string().default("1-5"),
  /** A pergunta que a Maya recebe no horário do resumo. */
  MAYA_RESUMO_PERGUNTA: optionalEnv(z.string().min(1).max(2000)),

  /**
   * Limite de envios por MINUTO de cada token da API de integração
   * (`POST /integrations/messages`). Folgado de saída — confirmação de
   * agendamento é evento esporádico —, mas fica em configuração para o
   * escritório apertar sem mexer no código. O 429 sai por token, não por IP.
   */
  INTEGRATION_TOKEN_RATE_LIMIT_PER_MINUTE: z.coerce.number().min(1).max(100_000).default(60),

  /**
   * Conversas NOVAS iniciadas pela tela "Novo contato", por usuário, na
   * última hora. Abrir uma conversa que já existe não conta: o freio é
   * contra chamar desconhecido em volume, que é o que leva o WhatsApp a
   * bloquear o número. Linha vazia no `.env` usa o padrão.
   */
  CONVERSATION_START_LIMIT_PER_HOUR: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(1_000).default(20),
  ),
  /**
   * Conferências "este número tem WhatsApp?" por usuário na última hora,
   * somando a prévia do modal e a conferência do envio. Sem este teto a
   * prévia viraria um varredor de números.
   */
  CONVERSATION_NUMBER_CHECK_LIMIT_PER_HOUR: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(1_000).default(60),
  ),

  /**
   * Chave de cifra (32 bytes em hex, `openssl rand -hex 32`) da chave de API
   * dos provedores de IA, que fica cifrada no banco (ver `lib/ai-secrets.ts`).
   * Opcional: sem ela a cifra deriva do JWT_SECRET, e o boot avisa — trocar
   * o JWT_SECRET nesse modo invalida a chave gravada (a tela pede de novo).
   */
  AI_SECRETS_KEY: optionalEnv(z.string().regex(/^[0-9a-fA-F]{64}$/, "AI_SECRETS_KEY deve ter 64 caracteres hexadecimais")),
});

export type AppConfig = ReturnType<typeof loadConfig>;

export function loadConfig() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Configuração de ambiente inválida — ${issues}`);
  }
  const env = parsed.data;
  return {
    ...env,
    sessionDir: path.resolve(env.WHATSAPP_SESSION_DIR),
    mediaDir: path.resolve(env.MEDIA_DIR),
    corsOrigins: env.WEB_ORIGIN.split(",").map((origin) => origin.trim()),
  };
}
