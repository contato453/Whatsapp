import type { Logger } from "pino";
import { isAiModelRetired } from "@azvchat/shared";
import {
  AiProviderError,
  type AiChatMessage,
  type AiChatRequest,
  type AiChatResult,
  type AiProvider,
  type AiProviderBilling,
  type AiImageDescriptionRequest,
  type AiImageDescriptionResult,
  type AiProviderModel,
  type AiToolCall,
  type AiTranscriptionRequest,
  type AiTranscriptionResult,
} from "./provider.js";

/**
 * OpenAI por HTTP puro (`fetch` do Node 22), sem SDK: a superfície usada é
 * pequena (chat completions com function calling, lista de modelos, custo da
 * organização) e uma dependência a mais só para isso traria versão para
 * acompanhar. Nenhum log aqui carrega a chave nem o corpo da resposta.
 */

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** Modelos que não são de chat, para a lista não oferecer o que não serve. */
const NON_CHAT_PATTERNS = [
  /embedding/,
  /whisper/,
  /tts/,
  /audio/,
  /realtime/,
  /transcribe/,
  /moderation/,
  /image/,
  /dall-e/,
  /search/,
  /instruct/,
  /davinci/,
  /babbage/,
  /codex/,
  /computer-use/,
  /-preview/,
  /chat-latest/,
  /deep-research/,
  /sora/,
  // Só existem na Responses API ou exigem acesso especial.
  /-pro(-|$)/,
  /cyber/,
  /rosalind/,
  /^gpt-live/,
  /^gpt-oss/,
];

/** Só ids que começam com estas famílias entram na lista de chat. */
const CHAT_FAMILIES = [/^gpt-/, /^o[0-9]/];

function isChatModel(id: string): boolean {
  if (!CHAT_FAMILIES.some((pattern) => pattern.test(id))) return false;
  if (/^gpt-6/.test(id) && !GPT6_WITH_CHAT_TOOLS.test(id)) return false;
  return !isAiModelRetired(id) && !NON_CHAT_PATTERNS.some((pattern) => pattern.test(id));
}

/**
 * Da linha GPT-6, só o Luna e o primeiro Sol aceitam ferramenta em
 * `/chat/completions`; Astra, Terra e os Sol 6.1 e 6.2 exigem a Responses API.
 * Oferecê-los na tela seria oferecer um agente que falha em todo turno.
 */
const GPT6_WITH_CHAT_TOOLS = /^gpt-6(\.\d+)?-luna(-|$)|^gpt-6-sol(-|$)/;

/**
 * Raciocínio DESLIGADO, sempre explícito, nos modelos que aceitam desligá-lo.
 * Omitir o parâmetro na linha GPT-6 significa "medium", e aí quebram três
 * coisas de uma vez: ferramenta e `temperature` são recusadas com 400, e o
 * raciocínio consome o `max_completion_tokens`, devolvendo resposta VAZIA com
 * 200 nas chamadas de teto curto (a leitura de imagem tem 400 tokens). Os
 * modelos 4.x e 4o recusam o parâmetro, por isso a lista é de quem aceita.
 */
function reasoningEffortFor(model: string): "none" | null {
  if (GPT6_WITH_CHAT_TOOLS.test(model) || /^gpt-6\.1-terra/.test(model)) return "none";
  return /^gpt-5\.[1-9]/.test(model) ? "none" : null;
}

/**
 * `temperature` só passa sem raciocínio. O-série e GPT-5 ficam sem ela, como
 * sempre; na linha GPT-6 ela vale quando o raciocínio está desligado.
 */
function supportsTemperature(model: string): boolean {
  if (/^gpt-6/.test(model)) return reasoningEffortFor(model) === "none";
  return !/^o[0-9]/.test(model) && !/^gpt-5/.test(model);
}

interface OpenAiToolCallPayload {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAiToolCallPayload[] };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function toOpenAiMessage(message: AiChatMessage): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

function parseToolCalls(payload: OpenAiToolCallPayload[] | undefined): AiToolCall[] {
  if (!payload) return [];
  return payload
    .filter((call) => call.type === "function" && call.function?.name)
    .map((call) => {
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(call.function.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        // JSON quebrado: a ferramenta recebe `{}` e recusa por argumento
        // ausente, com mensagem que o modelo consegue corrigir na próxima volta.
      }
      return { id: call.id, name: call.function.name, arguments: args };
    });
}

export class OpenAiProvider implements AiProvider {
  readonly kind = "openai" as const;

  constructor(
    private readonly options: { baseUrl?: string; logger: Logger },
  ) {}

