"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Inbox,
  PhoneCall,
  LayoutDashboard,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Tags,
  Target,
  UserPlus,
  Users,
  Building2,
  BarChart3,
  Bot,
  Workflow,
  Megaphone,
  MessageSquareWarning,
  Zap,
  Lock,
  ChevronDown,
  Gauge,
} from "lucide-react";
import {
  USER_ROLE_LABELS,
  hasRole,
  type PermissionAction,
  type UserRole,
} from "@azvchat/shared";
import { useAuth } from "@/lib/auth-context";
import { useComplaintAccess } from "@/lib/use-complaint-access";
import { useQualityAvailability } from "@/lib/use-quality-availability";
import type { OrganizationFeaturesDto, UserDto } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Spinner, Tooltip } from "@/components/ui";
import { UserAvatar } from "@/components/user-avatar";
import { CallAlerts } from "@/components/call-alerts";
import { CallProvider } from "@/lib/call-context";
import { MessageSound } from "@/components/message-sound";
import { SessionSchedule } from "@/components/session-schedule";
import { UnreadTitle } from "@/components/unread-title";
import { AiBudgetAlert } from "@/components/ai/budget-alert";
import { DiskAlert } from "@/components/system/disk-alert";
import { Logo, LogoMark } from "@/components/logo";
import { NewContactModal } from "@/components/inbox/new-contact-modal";
import { InboxNotice } from "@/components/inbox/inbox-notice";

/**
 * Menu e permissão de tela na mesma tabela. `minRole` espelha exatamente o
 * papel mínimo que a API exige para administrar aquilo, então o item não
 * aparece para quem receberia 403 ao clicar.
 *
 * Vale como conveniência, não como segurança: quem chegar na URL direto
 * cai na tela de acesso restrito abaixo, e a API barra de novo por conta
 * própria — a autorização de verdade é sempre a do servidor.
 */
type AdminModule = "quality" | "complaints";
type AdminModules = Record<AdminModule, boolean>;

interface NavLeaf {
  href: string;
  label: string;
  icon: typeof Inbox;
  /** Papel mínimo — usado só onde a tela é fixa no código (admin). */
  minRole: UserRole;
  /**
   * Chave (ou chaves) do catálogo que a tela exige. Quando existe, é ELA que
   * decide, e não o papel: o item precisa sumir exatamente quando a API
   * recusa, senão desligar a chave produziria um menu que só dá 403. Uma
   * lista é OU entre as chaves — o caso de Inteligência artificial, cuja
   * tela abre com `ai.agent.manage` OU `ai.view_usage` (o mesmo `showAi` do
   * card em Configurações).
   */
  permission?: PermissionAction | PermissionAction[];
  /**
   * Módulo que a tela exige. Chave e módulo são coisas diferentes: a chave diz
   * o que o PERFIL pode fazer, o módulo diz se o recurso existe no escritório.
   * O item só aparece quando os dois concordam.
   */
  feature?: keyof OrganizationFeaturesDto;
  /**
   * Módulo sigiloso cuja existência depende de configuração, e cuja
   * disponibilidade não pode viajar na sessão de todo mundo.
   *
   * O Quality é o caso: ele depende da IA configurada, e um `features.quality`
   * em `/auth/me` contaria ao atendente que existe um módulo que avalia o
   * atendimento dele — exatamente o que o sigilo do módulo proíbe. Por isso a
   * resposta vem de uma rota do próprio módulo (`useQualityAvailability`), que
   * só é consultada por quem tem a chave `quality.use`, e chega aqui como
   * booleano já resolvido.
   *
   * As Reclamações seguem o mesmo caminho por outro motivo: quem as vê é uma
   * lista de PESSOAS, e papel ou chave não respondem isso.
   */
  adminModule?: AdminModule;
  /**
   * Telas ABAIXO deste caminho continuam exclusivas do administrador, mesmo
   * que a lista esteja liberada por chave. É o caso de /users: quem tem
   * `user.deactivate` abre a lista e desativa alguém, mas /users/new e
   * /users/:id são o cadastro inteiro, que segue fixo em admin.
   */
  adminOnlySubRoutes?: boolean;
}

