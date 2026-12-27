import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { createSessionVerifier } from "./lib/auth.js";
import { registerErrorHandler } from "./lib/errors.js";
import { authRoutes } from "./modules/auth/routes.js";
import { userRoutes } from "./modules/users/routes.js";
import { departmentRoutes } from "./modules/departments/routes.js";
import { tagRoutes } from "./modules/tags/routes.js";
import { whatsappInstanceRoutes } from "./modules/whatsapp-instances/routes.js";
import { conversationRoutes } from "./modules/conversations/routes.js";
import { messageRoutes } from "./modules/messages/routes.js";
import { callRoutes } from "./modules/calls/routes.js";
import { quickReplyRoutes } from "./modules/quick-replies/routes.js";
import { followUpRoutes } from "./modules/follow-up/routes.js";
import { scheduledMessageRoutes } from "./modules/scheduled-messages/routes.js";
import { attendanceSettingsRoutes } from "./modules/attendance-settings/routes.js";
import { dashboardRoutes } from "./modules/dashboard/routes.js";
import { searchRoutes } from "./modules/search/routes.js";
import { auditRoutes } from "./modules/audit/routes.js";
import { reportRoutes } from "./modules/reports/routes.js";
import { integrationRoutes } from "./modules/integrations/routes.js";
import { financeiroLembreteRoutes } from "./modules/integrations/financeiro-lembrete.js";
import { integrationMessageApiRoutes } from "./modules/integrations/message-api.js";
import { astracallsWebhookRoutes } from "./modules/integrations/astracalls-webhook.js";
import { permissionRoutes } from "./modules/permissions/routes.js";
import { automationRoutes } from "./modules/automation/routes.js";
import { broadcastRoutes } from "./modules/broadcast/routes.js";
import { aiRoutes } from "./modules/ai/routes.js";
import { crmRoutes } from "./modules/crm/routes.js";
import { complaintRoutes } from "./modules/complaints/routes.js";
import { qualityRoutes } from "./modules/quality/routes.js";
import { organizationRoutes } from "./modules/organization/routes.js";
import { systemRoutes } from "./modules/system/routes.js";
import type { AppDeps } from "./types.js";

/**
 * Monta a aplicação Fastify com todos os módulos registrados.
 * `deps.io` e `deps.instanceManager` são atribuídos após a criação do
 * servidor HTTP (late binding) — as rotas só os acessam por requisição.
 */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    // pino.Logger é compatível com FastifyBaseLogger em runtime; o cast evita
    // propagar o generic de logger para todos os módulos de rota.
    loggerInstance: deps.logger as unknown as FastifyBaseLogger,
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  });

  await app.register(cors, {
    origin: deps.config.corsOrigins,
    credentials: true,
  });

  await app.register(jwt, { secret: deps.config.JWT_SECRET });

  // Toda rota autenticada revalida a sessão no banco (ver createSessionVerifier).
  app.decorate("verifySession", createSessionVerifier(deps.prisma));

  await app.register(rateLimit, {
    max: 300,
    timeWindow: "1 minute",
  });

  await app.register(multipart, {
    limits: { fileSize: deps.config.MEDIA_MAX_SIZE, files: 1 },
  });

  registerErrorHandler(app);

  app.get("/health", async () => ({ status: "ok" }));

  await app.register(async (instance) => {
    await authRoutes(instance, deps);
    await userRoutes(instance, deps);
    await departmentRoutes(instance, deps);
    await tagRoutes(instance, deps);
    await whatsappInstanceRoutes(instance, deps);
    await conversationRoutes(instance, deps);
    await messageRoutes(instance, deps);
    await callRoutes(instance, deps);
    await quickReplyRoutes(instance, deps);
    await followUpRoutes(instance, deps);
    await scheduledMessageRoutes(instance, deps);
    await attendanceSettingsRoutes(instance, deps);
    await dashboardRoutes(instance, deps);
    await searchRoutes(instance, deps);
    await reportRoutes(instance, deps);
    await auditRoutes(instance, deps);
    await integrationRoutes(instance, deps);
    await financeiroLembreteRoutes(instance, deps);
    await integrationMessageApiRoutes(instance, deps);
    await astracallsWebhookRoutes(instance, deps);
    await permissionRoutes(instance, deps);
    await automationRoutes(instance, deps);
    await broadcastRoutes(instance, deps);
    await aiRoutes(instance, deps);
    await crmRoutes(instance, deps);
    await qualityRoutes(instance, deps);
    await complaintRoutes(instance, deps);
    await organizationRoutes(instance, deps);
    await systemRoutes(instance, deps);
  });

  return app;
}
