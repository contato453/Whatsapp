import { AI_LOCAL_TRANSCRIPTION_PROMPT } from "@azvchat/shared";

/**
 * Cliente do Whisper que roda no PRÓPRIO servidor (serviço `services/whisper`,
 * container separado na mesma rede do Docker). Existe para o escritório poder
 * transcrever o áudio do cliente sem pagar a OpenAI por minuto.
 *
 * Por que um container à parte, e não o Whisper dentro da API: o modelo ocupa
 * cerca de 2 GB de memória e um processador inteiro enquanto transcreve. Dentro
 * da API, um áudio longo travaria o resto do sistema; à parte, ele roda com teto
 * de memória e prioridade baixa de processador, e cair não derruba o AZVCHAT.
 *
 * Por que guardar o cliente num ponto só (`setLocalTranscriber`) em vez de
 * passá-lo por todos os `deps`: quatro serviços leem anexo (atendimento por IA,
 * Quality, Maya e a transcrição por chave de leitura), e todos chegam pela mesma
 * `ensureAttachmentInsights`. O endereço é da VPS, um só por processo, e é ali
 * que ele é lido — exatamente como o `.env`.
 */

export interface LocalTranscriptionRequest {
  audio: Buffer;
  language: string;
  timeoutMs: number;
}

export interface LocalTranscriptionResult {
  text: string;
  /** Duração do áudio segundo o próprio Whisper. */
  seconds: number | null;
  /** O modelo que transcreveu, para o consumo e a bolha dizerem quem foi. */
  model: string;
}

export interface LocalTranscriptionHealth {
  reachable: boolean;
  loaded: boolean | null;
  model: string | null;
}

export class LocalTranscriptionError extends Error {
  constructor(
    readonly code: "timeout" | "unreachable" | "rejected" | "invalid_response",
    message: string,
  ) {
    super(message);
    this.name = "LocalTranscriptionError";
  }
}

export interface LocalTranscriber {
  readonly baseUrl: string;
  transcribe(request: LocalTranscriptionRequest): Promise<LocalTranscriptionResult>;
  health(timeoutMs: number): Promise<LocalTranscriptionHealth>;
}

/** Nome do modelo no consumo: o prefixo deixa claro que não foi a OpenAI. */
export function localModelLabel(model: string | null | undefined): string {
  return `whisper-${model?.trim() || "local"} (servidor)`;
}

/**
 * Quanto esperar por um áudio. O Whisper "medium" leva cerca de 1,2 s por
 * segundo de áudio num processador só, e pode haver outro na frente (ele
 * transcreve um por vez). Passou disso, quem chama desiste e usa a OpenAI —
 * o cliente não pode ficar sem resposta porque o servidor está ocupado.
 */
export function localTranscriptionTimeoutMs(durationSeconds: number | null): number {
  const seconds = durationSeconds ?? 60;
  return Math.min(15 * 60_000, 60_000 + Math.ceil(seconds * 3) * 1000);
}

export function createLocalTranscriber(
  baseUrl: string | undefined,
  fetchImpl: typeof fetch = fetch,
): LocalTranscriber | null {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${trimmed}${path}`, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new LocalTranscriptionError("timeout", "O servidor de transcrição demorou demais.");
      }
      throw new LocalTranscriptionError("unreachable", `O servidor de transcrição não respondeu: ${String(err)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new LocalTranscriptionError("rejected", `O servidor de transcrição recusou (HTTP ${response.status}).`);
    }
    try {
      return await response.json();
    } catch {
      throw new LocalTranscriptionError("invalid_response", "O servidor de transcrição devolveu algo que não é JSON.");
    }
  }

  return {
    baseUrl: trimmed,
    async transcribe(request) {
      // O vocabulário vai pela URL (texto curto), e o áudio cru no corpo: o
      // serviço não precisa entender multipart, o que o mantém sem dependência
      // além do próprio Whisper.
      const query = new URLSearchParams({ language: request.language, prompt: AI_LOCAL_TRANSCRIPTION_PROMPT });
      const data = (await call(
        `/transcribe?${query.toString()}`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(request.audio),
        },
        request.timeoutMs,
      )) as { text?: unknown; duration?: unknown; model?: unknown };
      if (typeof data.text !== "string") {
        throw new LocalTranscriptionError("invalid_response", "O servidor de transcrição devolveu resposta sem texto.");
      }
      return {
        text: data.text.trim(),
        seconds: typeof data.duration === "number" ? data.duration : null,
        model: localModelLabel(typeof data.model === "string" ? data.model : null),
      };
    },
    async health(timeoutMs) {
      try {
        const data = (await call("/health", { method: "GET" }, timeoutMs)) as { loaded?: unknown; model?: unknown };
        return {
          reachable: true,
          loaded: typeof data.loaded === "boolean" ? data.loaded : null,
          model: typeof data.model === "string" ? data.model : null,
        };
      } catch {
        return { reachable: false, loaded: null, model: null };
      }
    },
  };
}

let current: LocalTranscriber | null = null;

/** Chamado uma vez no boot (`index.ts`), com o `LOCAL_TRANSCRIPTION_URL`. */
export function setLocalTranscriber(transcriber: LocalTranscriber | null): void {
  current = transcriber;
}

export function getLocalTranscriber(): LocalTranscriber | null {
  return current;
}