/**
 * Uma ÁREA com mais de uma tela — hoje só "Automações": o construtor de
 * fluxos e o Follow-up Automático nasceram em PRs separados e cada um
 * chegou com o próprio item solto na barra, os dois com o mesmo ícone.
 * "Inteligência artificial" entrou depois como ATALHO — a tela continua
 * sendo `/settings/ai`, a mesma que o card de Configurações já abre (mesmo
 * padrão de "Configurações de Atendimento" dentro do construtor de fluxos,
 * seção 18 do CLAUDE.md: link para uma tela que já existe, não uma cópia
 * dela). O grupo não tem `href` nem `permission` próprios — não é uma tela,
 * é só o rótulo que abre/fecha os filhos; quem decide o que aparece
 * continua sendo a permissão de CADA filho.
 */
interface NavGroup {
  label: string;
  icon: typeof Inbox;
  children: NavLeaf[];
}

/**
 * Não é uma tela: abre o modal de conversa nova. Fica no meio do menu
 * porque é o que a equipe procura ao lado de Conversas, e não uma rota
 * — uma URL só para o modal perderia o lugar de onde a pessoa estava.
 */
interface NavAction {
  kind: "action";
  action: "new-contact";
  label: string;
  icon: typeof Inbox;
}

type NavEntry = NavLeaf | NavGroup | NavAction;

function isNavGroup(item: NavEntry): item is NavGroup {
  return "children" in item;
}

function isNavAction(item: NavEntry): item is NavAction {
  return "kind" in item && item.kind === "action";
}

/** Todas as telas navegáveis, grupo ou não — o que `pathAllowed`/`current` precisam. */
function flattenNav(nav: NavEntry[]): NavLeaf[] {
  return nav.flatMap((item) => {
    if (isNavAction(item)) return [];
    return isNavGroup(item) ? item.children : [item];
  });
}

/**
 * O item cujo caminho casa com a URL, preferindo o MAIS LONGO. Itens que são
 * prefixo uns dos outros (/automations e /automations/broadcasts) casariam
 * os dois, e o primeiro da lista venceria por acaso.
 */
function mostSpecificNavItem(items: NavLeaf[], pathname: string): NavLeaf | undefined {
  let best: NavLeaf | undefined;
  for (const item of items) {
    if (pathname !== item.href && !pathname.startsWith(`${item.href}/`)) continue;
    if (!best || item.href.length > best.href.length) best = item;
  }
  return best;
}

