"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { consumeInboxNotice } from "@/lib/inbox-notice";

/**
 * Faixa que aparece uma vez, depois que "Novo contato" abre uma conversa
 * que já existia ou quando a mensagem não saiu. Some ao fechar.
 */
export function InboxNotice() {
  const pathname = usePathname();
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    const value = consumeInboxNotice();
    if (value) setText(value);
  }, [pathname]);

  if (!text) return null;
  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-40 max-w-sm rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700 shadow-lg print:hidden"
    >
      <p>{text}</p>
      <button
        type="button"
        onClick={() => setText(null)}
        className="mt-2 text-xs font-medium text-brand-700 hover:text-brand-600"
      >
        Fechar
      </button>
    </div>
  );
}
