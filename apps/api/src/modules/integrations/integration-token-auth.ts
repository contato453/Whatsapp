import type { FastifyRequest } from "fastify";
import type { IntegrationToken } from "@azvchat/database";
import { UnauthorizedError } from "../../lib/errors.js";
import { hashIntegrationToken } from "../../lib/integration-token.js";
import type { AppDeps } from "../../types.js";

// Anexa o token autenticado à requisição, para o handler não repetir a busca.
declare module "fastify" {
  interface FastifyRequest {
    integrationToken?: IntegrationToken;
  }
}

/**
 * Autenticação por token de MÁQUINA — o primeiro caminho do sistema que não é
 * JWT de sessão de navegador (o `financeiro-lembrete` usa bearer ESTÁTICO do
 * `.env`; aqui o token vem do banco, por-tenant, conferido por hash). Não
 * passa por `verifySession`, `authenticate` nem `requireRole`: não há usuário.
 *
 * Sem token, token inexistente E token revogado respondem TODOS 401 — não
 * revelamos qual dos três, e revogado (`active = false`) é 401 de propósito (a
 * integração "some"), diferente do 403 de instância errada, em que o token é
 * válido mas não manda por aquele número.
 */
export function authenticateIntegrationToken(deps: AppDeps) {
  return async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization ?? "";
    const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!provided) throw new UnauthorizedError();
    const token = await deps.prisma.integrationToken.findFirst({
      where: { tokenHash: hashIntegrationToken(provided) },
    });
    if (!token || !token.active) throw new UnauthorizedError();
    request.integrationToken = token;
  };
}

/**
 * Limite POR TOKEN (não por IP): a chave é o hash do bearer. O valor vem da
 * configuração. Em teste o plugin de rate-limit não está registrado, então
 * este bloco é inerte lá.
 */
export function integrationTokenRateLimit(deps: AppDeps) {
  return {
    max: deps.config.INTEGRATION_TOKEN_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (request: FastifyRequest) => {
      const header = request.headers.authorization ?? "";
      const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      return provided ? `itk:${hashIntegrationToken(provided)}` : (request.ip ?? "itk:anon");
    },
  };
}
