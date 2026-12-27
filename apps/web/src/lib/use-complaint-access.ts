"use client";

import { useEffect, useState } from "react";
import { hasRole, type ComplaintAccessDto } from "@azvchat/shared";
import { complaintsApi } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

/**
 * Que áreas de reclamação ESTA pessoa vê? `null` = nenhuma, e o menu some.
 *
 * Só pergunta a supervisor para cima: a lista não aceita atendente, e uma
 * chamada na aba dele revelaria que o módulo existe (mesmo motivo do hook do
 * Quality). Falha de rede vale como "não vê", que é o lado seguro.
 */
export function useComplaintAccess(): { access: ComplaintAccessDto | null; loading: boolean } {
  const { user } = useAuth();
  const canAsk = Boolean(user && hasRole(user.role, "supervisor"));
  const [access, setAccess] = useState<ComplaintAccessDto | null>(null);
  const [answered, setAnswered] = useState(false);

  useEffect(() => {
    setAccess(null);
    setAnswered(false);
    if (!canAsk) return;
    let active = true;
    complaintsApi
      .access()
      .then((value) => active && setAccess(value))
      .catch(() => undefined)
      .finally(() => active && setAnswered(true));
    return () => {
      active = false;
    };
  }, [canAsk, user?.id]);

  return { access, loading: canAsk && !answered };
}
