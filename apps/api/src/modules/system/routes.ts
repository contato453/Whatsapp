import type { FastifyInstance } from "fastify";
import { requireRole } from "../../lib/auth.js";
import { readDiskStatus } from "../../services/disk-watcher.js";
import type { AppDeps } from "../../types.js";

/**
 * Estado do SERVIDOR, para o administrador.
 *
 * `GET /system/disk` mede o disco na hora (é uma chamada de sistema, não varre
 * arquivo) e existe para a faixa de disco cheio aparecer já na carga da tela, e
 * não só quando o vigia (`services/disk-watcher.ts`) emitir a próxima medição.
 * Fixo em `admin`: o número interessa a quem pode agir no servidor, e não é
 * ação do dia a dia que caiba no catálogo de permissões.
 */
export async function systemRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  app.get("/system/disk", { preHandler: requireRole("admin") }, async () => {
    return readDiskStatus(deps.config.mediaDir);
  });
}
