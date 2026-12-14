import { Prisma, type PrismaClient } from "@azvchat/database";

/**
 * Horário da última mensagem RECEBIDA de cada número. É o que a tela de
 * Conexões mostra para a equipe perceber um chip que envia e não recebe —
 * "conectado" sozinho não diz isso. Uma consulta para a página inteira.
 */
export async function lastInboundByInstance(
  prisma: PrismaClient,
  instanceIds: string[],
): Promise<Map<string, Date>> {
  if (instanceIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ id: string; lastInboundAt: Date | null }>>(
    Prisma.sql`
      SELECT c."whatsappInstanceId" AS id, MAX(m."timestamp") AS "lastInboundAt"
      FROM "messages" m
      INNER JOIN "conversations" c ON c.id = m."conversationId"
      WHERE m.direction = 'inbound'::"MessageDirection"
        AND m."deletedAt" IS NULL
        AND c."whatsappInstanceId" IN (${Prisma.join(instanceIds)})
      GROUP BY c."whatsappInstanceId"
    `,
  );
  const map = new Map<string, Date>();
  for (const row of rows) {
    if (row.lastInboundAt) map.set(row.id, new Date(row.lastInboundAt));
  }
  return map;
}