const NAV: NavEntry[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, minRole: "agent" },
  // Os rótulos falam a língua da equipe; as rotas continuam /inbox e
  // /whatsapp — mudá-las quebraria favoritos e os links dos cards do
  // dashboard sem ganho nenhum.
  { href: "/inbox", label: "Conversas", icon: Inbox, minRole: "agent" },
  // Todos os perfis iniciam conversa com um número que ainda não escreveu.
  // Verde de propósito: no meio da barra escura, tem de ser achado sem ler
  // item por item. Não é rota — o clique abre o modal.
  { kind: "action", action: "new-contact", label: "Novo contato", icon: UserPlus },
  // Registro de todas as chamadas (com gravação). Aparece por chave: quem não
  // pode ver o registro não vê o menu (esconder e recusar andam juntos).
  { href: "/calls", label: "Ligações", icon: PhoneCall, minRole: "agent", permission: "call.view" },
  {
    href: "/whatsapp",
    label: "Conexões",
    icon: Smartphone,
    minRole: "supervisor",
    permission: "whatsapp_instance.manage",
  },
  {
    href: "/users",
    label: "Usuários",
    icon: Users,
    minRole: "admin",
    permission: "user.deactivate",
    adminOnlySubRoutes: true,
  },
  {
    href: "/departments",
    label: "Departamentos",
    icon: Building2,
    minRole: "supervisor",
    permission: "department.manage",
  },
  // CRM: um item só na barra, e as telas de dentro (Kanban, Oportunidades,
  // Atividades, Funis, Relatórios, Configurações) se dividem no topo da
  // própria área — a barra lateral não tem submenu, e criar um por causa de
  // uma área mudaria a navegação do sistema inteiro.
  {
    href: "/crm",
    label: "CRM",
    icon: Target,
    minRole: "agent",
    permission: "crm.view",
    // Desligado em Configurações, o item some para todo mundo — inclusive
    // para o admin, que é quem desligou.
    feature: "crm",
  },
  {
    href: "/reports",
    label: "Relatórios",
    icon: BarChart3,
    minRole: "supervisor",
    permission: "reports.view",
  },
  {
    label: "Automações",
    icon: Workflow,
    children: [
      {
        href: "/automations",
        label: "Fluxos",
        icon: Workflow,
        minRole: "supervisor",
        permission: "automation.manage",
      },
      {
        href: "/automations/follow-up",
        label: "Follow-up Automático",
        icon: Workflow,
        minRole: "supervisor",
        permission: "follow_up.manage",
      },
      // Disparos em massa: Campanhas, Audiências e Descadastros ficam
      // divididos no topo da própria área (ver `BroadcastTabs`).
      {
        href: "/automations/broadcasts",
        label: "Disparos em massa",
        icon: Megaphone,
        minRole: "supervisor",
        permission: "broadcast.view",
      },
      {
        href: "/settings/ai",
        label: "Inteligência artificial",
        icon: Bot,
        minRole: "supervisor",
        permission: ["ai.agent.manage", "ai.view_usage", "ai.knowledge.manage"],
      },
    ],
  },
  {
    href: "/tags",
    label: "Etiquetas",
    icon: Tags,
    minRole: "supervisor",
    permission: "tag.manage",
  },
  { href: "/quick-replies", label: "Respostas rápidas", icon: Zap, minRole: "agent" },
  // Fica fora de Configurações de propósito: aquilo é escopo pessoal (perfil
  // e senha) e isto é regra do escritório inteiro.
  {
    href: "/attendance-settings",
    label: "Parâmetros",
    icon: SlidersHorizontal,
    minRole: "supervisor",
    permission: "attendance_settings.manage",
  },
  // Só admin abre e só admin grava, sem chave: uma chave "editar permissões"
  // deixaria um supervisor se promover sozinho, e o menu inteiro deixaria de
  // valer alguma coisa.
  // Quality: avaliação do atendimento pela IA. Era fixo em admin; com o papel
  // Gerente virou a chave `quality.use` (padrão: Gerente sim, Supervisor e
  // Usuário não). A MESMA chave esconde o menu aqui e recusa a rota lá, com
  // 404 para não confirmar que o módulo existe.
  {
    href: "/quality",
    label: "Quality",
    icon: Gauge,
    minRole: "manager",
    permission: "quality.use",
    adminModule: "quality",
  },
  // Reclamações achadas pelo agente revisor. Só aparece para quem está na
  // lista do módulo; a API responde 404 para os demais.
  {
    href: "/complaints",
    label: "Reclamações",
    icon: MessageSquareWarning,
    minRole: "supervisor",
    adminModule: "complaints",
  },
  { href: "/permissions", label: "Permissões", icon: ShieldCheck, minRole: "admin" },
  { href: "/settings", label: "Configurações", icon: Settings, minRole: "agent" },
];

/** Uma tela do menu está liberada para esta sessão? */
function navAllowed(
  item: NavLeaf,
  role: UserRole,
  can: (action: PermissionAction) => boolean,
  hasFeature: (feature: keyof OrganizationFeaturesDto) => boolean,
  modules: AdminModules,
): boolean {
  // Módulo desligado fecha a tela para todo mundo, antes de olhar a chave:
  // administrador também não vê o menu do que o escritório desligou.
  if (item.feature && !hasFeature(item.feature)) return false;
  if (item.adminModule && !modules[item.adminModule]) return false;
  // Admin passa em qualquer chave, então `can` já o cobre nos dois ramos.
  if (!item.permission) return hasRole(role, item.minRole);
  const permissions = Array.isArray(item.permission) ? item.permission : [item.permission];
  return permissions.some((permission) => can(permission));
}

/**
 * O caminho atual está liberado? Igual ao menu, mais a exceção das telas
 * filhas de cadastro: entrar em /users/:id pela URL não pode contornar o
 * `requireRole("admin")` que a API aplica lá.
 */
function pathAllowed(
  item: NavLeaf,
  pathname: string,
  role: UserRole,
  can: (action: PermissionAction) => boolean,
  hasFeature: (feature: keyof OrganizationFeaturesDto) => boolean,
  modules: AdminModules,
): boolean {
  if (!navAllowed(item, role, can, hasFeature, modules)) return false;
  if (item.adminOnlySubRoutes && pathname !== item.href) return hasRole(role, "admin");
  return true;
}

