/**
 * Aviso de uma navegação só, depois de iniciar conversa.
 *
 * A tela de Conversas não é dona do modal (ele mora no menu), e o modal
 * fecha ao abrir a conversa. O texto precisa sobreviver a essa troca de
 * página e sumir sozinho depois de lido — por isso é sessionStorage, e não
 * estado de React de um componente que desmonta.
 */

const KEY = "zapdesk.inbox-notice";

export function stashInboxNotice(text: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(KEY, text);
  } catch {
    // Sem storage o aviso se perde; a conversa em si já foi aberta.
  }
}

export function consumeInboxNotice(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.sessionStorage.getItem(KEY);
    if (value) window.sessionStorage.removeItem(KEY);
    return value;
  } catch {
    return null;
  }
}
