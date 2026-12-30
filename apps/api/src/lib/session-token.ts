import type { FastifyInstance } from "fastify";
import type { User } from "@azvchat/database";
import { LONG_SESSION_DAYS } from "@azvchat/shared";
import type { AuthTokenPayload } from "./auth.js";

/**
 * O token de sessão nasce AQUI, e só aqui.
 *
 * São dois os pontos que o emitem (o login e a edição do próprio perfil, que
 * troca o nome carimbado nele). Com o prazo escrito em cada um, editar o
 * perfil devolveria um token de 12h a quem tem sessão longa, e o login cairia
 * no mesmo dia sem ninguém relacionar uma coisa à outra.
 *
 * O token longo leva a marca `long`: é ela que faz o verificador de sessão
 * conferir no banco se a pessoa CONTINUA com a sessão longa.
 */
export function signSessionToken(
  app: FastifyInstance,
  user: Pick<User, "id" | "organizationId" | "role" | "name" | "email" | "longSessionSince">,
  defaultExpiresIn: string,
): string {
  const payload: AuthTokenPayload = {
    sub: user.id,
    organizationId: user.organizationId,
    role: user.role,
    name: user.name,
    email: user.email,
  };
  return user.longSessionSince
    ? app.jwt.sign({ ...payload, long: true }, { expiresIn: `${LONG_SESSION_DAYS}d` })
    : app.jwt.sign(payload, { expiresIn: defaultExpiresIn });
}

/**
 * O token longo ainda vale?
 *
 * Desmarcar a caixa zera a data, e redefinir a senha a adianta: nos dois
 * casos o token já emitido morre na requisição seguinte, em vez de seguir
 * aberto pelos dias que faltavam. Guardar uma DATA, e não um sim/não, é o
 * que impede o token antigo de ressuscitar quando alguém marca de novo.
 *
 * O `iat` do JWT só tem segundos, por isso o corte também é em segundos.
 */
export function isLongSessionValid(
  longSessionSince: Date | null | undefined,
  issuedAtSeconds: number | undefined,
): boolean {
  if (!longSessionSince || issuedAtSeconds === undefined) return false;
  return issuedAtSeconds >= Math.floor(longSessionSince.getTime() / 1000);
}
