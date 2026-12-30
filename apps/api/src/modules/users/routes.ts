import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { USER_ROLES, hasRole } from "@azvchat/shared";
import { authenticate, requireRole } from "../../lib/auth.js";
import { loadPermissions } from "../../lib/permissions.js";
import { AppError, ForbiddenError, NotFoundError } from "../../lib/errors.js";
import { serializeUserDirectory, serializeUserWithAccess } from "../../lib/serialize.js";
import { assertTeamPhoneAvailable, normalizeTeamPhoneInput } from "../../lib/team-phone.js";
import { disconnectUser } from "../../realtime/socket.js";
import type { AppDeps } from "../../types.js";

/** Conexões liberadas. Lista vazia = o usuário não enxerga conversa alguma. */
const instanceIdsSchema = z.array(z.string().uuid()).max(100);
/** Departamentos em que atua. Lista vazia = não enxerga conversa alguma. */
const departmentIdsSchema = z.array(z.string().uuid()).max(100);

const createUserSchema = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email(),
  password: z.string().min(6, "Senha deve ter no mínimo 6 caracteres").max(72),
  role: z.enum(USER_ROLES).default("agent"),
  /** Prefixa as mensagens enviadas com o nome do atendente */
  signMessages: z.boolean().optional(),
  /** WhatsApp pessoal: a IA reconhece a equipe que responde pelo celular */
  whatsappPhone: z.string().max(40).nullable().optional(),
  /** Login que dura dias em vez de horas (`LONG_SESSION_DAYS`) */
  longSession: z.boolean().optional(),
  whatsappInstanceIds: instanceIdsSchema.optional(),
  departmentIds: departmentIdsSchema.optional(),
});

const updateUserSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  email: z.string().email().optional(),
  password: z.string().min(6).max(72).optional(),
  role: z.enum(USER_ROLES).optional(),
  status: z.enum(["active", "inactive"]).optional(),
  signMessages: z.boolean().optional(),
  whatsappPhone: z.string().max(40).nullable().optional(),
  /** Login que dura dias em vez de horas (`LONG_SESSION_DAYS`) */
  longSession: z.boolean().optional(),
  whatsappInstanceIds: instanceIdsSchema.optional(),
  departmentIds: departmentIdsSchema.optional(),
});

