import type { PrismaClient } from "@azvchat/database";
import { COMPLAINT_AREAS, hasRole, type ComplaintAccessDto, type ComplaintArea, type ComplaintExposureDto, type UserRole } from "@azvchat/shared";
import { conversationAssigneeWhere } from "../access.js";

/**
 * QUEM VÊ AS RECLAMAÇÕES, por pessoa e por área.
 *
 * EXCEÇÃO DELIBERADA à regra de que ação nunca amplia alcance: a lista mostra
 * o trecho de uma conversa que a pessoa talvez não enxergue na Inbox. É decisão
 * do escritório, pessoa a pessoa, e só o administrador edita a lista. O link
 * para a conversa continua passando por `access.ts`: quem não a alcança não a
 * abre por aqui.
 */
export function asAreas(values: readonly string[] | null | undefined): ComplaintArea[] {
  return COMPLAINT_AREAS.filter((area) => values?.includes(area));
}

/**
 * Quem PODE estar na lista: supervisor para cima. O papel é conferido também na
 * leitura, porque a pessoa pode ser rebaixada depois de entrar na lista, e o
 * atendente não pode ver a reclamação sobre o próprio atendimento.
 */
export function canViewComplaints(role: UserRole): boolean {
  return hasRole(role, "supervisor");
}

export async function loadComplaintAccess(
  prisma: PrismaClient,
  user: { sub: string; organizationId: string; role: UserRole },
): Promise<ComplaintAccessDto> {
  if (user.role === "admin") {
    return { areas: [...COMPLAINT_AREAS], reviewAreas: [...COMPLAINT_AREAS], canConfigure: true };
  }
  if (!canViewComplaints(user.role)) return { areas: [], reviewAreas: [], canConfigure: false };
  const viewer = await prisma.complaintViewer.findFirst({
    where: { userId: user.sub, settings: { organizationId: user.organizationId } },
  });
  const areas = asAreas(viewer?.areas);
  // Conferir exige ver: área de conferência fora das visíveis não conta.
  return { areas, reviewAreas: asAreas(viewer?.reviewAreas).filter((area) => areas.includes(area)), canConfigure: false };
}

/**
 * Quem lê o grupo de destino DENTRO do AZVCHAT sem estar na lista da área.
 *
 * A mensagem enviada fica gravada na conversa do grupo, e o AZVCHAT a mostra a
 * quem tem aquele número, esteja ou não no grupo do WhatsApp. E o MESMO grupo
 * pode estar em outro número do escritório, que recebe a mensagem também: por
 * isso a conta passa por todas as cópias do grupo, e não só pela escolhida.
 *
 * `blocked` são as pessoas da lista que NÃO podem ver esta área (a gerente que
 * vê só a CS): para elas a exposição não é aviso, é recusa.
 */
export async function reportExposure(
  prisma: PrismaClient,
  organizationId: string,
  area: ComplaintArea,
  conversationId: string,
  viewers: ReadonlyArray<{ userId: string; areas: readonly string[] }>,
): Promise<ComplaintExposureDto> {
  const target = await prisma.conversation.findFirst({
    where: { id: conversationId, organizationId },
    select: { externalChatId: true },
  });
  if (!target) return { area, names: [], blocked: [] };
  const copies = await prisma.conversation.findMany({
    where: { organizationId, externalChatId: target.externalChatId },
    select: { whatsappInstanceId: true, departmentId: true },
  });
  const readers = new Map<string, string>();
  for (const copy of copies) {
    const users = await prisma.user.findMany({
      where: { AND: [conversationAssigneeWhere(organizationId, copy), { role: { not: "admin" } }] },
      select: { id: true, name: true },
    });
    for (const user of users) readers.set(user.id, user.name);
  }
  const byUser = new Map(viewers.map((viewer) => [viewer.userId, viewer.areas]));
  const outside = [...readers].filter(([id]) => !byUser.get(id)?.includes(area));
  return {
    area,
    names: outside.map(([, name]) => name).sort((a, b) => a.localeCompare(b, "pt-BR")),
    blocked: outside.filter(([id]) => (byUser.get(id)?.length ?? 0) > 0).map(([, name]) => name),
  };
}