  private get baseUrl(): string {
    return (this.options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  }

  private request(
    apiKey: string,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; timeoutMs: number },
  ): Promise<unknown> {
    return this.send(apiKey, path, {
      method: init.method,
      timeoutMs: init.timeoutMs,
      // `Content-Type` só aqui: no multipart quem escreve o cabeçalho (com o
      // boundary) é o próprio `fetch`, e defini-lo à mão quebra o envio.
      headers: { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  }

  private async send(
    apiKey: string,
    path: string,
    // Corpo em JSON (string) ou multipart (`FormData`, do áudio) — são os dois
    // formatos que a API da OpenAI usa, e nomear os dois evita depender dos
    // tipos de DOM, que este pacote não carrega.
    init: { method: "GET" | "POST"; body?: string | FormData; headers?: Record<string, string>; timeoutMs: number },
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), init.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(init.headers ?? {}),
        },
        body: init.body,
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new AiProviderError("timeout", "O provedor de IA demorou demais para responder.");
      }
      throw new AiProviderError("provider_error", "Não foi possível falar com o provedor de IA.");
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // O corpo NÃO vai para o erro: pode ecoar o cabeçalho enviado.
      const text = await response.text().catch(() => "");
      const code = extractErrorCode(text);
      this.options.logger.warn({
        event: "ai_provider_http_error",
        provider: "openai",
        path,
        status: response.status,
        providerCode: code,
      });
      throw classifyHttpError(response.status, code);
    }
    try {
      return await response.json();
    } catch {
      throw new AiProviderError("invalid_response", "O provedor de IA devolveu uma resposta inesperada.");
    }
  }

  async testConnection(apiKey: string, timeoutMs: number): Promise<void> {
    // Listar modelos é a chamada mais barata que valida a chave e o acesso.
    await this.request(apiKey, "/models", { method: "GET", timeoutMs });
  }

  async listModels(apiKey: string, timeoutMs: number): Promise<AiProviderModel[]> {
    const data = (await this.request(apiKey, "/models", { method: "GET", timeoutMs })) as {
      data?: Array<{ id?: string; created?: number }>;
    };
    const models = (data.data ?? [])
      .filter((model): model is { id: string; created?: number } => typeof model.id === "string")
      .filter((model) => isChatModel(model.id))
      .map((model) => ({
        id: model.id,
        createdAt: typeof model.created === "number" ? new Date(model.created * 1000) : null,
      }));
    models.sort((a, b) => a.id.localeCompare(b.id));
    return models;
  }

  async chat(request: AiChatRequest): Promise<AiChatResult> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toOpenAiMessage),
      max_completion_tokens: request.maxOutputTokens,
    };
    const effort = reasoningEffortFor(request.model);
    const reasoning = effort && request.reasoning && request.tools.length === 0 ? request.reasoning : null;
    if (effort) body.reasoning_effort = reasoning ?? effort;
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
      body.tool_choice = "auto";
    }
    if (request.temperature != null && !reasoning && supportsTemperature(request.model)) {
      body.temperature = request.temperature;
    }
    const post = () =>
      this.request(request.apiKey, "/chat/completions", { method: "POST", body, timeoutMs: request.timeoutMs });
    const data = (await post().catch((err: unknown) => {
      // A documentação da linha GPT-6 só diz que a temperatura CAI com
      // raciocínio ligado; que ela vale com ele desligado é leitura nossa. Se um
      // modelo a recusar, a resposta ao cliente importa mais que a temperatura.
      const refused = err instanceof AiProviderError && err.status === 400;
      if (!refused || body.temperature === undefined || !request.model.startsWith("gpt-6")) throw err;
      delete body.temperature;
      return post();
    })) as OpenAiChatResponse;
    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new AiProviderError("invalid_response", "O provedor de IA devolveu uma resposta sem conteúdo.");
    }
    return {
      content: choice.message.content ?? null,
      toolCalls: parseToolCalls(choice.message.tool_calls),
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
      finishReason: choice.finish_reason ?? null,
    };
  }

  /**
   * Imagem → texto pelo MESMO `/chat/completions`, com a imagem embutida como
   * `image_url` em base64 (`data:` URI). Base64, e não um link: a mídia do
   * AZVCHAT só existe atrás de rota autenticada, e mandar uma URL exigiria
   * expor o arquivo para fora.
   *
   * Sem ferramentas e com teto de saída próprio: aqui não se quer conversa, e
   * sim uma descrição curta que vai virar contexto do turno.
   */
  async describeImage(request: AiImageDescriptionRequest): Promise<AiImageDescriptionResult> {
    const mime = (request.mimeType ?? "image/jpeg").split(";")[0]?.trim() || "image/jpeg";
    const dataUrl = `data:${mime};base64,${request.image.toString("base64")}`;
    const effort = reasoningEffortFor(request.model);
    const data = (await this.request(request.apiKey, "/chat/completions", {
      method: "POST",
      body: {
        model: request.model,
        max_completion_tokens: request.maxOutputTokens,
        ...(effort ? { reasoning_effort: effort } : {}),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: request.instruction },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      },
      timeoutMs: request.timeoutMs,
    })) as OpenAiChatResponse;
    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new AiProviderError("invalid_response", "O provedor devolveu uma resposta sem conteúdo.");
    }
    return {
      text: (choice.message.content ?? "").trim(),
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
    };
  }

  /**
   * Áudio → texto por `POST /audio/transcriptions`, que é MULTIPART e não
   * JSON: o arquivo vai como campo `file`, então esta é a única chamada do
   * provedor que não passa pelo `request()` de corpo JSON.
   *
   * `response_format: "json"` de propósito: o `verbose_json` (que traria a
   * duração) só existe no `whisper-1`, e pedi-lo nos modelos novos devolve
   * 400. A duração vem do WhatsApp, que já a manda — quem transcreve não
   * precisa descobri-la.
   */
  async transcribeAudio(request: AiTranscriptionRequest): Promise<AiTranscriptionResult> {
    const form = new FormData();
    form.append("model", request.model);
    form.append("response_format", "json");
    // O `gpt-transcribe` trocou o campo: `languages`, em lista. Mandar o antigo
    // é contra a documentação, e mandar os dois é recusado.
    if (request.language) {
      form.append(request.model.startsWith("gpt-transcribe") ? "languages[]" : "language", request.language);
    }
    form.append(
      "file",
      new Blob([new Uint8Array(request.audio)], { type: request.mimeType ?? "application/octet-stream" }),
      request.filename,
    );
    const data = (await this.send(request.apiKey, "/audio/transcriptions", {
      method: "POST",
      body: form,
      timeoutMs: request.timeoutMs,
    })) as {
      text?: unknown;
      duration?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number; seconds?: number };
    };
    if (typeof data.text !== "string") {
      throw new AiProviderError("invalid_response", "O provedor devolveu uma transcrição sem texto.");
    }
    const seconds =
      typeof data.duration === "number"
        ? data.duration
        : typeof data.usage?.seconds === "number"
          ? data.usage.seconds
          : null;
    return {
      text: data.text.trim(),
      seconds,
      usage: {
        inputTokens: data.usage?.input_tokens ?? 0,
        outputTokens: data.usage?.output_tokens ?? 0,
      },
    };
  }

  /**
   * A OpenAI só expõe custo pela API de organização (`/organization/costs`),
   * que exige uma ADMIN KEY — a chave de projeto comum recebe 401/403. Não
   * existe endpoint público de "saldo" para chave de API. Então: tenta com a
   * chave que temos; se ela não alcança, diz isso, sem inventar número.
   */
  async fetchBilling(apiKey: string, monthStart: Date, timeoutMs: number): Promise<AiProviderBilling> {
    const startTime = Math.floor(monthStart.getTime() / 1000);
    try {
      const data = (await this.request(
        apiKey,
        `/organization/costs?start_time=${startTime}&bucket_width=1d&limit=31`,
        { method: "GET", timeoutMs },
      )) as {
        data?: Array<{ results?: Array<{ amount?: { value?: number; currency?: string } }> }>;
      };
      let usd = 0;
      for (const bucket of data.data ?? []) {
        for (const result of bucket.results ?? []) {
          if (typeof result.amount?.value === "number") usd += result.amount.value;
        }
      }
      return { available: true, reason: null, monthCostMicros: Math.round(usd * 1_000_000) };
    } catch (err) {
      if (err instanceof AiProviderError && (err.status === 401 || err.status === 403)) {
        return {
          available: false,
          reason:
            "Saldo não disponibilizado pelo provedor para esta chave. A OpenAI só informa custo faturado por uma chave de administrador (Admin key); o consumo abaixo é o registrado pelo AZVCHAT.",
          monthCostMicros: null,
        };
      }
      return {
        available: false,
        reason: "O provedor não respondeu à consulta de custo agora. O consumo abaixo é o registrado pelo AZVCHAT.",
        monthCostMicros: null,
      };
    }
  }
}

function extractErrorCode(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; type?: string } };
    return parsed.error?.code ?? parsed.error?.type ?? null;
  } catch {
    return null;
  }
}

function classifyHttpError(status: number, providerCode: string | null): AiProviderError {
  if (status === 401) {
    return new AiProviderError("invalid_api_key", "Chave de API inválida ou revogada.", status);
  }
  if (status === 403) {
    return new AiProviderError("invalid_api_key", "A chave de API não tem acesso a este recurso.", status);
  }
  if (status === 404 || providerCode === "model_not_found") {
    return new AiProviderError("model_unavailable", "O modelo escolhido não está disponível para esta chave.", status);
  }
  if (status === 429) {
    if (providerCode === "insufficient_quota") {
      return new AiProviderError("insufficient_quota", "A conta do provedor está sem crédito ou cota.", status);
    }
    return new AiProviderError("rate_limited", "O provedor limitou a quantidade de chamadas. Tente de novo em instantes.", status);
  }
  if (status >= 500) {
    return new AiProviderError("provider_error", "O provedor de IA está com instabilidade.", status);
  }
  return new AiProviderError("provider_error", "O provedor de IA recusou a chamada.", status);
}
