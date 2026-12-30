export {
  NumberCheckUnavailableError,
  numberCheckHttpIsUnavailable,
} from "./provider.js";
export type { WhatsAppNumberCheck, WhatsAppProvider, WhatsAppProviderEvents } from "./provider.js";
export { CallStartError } from "./call-errors.js";
export { NoProviderSessionError, isDefinitelyNotSent } from "./send-errors.js";
export { QrCodeWhatsAppProvider, type QrCodeProviderOptions } from "./qrcode/qrcode-provider.js";
export {
  AstraCallsProvider,
  type AstraCallsProviderOptions,
} from "./astracalls/astracalls-provider.js";
/**
 * Conhecimento sobre o formato de áudio que o WhatsApp aceita fica aqui,
 * junto com o resto da camada de provider. A API consome estas funções e
 * continua sem importar Baileys para nada.
 */
export {
  VOICE_NOTE_MIME_TYPE,
  audioMimeTypeFromBytes,
  detectAudioContainer,
  isWhatsAppPlayableAudio,
  resolveAudioDeclaration,
  type AudioContainer,
} from "./audio/container.js";
export { MP3_MIME_TYPE, convertAudioToMp3 } from "./audio/mp3.js";
export {
  TRANSCRIPTION_CHUNK_BITRATE_BPS,
  splitAudioForTranscription,
  type TranscriptionChunk,
} from "./audio/transcription-chunks.js";
export {
  AudioConversionError,
  normalizeAudioForWhatsApp,
  type AudioNormalizationProfile,
  type NormalizedAudio,
} from "./audio/normalize-audio.js";
/**
 * Edição CIFRADA feita pelo cliente: o WhatsApp entrega o texto novo num
 * envelope cuja chave sai do segredo da mensagem original. A API consome
 * esta função e continua sem conhecer o formato do WhatsApp.
 */
export { decryptEditedText } from "./qrcode/message-secret.js";