export async function userRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  /** Garante que todas as conexões informadas pertencem à organização. */
  async function assertInstancesInOrg(ids: string[], organizationId: string): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const found = await deps.prisma.whatsAppInstance.findMany({
      where: { id: { in: unique }, organizationId },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      throw new AppError("Conexão de WhatsApp inválida", 400, "invalid_instance");
    }
    return unique;
  }

  /** Garante que todos os departamentos informados pertencem à organização. */
  async function assertDepartmentsInOrg(ids: string[], organizationId: string): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const found = await deps.prisma.department.findMany({
      where: { id: { in: unique }, organizationId },
      select: { id: true },
    });
    if (found.length !== unique.length) {
      throw new AppError("Departamento inválido", 400, "invalid_department");
    }
    return unique;
  }

  /**
   * Duas listas na mesma rota, porque servem a duas coisas diferentes.
   *
   * Para o administrador é o cadastro: todo mundo, inclusive inativos, com
   * e-mail, último acesso e o mapa de números e departamentos de cada um.
   *
   * Para supervisor e usuário é só a agenda interna que abastece o seletor
   * de responsável — nome e nada mais, sem inativos (não faz sentido
   * atribuir conversa a quem não entra mais no sistema). Quem atende não
   * precisa saber o e-mail nem o recorte de acesso dos colegas.
   */
  app.get("/users", { preHandler: authenticate }, async (request) => {
    if (!hasRole(request.user.role, "admin")) {
      /**
       * Quem tem a chave `user.deactivate` precisa enxergar TAMBÉM os
       * inativos — senão não teria como reativar ninguém, e todo mundo na
       * lista apareceria como "Ativo".
       *
       * O que ele recebe continua sendo a agenda interna (nome, papel,
       * status, foto): e-mail, último acesso e o mapa de números e
       * departamentos seguem exclusivos do administrador. Poder desativar
       * alguém não é motivo para ver o cadastro de todo mundo — a chave dá
       * uma ação, não um recorte de dados.
       */
      const permissions = await loadPermissions(deps.prisma, request.user);
      const podeDesativar = permissions.can("user.deactivate");
      const directory = await deps.prisma.user.findMany({
        where: {
          organizationId: request.user.organizationId,
          ...(podeDesativar ? {} : { status: "active" }),
        },
        orderBy: { name: "asc" },
      });
      return { users: directory.map(serializeUserDirectory) };
    }
    const users = await deps.prisma.user.findMany({
      where: { organizationId: request.user.organizationId },
      orderBy: { name: "asc" },
      include: {
        whatsappAccess: { select: { whatsappInstanceId: true } },
        departmentAccess: { select: { departmentId: true } },
      },
    });
    return { users: users.map(serializeUserWithAccess) };
  });

  app.post("/users", { preHandler: requireRole("admin") }, async (request, reply) => {
    const body = createUserSchema.parse(request.body);
    const existing = await deps.prisma.user.findUnique({ where: { email: body.email } });
    if (existing) {
      throw new AppError("Já existe um usuário com este e-mail", 409, "email_taken");
    }
    const [instanceIds, departmentIds] = await Promise.all([
      assertInstancesInOrg(body.whatsappInstanceIds ?? [], request.user.organizationId),
      assertDepartmentsInOrg(body.departmentIds ?? [], request.user.organizationId),
    ]);
    const whatsappPhone = normalizeTeamPhoneInput(body.whatsappPhone);
    await assertTeamPhoneAvailable(deps.prisma, request.user.organizationId, whatsappPhone);
    const user = await deps.prisma.user.create({
      data: {
        organizationId: request.user.organizationId,
        name: body.name,
        email: body.email,
        passwordHash: await bcrypt.hash(body.password, 10),
        role: body.role,
        signMessages: body.signMessages ?? false,
        whatsappPhone,
        longSessionSince: body.longSession ? new Date() : null,
        whatsappAccess: {
          create: instanceIds.map((whatsappInstanceId) => ({ whatsappInstanceId })),
        },
        departmentAccess: {
          create: departmentIds.map((departmentId) => ({ departmentId })),
        },
      },
      include: {
        whatsappAccess: { select: { whatsappInstanceId: true } },
        departmentAccess: { select: { departmentId: true } },
      },
    });
    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "user.created",
      entityType: "User",
      entityId: user.id,
      // O papel entra no registro: com quatro papéis, "quem foi criado como
      // Gerente" é pergunta de auditoria, e o registro não a respondia.
      metadata: { role: user.role, ...(user.longSessionSince ? { longSession: true } : {}) },
    });
    return reply.status(201).send({ user: serializeUserWithAccess(user) });
  });

  /**
   * Cadastro de usuário continua sendo do administrador, fixo no código:
   * criar, renomear, trocar e-mail, mudar papel, redefinir senha e mexer no
   * recorte de números e departamentos.
   *
   * A ÚNICA exceção é o campo `status`, que tem chave própria no catálogo
   * (`user.deactivate`, padrão não/não). Ela existe porque desativar quem
   * saiu do escritório é rotina de quem toca a operação no dia a dia, e
   * segurar isso no administrador deixa um ex-funcionário lendo conversa de
   * cliente até alguém com o cargo certo aparecer.
   *
   * A recusa é DE CAMPO, não da rota: sem a chave, ou mandando qualquer
   * outro campo junto, quem não é administrador é recusado — e a chave nunca
   * alcança um administrador, senão um supervisor desligaria a administração
   * inteira até sobrar o último (o único que a trava do último admin barra).
   */
  app.patch("/users/:id", { preHandler: authenticate }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = updateUserSchema.parse(request.body);
    const user = await deps.prisma.user.findFirst({
      where: { id, organizationId: request.user.organizationId },
    });
    if (!user) throw new NotFoundError("Usuário");

    if (request.user.role !== "admin") {
      const permissions = await loadPermissions(deps.prisma, request.user);
      permissions.assert("user.deactivate");
      // Só `status`, e ele obrigatoriamente presente: o corpo é o mesmo
      // schema do cadastro completo, então sem esta conferência bastaria
      // mandar `role: "admin"` junto para virar administrador.
      const outrosCampos = Object.keys(body).filter((campo) => campo !== "status");
      if (body.status === undefined || outrosCampos.length > 0) {
        throw new ForbiddenError(
          "Seu perfil só pode ativar e desativar usuários — o restante do cadastro é do administrador",
        );
      }
      if (user.role === "admin") {
        throw new ForbiddenError("Só um administrador pode desativar outro administrador");
      }
    }

    // Evita que o admin logado se tranque para fora do sistema.
    if (id === request.user.sub) {
      if (body.role && body.role !== user.role) {
        throw new AppError("Você não pode alterar o seu próprio papel", 400, "self_role_change");
      }
      if (body.status && body.status !== user.status) {
        throw new AppError("Você não pode desativar a si mesmo", 400, "self_status_change");
      }
    }

    if (body.email && body.email !== user.email) {
      const emailOwner = await deps.prisma.user.findUnique({ where: { email: body.email } });
      if (emailOwner) {
        throw new AppError("Já existe um usuário com este e-mail", 409, "email_taken");
      }
    }

    const whatsappPhone =
      body.whatsappPhone === undefined ? undefined : normalizeTeamPhoneInput(body.whatsappPhone);
    if (whatsappPhone) {
      await assertTeamPhoneAvailable(deps.prisma, request.user.organizationId, whatsappPhone, id);
    }

    /**
     * Sessão longa: marcar grava a data, desmarcar a apaga. Redefinir a senha
     * de quem a tem ADIANTA a data, e com isso derruba os tokens de 30 dias
     * já emitidos: senha trocada porque vazou não pode deixar o acesso antigo
     * aberto por um mês. Nos demais casos fica como está, senão salvar o
     * cadastro por outro motivo deslogaria a pessoa.
     */
    const longSession = body.longSession ?? user.longSessionSince != null;
    const longSessionSince = !longSession
      ? null
      : user.longSessionSince && !body.password
        ? user.longSessionSince
        : new Date();
    const longSessionChanged = longSession !== (user.longSessionSince != null);
    const longSessionCut =
      user.longSessionSince != null &&
      longSessionSince?.getTime() !== user.longSessionSince.getTime();

    const instanceIds = body.whatsappInstanceIds
      ? await assertInstancesInOrg(body.whatsappInstanceIds, request.user.organizationId)
      : null;
    const departmentIds = body.departmentIds
      ? await assertDepartmentsInOrg(body.departmentIds, request.user.organizationId)
      : null;

    /**
     * A organização nunca pode ficar sem administrador ativo — sem ninguém
     * para criar usuário, liberar número ou reativar quem foi desativado, o
     * conserto só sai no banco.
     *
     * A trava de auto-edição acima já cobre o caso simples (o último admin
     * não se rebaixa nem se desativa). O que sobra é dois administradores
     * se rebaixando um ao outro ao mesmo tempo, e é por isso que a
     * verificação vive dentro da transação, com as linhas travadas.
     */
    const removesAdmin =
      user.role === "admin" &&
      ((body.role != null && body.role !== "admin") || body.status === "inactive");

    const updated = await deps.prisma.$transaction(async (tx) => {
      if (removesAdmin) {
        // Segura os admins ativos até o fim da transação: sem o FOR UPDATE,
        // as duas requisições simultâneas leriam "ainda existe outro" e as
        // duas passariam, zerando a administração.
        await tx.$queryRaw`
          SELECT id FROM users
          WHERE "organizationId" = ${request.user.organizationId}
            AND role::text = 'admin'
            AND status::text = 'active'
          FOR UPDATE`;
        const remaining = await tx.user.count({
          where: {
            organizationId: request.user.organizationId,
            role: "admin",
            status: "active",
            id: { not: id },
          },
        });
        if (remaining === 0) {
          throw new AppError(
            "A organização precisa de pelo menos um administrador ativo",
            400,
            "last_admin",
          );
        }
      }
      if (instanceIds) {
        await tx.userWhatsAppInstance.deleteMany({ where: { userId: id } });
        if (instanceIds.length > 0) {
          await tx.userWhatsAppInstance.createMany({
            data: instanceIds.map((whatsappInstanceId) => ({ userId: id, whatsappInstanceId })),
          });
        }
      }
      if (departmentIds) {
        await tx.userDepartment.deleteMany({ where: { userId: id } });
        if (departmentIds.length > 0) {
          await tx.userDepartment.createMany({
            data: departmentIds.map((departmentId) => ({ userId: id, departmentId })),
          });
        }
      }
      return tx.user.update({
        where: { id },
        data: {
          ...(body.name ? { name: body.name } : {}),
          ...(body.email ? { email: body.email } : {}),
          ...(body.role ? { role: body.role } : {}),
          ...(body.status ? { status: body.status } : {}),
          ...(body.signMessages === undefined ? {} : { signMessages: body.signMessages }),
          ...(whatsappPhone === undefined ? {} : { whatsappPhone }),
          ...(longSessionChanged || longSessionCut ? { longSessionSince } : {}),
          ...(body.password ? { passwordHash: await bcrypt.hash(body.password, 10) } : {}),
        },
        include: {
          whatsappAccess: { select: { whatsappInstanceId: true } },
          departmentAccess: { select: { departmentId: true } },
        },
      });
    });

    /**
     * Mudou papel, status ou o recorte de acesso: as sessões de tempo real
     * abertas ainda estão nas salas antigas, então caem aqui. A API já
     * revalida a cada requisição; o socket revalida ao reconectar. Sessão
     * longa cortada cai pelo mesmo caminho.
     */
    if (
      updated.role !== user.role ||
      updated.status !== user.status ||
      longSessionCut ||
      instanceIds ||
      departmentIds
    ) {
      disconnectUser(deps.io, id);
    }

    deps.audit.record({
      organizationId: request.user.organizationId,
      userId: request.user.sub,
      action: "user.updated",
      entityType: "User",
      entityId: id,
      ...(instanceIds || departmentIds || updated.role !== user.role || updated.whatsappPhone !== user.whatsappPhone || longSessionChanged || longSessionCut
        ? {
            metadata: {
              // O número em si não vai para o registro: é dado pessoal, e o
              // que a auditoria precisa responder é quem mexeu e quando.
              ...(updated.whatsappPhone !== user.whatsappPhone ? { whatsappPhoneChanged: true } : {}),
              // Quem ligou ou desligou o login de 30 dias, e quando os logins
              // longos abertos foram cortados por troca de senha.
              ...(longSessionChanged ? { longSession } : {}),
              ...(longSessionCut && !longSessionChanged ? { longSessionsRevoked: true } : {}),
              // Troca de papel registra o de antes e o de depois: promover a
              // Gerente dá acesso ao Quality, e isso precisa ter autor e data.
              ...(updated.role !== user.role
                ? { previousRole: user.role, role: updated.role }
                : {}),
              ...(instanceIds ? { whatsappInstanceIds: instanceIds } : {}),
              ...(departmentIds ? { departmentIds } : {}),
            },
          }
        : {}),
    });
    return { user: serializeUserWithAccess(updated) };
  });
}