/**
 * Preferência de barra recolhida. Mesmo prefixo do token (`zapdesk.`) para
 * o storage do produto continuar reconhecível numa olhada. É preferência de
 * apresentação de um navegador, não dado de cadastro: não vira coluna em
 * `User` nem rota na API.
 */
const SIDEBAR_STORAGE_KEY = "zapdesk.sidebar-collapsed";

/**
 * Atravessar a tela com o mouse não pode abrir a barra: o atraso de entrada
 * exige intenção. O de saída é maior porque sair um pixel sem querer (indo
 * do menu para a lista de conversas) não deveria fechar na cara da pessoa.
 */
const HOVER_OPEN_DELAY_MS = 150;
const HOVER_CLOSE_DELAY_MS = 250;

/** Largura de hoje da barra expandida — a recolhida cabe só o ícone. */
const EXPANDED_WIDTH = "w-56";
const COLLAPSED_WIDTH = "w-16";

function readCollapsedPreference(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    // Storage bloqueado (aba privada) ou valor estranho: vale o padrão de
    // hoje, barra expandida. Preferência de menu nunca derruba a tela.
    return false;
  }
}

function writeCollapsedPreference(collapsed: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Sem storage a escolha só vale para esta aba — segue o jogo.
  }
}

function Sidebar({
  user,
  logout,
  can,
  hasFeature,
  modules,
  onNewContact,
  newContactOpen,
}: {
  user: UserDto;
  logout: () => void;
  can: (action: PermissionAction) => boolean;
  hasFeature: (feature: keyof OrganizationFeaturesDto) => boolean;
  modules: AdminModules;
  onNewContact: () => void;
  newContactOpen: boolean;
}) {
  const pathname = usePathname();
  // Começa expandida: é o estado de hoje e o que o servidor renderiza. A
  // preferência salva entra no efeito, depois da hidratação, para o HTML do
  // servidor e o do cliente não divergirem.
  const [collapsed, setCollapsed] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Grupo aberto/fechado (ex.: "Automações"), por rótulo. Não é preferência
  // de navegador como o recolher da barra inteira — reabrir sozinho quando
  // a página atual é de um filho já cobre o caso comum, e persistir uma
  // escolha de UM grupo hoje seria infraestrutura para uma área só.
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCollapsed(readCollapsedPreference());
    setHydrated(true);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // Entrar e sair rápido não pode piscar nem deixar a barra presa aberta:
  // todo agendamento cancela o anterior.
  const schedule = useCallback(
    (open: boolean, delay: number) => {
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setHoverOpen(open);
      }, delay);
    },
    [clearTimer],
  );

  useEffect(() => clearTimer, [clearTimer]);

  const expanded = !collapsed || hoverOpen;
  // Só a expansão temporária flutua. Assim a Inbox (três colunas, onde a
  // equipe passa o dia) não se mexe nem remonta a cada passada de mouse;
  // já o botão altera a largura de verdade e empurra o conteúdo, como hoje.
  const overlay = collapsed && hoverOpen;
  const transition = hydrated
    ? "transition-[width] duration-200 ease-out motion-reduce:transition-none"
    : "";

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsedPreference(next);
    // Alternar pelo botão zera o hover pendente: sem isso a barra recolhida
    // reabriria sozinha por causa do mouse parado sobre ela.
    clearTimer();
    setHoverOpen(false);
  };

  // Grupo sobrevive ao filtro só com os filhos que a sessão enxerga — grupo
  // sem nenhum filho liberado simplesmente some, como qualquer item solto.
  const items = NAV.map((item): NavEntry | null => {
    if (isNavAction(item)) return item;
    if (isNavGroup(item)) {
      const children = item.children.filter((child) =>
        navAllowed(child, user.role, can, hasFeature, modules),
      );
      return children.length > 0 ? { ...item, children } : null;
    }
    return navAllowed(item, user.role, can, hasFeature, modules) ? item : null;
  }).filter((item): item is NavEntry => item !== null);

  return (
    <div
      // `print:hidden`: a barra lateral não entra em papel nenhum. É o que
      // permite a qualquer tela do sistema virar PDF pelo próprio navegador,
      // sem biblioteca de geração de PDF no projeto.
      className={cn(
        "relative shrink-0 print:hidden",
        transition,
        collapsed ? COLLAPSED_WIDTH : EXPANDED_WIDTH,
      )}
      onMouseEnter={() => {
        if (collapsed) schedule(true, HOVER_OPEN_DELAY_MS);
      }}
      onMouseLeave={() => schedule(false, HOVER_CLOSE_DELAY_MS)}
      // Foco dentro da barra conta como hover, senão navegar por Tab levaria
      // a itens invisíveis. Aqui abre na hora: teclado não tem "passar por
      // cima sem querer", o atraso só atrapalharia.
      onFocus={() => {
        if (collapsed) {
          clearTimer();
          setHoverOpen(true);
        }
      }}
      onBlur={() => schedule(false, HOVER_CLOSE_DELAY_MS)}
    >
      <aside
        className={cn(
          "absolute inset-y-0 left-0 flex flex-col border-r border-slate-800 bg-slate-900",
          transition,
          expanded ? EXPANDED_WIDTH : COLLAPSED_WIDTH,
          overlay && "z-30 shadow-2xl shadow-slate-950/50",
        )}
      >
        <div className={cn("px-2 py-5", expanded && "px-4")}>
          <div className={cn("flex items-center gap-2", expanded ? "justify-between" : "flex-col gap-3")}>
            {/* Sidebar é fundo escuro: marca na versão branca. Recolhida
                sobra só o símbolo — o logotipo não caberia. */}
            {expanded ? <Logo tone="dark" /> : <LogoMark tone="dark" className="h-8 w-8" />}
            <Tooltip label={collapsed ? "Expandir barra lateral" : "Recolher barra lateral"}>
              <button
                type="button"
                onClick={toggle}
                aria-label={collapsed ? "Expandir barra lateral" : "Recolher barra lateral"}
                aria-expanded={!collapsed}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              >
                {collapsed ? (
                  <PanelLeftOpen className="h-4 w-4" />
                ) : (
                  <PanelLeftClose className="h-4 w-4" />
                )}
              </button>
            </Tooltip>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 px-2">
          {items.map((item) => {
            if (isNavAction(item)) {
              // Fundo brand-600 (6,61:1 com branco), não o verde de estado
              // nem o 500 da marca: no menu escuro o item precisa parecer um
              // botão, e o 500 com branco reprova.
              const button = (
                <button
                  type="button"
                  onClick={onNewContact}
                  aria-haspopup="dialog"
                  aria-expanded={newContactOpen}
                  aria-label={expanded ? undefined : item.label}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg py-2 text-sm font-medium text-white transition-colors",
                    expanded ? "px-3" : "justify-center px-0",
                    "bg-brand-600 hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400",
                    newContactOpen && "ring-2 ring-brand-400",
                  )}
                >
                  <item.icon className="h-4 w-4 shrink-0" />
                  {expanded && <span className="truncate">{item.label}</span>}
                </button>
              );
              return expanded ? (
                <div key={item.action}>{button}</div>
              ) : (
                <Tooltip key={item.action} label={item.label}>
                  {button}
                </Tooltip>
              );
            }

            if (isNavGroup(item)) {
              const hasActiveChild = item.children.some(
                (child) => pathname === child.href || pathname.startsWith(`${child.href}/`),
              );
              // Sem escolha manual nesta sessão, abre sozinho quando a
              // página atual é de um filho — senão quem chega em
              // /automations/follow-up pela URL veria o grupo fechado
              // escondendo a própria tela ativa.
              const open = openGroups[item.label] ?? hasActiveChild;
              return (
                <div key={item.label}>
                  {expanded ? (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenGroups((prev) => ({ ...prev, [item.label]: !open }))
                      }
                      aria-expanded={open}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                        "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200",
                      )}
                    >
                      <item.icon className="h-4 w-4 shrink-0" />
                      <span className="flex-1 truncate text-left">{item.label}</span>
                      <ChevronDown
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 transition-transform",
                          open && "rotate-180",
                        )}
                      />
                    </button>
                  ) : (
                    // Recolhida, o grupo vira um ícone só, como qualquer
                    // item — o hover já expande a barra inteira e revela
                    // os filhos; o clique direto (antes do hover abrir) vai
                    // para o primeiro filho, para o ícone nunca ser um
                    // beco sem saída.
                    <Tooltip label={item.label}>
                      <Link
                        href={item.children[0].href}
                        aria-label={item.label}
                        className={cn(
                          "flex w-full items-center justify-center rounded-lg px-0 py-2 text-sm font-medium transition-colors",
                          hasActiveChild
                            ? "bg-slate-800 text-white"
                            : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200",
                        )}
                      >
                        <item.icon className="h-4 w-4 shrink-0" />
                      </Link>
                    </Tooltip>
                  )}
                  {expanded && open && (
                    <div className="ml-4 mt-0.5 space-y-0.5 border-l border-slate-800 pl-2.5">
                      {item.children.map((child) => {
                        // Só o filho de caminho MAIS LONGO acende: "Fluxos"
                        // (/automations) também casaria com
                        // /automations/broadcasts e as duas linhas ficariam
                        // destacadas juntas.
                        const active = mostSpecificNavItem(item.children, pathname) === child;
                        return (
                          <Link
                            key={child.href}
                            href={child.href}
                            aria-current={active ? "page" : undefined}
                            className={cn(
                              "block truncate rounded-lg px-3 py-1.5 text-sm font-medium transition-colors",
                              active
                                ? "bg-slate-800 text-white"
                                : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200",
                            )}
                          >
                            {child.label}
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
            const link = (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                // Recolhida o rótulo some, então o nome acessível vem do
                // `aria-label` — mesmo texto do NAV, nunca outro escrito aqui.
                aria-label={expanded ? undefined : item.label}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-lg py-2 text-sm font-medium transition-colors",
                  expanded ? "px-3" : "justify-center px-0",
                  active
                    ? "bg-slate-800 text-white"
                    : "text-slate-400 hover:bg-slate-800/60 hover:text-slate-200",
                )}
              >
                <item.icon className="h-4 w-4 shrink-0" />
                {expanded && <span className="truncate">{item.label}</span>}
              </Link>
            );
            // Expandida o rótulo já está na tela: dica de texto ali seria
            // repetição.
            return expanded ? (
              link
            ) : (
              <Tooltip key={item.href} label={item.label}>
                {link}
              </Tooltip>
            );
          })}
        </nav>
        <div className={cn("border-t border-slate-800 p-3", !expanded && "px-2")}>
          <div className={cn("flex items-center gap-2.5", !expanded && "flex-col gap-2")}>
            {expanded ? (
              <UserAvatar userId={user.id} name={user.name} hasAvatar={user.hasAvatar} size="sm" />
            ) : (
              <Tooltip
                label={
                  <span className="block">
                    {user.name}
                    <span className="block text-slate-300">{USER_ROLE_LABELS[user.role]}</span>
                  </span>
                }
              >
                <UserAvatar userId={user.id} name={user.name} hasAvatar={user.hasAvatar} size="sm" />
              </Tooltip>
            )}
            {expanded && (
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-white">{user.name}</p>
                <p className="truncate text-[11px] text-slate-400">{USER_ROLE_LABELS[user.role]}</p>
              </div>
            )}
            <Tooltip label="Sair">
              <button
                type="button"
                onClick={logout}
                aria-label="Sair"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
        </div>
      </aside>
    </div>
  );
}

