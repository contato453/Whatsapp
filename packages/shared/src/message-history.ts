/**
 * Mensagem trazida do histórico do AstraCalls (importação ou o que o
 * verificador achou fora da janela ao vivo).
 *
 * O texto entra na conversa, mas NÃO é um atendimento que acabou de
 * acontecer: saudação, fluxo, IA, follow-up, Maya e CRM ficam de fora.
 * A chave mora no `metadata` da mensagem para a equipe (e um relatório)
 * distinguir o que chegou ao vivo do que foi recuperado depois.
 */
export const HISTORICAL_MESSAGE_METADATA_KEY = "historical";

/**
 * Automação, saudação, IA, follow-up, disparo, Maya e CRM só rodam na
 * primeira vez que a mensagem é gravada, e nunca numa importação histórica.
 *
 * A segunda via (webhook e verificador entregando a mesma mensagem) cai em
 * `isNewMessage === false` e não dispara de novo. Histórica não dispara
 * nem na primeira gravação.
 */
export function messageSideEffectsAllowed(
  message: { historical?: boolean },
  isNewMessage: boolean,
): boolean {
  return isNewMessage && message.historical !== true;
}