/**
 * A tela fechada. O texto muda conforme o MOTIVO, porque os dois são
 * diferentes para quem lê: "você não pode entrar aqui" manda falar com o
 * administrador; "este módulo está desligado" é uma decisão do escritório que
 * o administrador desfaz em Configurações. Um texto só faria a equipe pedir
 * acesso a quem já tem acesso.
 */
function AccessDenied({ moduleOff }: { moduleOff?: boolean }) {
  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-slate-100">
          <Lock className="h-5 w-5 text-slate-400" />
        </div>
        <h1 className="text-base font-semibold text-slate-900">
          {moduleOff ? "Módulo desativado" : "Acesso restrito"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {moduleOff
            ? "Este módulo está desligado para o escritório. Um administrador pode religá-lo em Configurações — nada foi apagado."
            : "Esta área é de administração. Fale com um administrador do sistema se você precisa acessá-la."}
        </p>
      </div>
    </div>
  );
}

export default function AppLayout({ children }: { children: ReactNode }) {
  const { user, loading, logout, can, hasFeature } = useAuth();
  // Quality depende da IA configurada, e a resposta vem de uma rota de admin —
  // ver o comentário de `adminModule` em `NavLeaf`.
  const { enabled: qualityEnabled, loading: qualityLoading } = useQualityAvailability();
  const { access: complaintAccess, loading: complaintLoading } = useComplaintAccess();
  const modules: AdminModules = { quality: qualityEnabled, complaints: complaintAccess !== null };
  const modulesLoading: AdminModules = { quality: qualityLoading, complaints: complaintLoading };
  const router = useRouter();
  const pathname = usePathname();
  const [newContactOpen, setNewContactOpen] = useState(false);
  // Conversa embutida no painel do card do CRM (`/inbox/<id>?embed=crm`): a
  // página de fora já tem o menu, o som, o aviso de chamada e o de fim de
  // expediente — repetidos aqui dentro tocariam duas vezes. Lido da URL na
  // montagem (e não com `useSearchParams`) para não exigir Suspense no layout
  // inteiro; não muda depois, porque o painel troca o endereço do quadro.
  const [embedded] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("embed") === "crm",
  );

  useEffect(() => {
    if (!loading && !user) {
      router.replace("/login");
    }
  }, [loading, user, router]);

  if (loading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner className="h-8 w-8" />
      </div>
    );
  }

  // A tela atual pode não estar no menu (ex.: /users/new): a permissão é a
  // do item cujo caminho a URL começa, e caminho desconhecido fica liberado.
  // `flattenNav` acha tanto os itens soltos quanto os de dentro de um grupo.
  // Vence o caminho MAIS LONGO: /automations/broadcasts casa também com
  // "Fluxos" (/automations), e a permissão que vale é a dos Disparos.
  const current = mostSpecificNavItem(flattenNav(NAV), pathname);
  // Enquanto a disponibilidade do módulo ainda está carregando, a tela dele
  // espera em vez de mostrar "acesso restrito" e piscar: negar antes da
  // resposta faria o administrador ver a recusa no primeiro segundo de cada F5.
  const aguardandoModulo = Boolean(current?.adminModule && modulesLoading[current.adminModule]);
  const allowed =
    !current ||
    aguardandoModulo ||
    pathAllowed(current, pathname, user.role, can, hasFeature, modules);
  // Bloqueio por módulo desligado tem texto próprio (ver AccessDenied).
  const moduleOff = Boolean(current?.feature && !hasFeature(current.feature));

  if (embedded) {
    return (
      <CallProvider>
        <main className="h-screen overflow-hidden bg-slate-50">
          {allowed ? children : <AccessDenied moduleOff={moduleOff} />}
        </main>
      </CallProvider>
    );
  }

  return (
    <CallProvider>
    <div className="flex h-screen overflow-hidden bg-slate-50 print:block print:h-auto print:overflow-visible">
      <Sidebar
        user={user}
        logout={logout}
        can={can}
        hasFeature={hasFeature}
        modules={modules}
        newContactOpen={newContactOpen}
        onNewContact={() => setNewContactOpen(true)}
      />
      <main className="min-w-0 flex-1 overflow-hidden print:overflow-visible">
        {aguardandoModulo ? (
          <div className="flex h-full items-center justify-center">
            <Spinner className="h-8 w-8" />
          </div>
        ) : allowed ? (
          children
        ) : (
          <AccessDenied moduleOff={moduleOff} />
        )}
      </main>
      {/* Chamada tocando: aviso em qualquer tela do sistema. */}
      <CallAlerts />
      {/* Som de mensagem recebida: vale em qualquer tela, não só na Inbox. */}
      <MessageSound />
      {/* Título da aba piscando: alcança quem está com o som desligado. */}
      <UnreadTitle />
      {/* Aviso de fechamento do horário de uso, e saída quando ele chega. */}
      <SessionSchedule />
      {/* Orçamento de IA cruzou um degrau: só o admin recebe. */}
      <AiBudgetAlert />
      {/* Disco do servidor acima de 90%: só o admin recebe. */}
      <DiskAlert />
      <NewContactModal open={newContactOpen} onClose={() => setNewContactOpen(false)} />
      <InboxNotice />
    </div>
    </CallProvider>
  );
}
