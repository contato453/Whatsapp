import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import {
  AzevedoOsError,
  createAzevedoOsClient,
  normalizeCompany,
  withAdminDetails,
  type AzevedoOsClientOptions,
} from "../src/services/azevedo-os-client.js";
import { AppError } from "../src/lib/errors.js";

/**
 * O que estes testes fixam:
 *
 * 1. o token sai no cabeçalho e em lugar nenhum mais — nem em erro, nem no
 *    objeto devolvido ao resto do sistema;
 * 2. toda falha do Azevedo-OS (401, 404, 500, timeout, resposta estranha)
 *    vira `AzevedoOsError`, que a rota transforma em erro do card. Nada
 *    disso pode escapar como exceção crua e derrubar a requisição da Inbox;
 * 3. o contrato é lido com tolerância: campo ausente vira `null`, e o card
 *    esconde o item em vez de quebrar.
 */

const TOKEN = "token-secreto-do-azevedo-os";
const BASE = "https://azevedo-os.exemplo/integracao";

function silentLogger(): Logger {
  return { warn: vi.fn(), info: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger;
}

function build(
  fetchImpl: typeof fetch,
  overrides: Partial<AzevedoOsClientOptions> = {},
) {
  return createAzevedoOsClient({
    baseUrl: BASE,
    token: TOKEN,
    timeoutMs: 5000,
    logger: silentLogger(),
    fetchImpl,
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const EMPRESA = {
  id: "11111111-1111-4111-8111-111111111111",
  companyNumber: "000123",
  legalName: "Azevedo Comércio Ltda",
  tradeName: "Azevedo Comércio",
  cnpj: "00.000.000/0001-00",
  status: "active",
  taxRegime: "Imune/Isenta",
  payrollInfo: "Só Pró-labore",
  contacts: [{ name: "Lincoln Azevedo", type: "Sócio", phone: null, email: null }],
};

describe("client do Azevedo-OS — autenticação servidor-a-servidor", () => {
  it("manda o token como Bearer e não o repete em nenhum outro lugar", async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(EMPRESA));
    const client = build(fetchSpy as unknown as typeof fetch);

    const company = await client.getCompany(EMPRESA.id);

    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/companies/${EMPRESA.id}`);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    // O DTO que segue para a rota (e daí para o navegador) não carrega segredo.
    expect(JSON.stringify(company)).not.toContain(TOKEN);
  });

  it("sem URL ou sem token a integração fica desligada e nem tenta a chamada", async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(EMPRESA));
    const semToken = build(fetchSpy as unknown as typeof fetch, { token: null });

    expect(semToken.enabled).toBe(false);
    await expect(semToken.getCompany(EMPRESA.id)).rejects.toMatchObject({
      failure: "disabled",
      statusCode: 503,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  /**
   * `missingVars` alimenta três lugares: o aviso do boot, a mensagem do card
   * para quem administra e a verificação de saúde. Nunca o valor — só o
   * nome, e só das que de fato faltam.
   */
  it("`missingVars` nomeia só o que falta, nunca o que está presente", () => {
    const semNada = build((async () => jsonResponse({})) as unknown as typeof fetch, {
      baseUrl: null,
      token: null,
    });
    expect(semNada.missingVars).toEqual(["AZEVEDO_OS_API_URL", "AZEVEDO_OS_API_TOKEN"]);

    const sóSemToken = build((async () => jsonResponse({})) as unknown as typeof fetch, {
      token: null,
    });
    expect(sóSemToken.missingVars).toEqual(["AZEVEDO_OS_API_TOKEN"]);

    const ligado = build((async () => jsonResponse({})) as unknown as typeof fetch);
    expect(ligado.missingVars).toEqual([]);
  });

  it("`lastSuccessAt` começa nulo e só avança em consulta que de fato funcionou", async () => {
    const client = build((async () => jsonResponse(EMPRESA)) as unknown as typeof fetch);
    expect(client.lastSuccessAt).toBeNull();

    await client.getCompany(EMPRESA.id);
    const primeira = client.lastSuccessAt;
    expect(primeira).toBeInstanceOf(Date);

    // Resposta que falha na validação não é sucesso — não deve mexer na marca.
    const comFalha = build((async () => jsonResponse({ sem: "id" })) as unknown as typeof fetch);
    await comFalha.getCompany("x").catch(() => undefined);
    expect(comFalha.lastSuccessAt).toBeNull();
  });
});

describe("client do Azevedo-OS — mensagem de admin quando falta configuração", () => {
  it("integração desligada + admin soma o nome das variáveis, sem tocar em outro erro", () => {
    const desligada = new AzevedoOsError("disabled");
    const withDetails = (() => {
      try {
        withAdminDetails(desligada, true, ["AZEVEDO_OS_API_URL", "AZEVEDO_OS_API_TOKEN"]);
      } catch (err) {
        return err;
      }
    })();
    expect(withDetails).toBeInstanceOf(AppError);
    expect(withDetails).toMatchObject({
      statusCode: 503,
      code: "azevedo_os_disabled",
      details: { missingVars: ["AZEVEDO_OS_API_URL", "AZEVEDO_OS_API_TOKEN"] },
    });
  });

  it("quem não é admin recebe o erro original, sem `details`", () => {
    const desligada = new AzevedoOsError("disabled");
    const semDetails = (() => {
      try {
        withAdminDetails(desligada, false, ["AZEVEDO_OS_API_URL"]);
      } catch (err) {
        return err;
      }
    })();
    expect(semDetails).toBe(desligada);
  });

  it("erro que não é 'disabled' (ex.: portal fora do ar) passa direto, mesmo para admin", () => {
    const timeout = new AzevedoOsError("timeout");
    const passou = (() => {
      try {
        withAdminDetails(timeout, true, ["AZEVEDO_OS_API_URL"]);
      } catch (err) {
        return err;
      }
    })();
    expect(passou).toBe(timeout);
  });
});

describe("client do Azevedo-OS — falhas nunca derrubam a Inbox", () => {
  const casos: Array<[number, string, number]> = [
    [401, "unauthorized", 502],
    [403, "unauthorized", 502],
    [404, "not_found", 404],
    [500, "unavailable", 502],
  ];

  for (const [status, failure, esperado] of casos) {
    it(`${status} do Azevedo-OS vira ${failure} (HTTP ${esperado} do AZVCHAT)`, async () => {
      const client = build((async () =>
        jsonResponse({ message: `Bearer ${TOKEN} rejeitado` }, status)) as unknown as typeof fetch);

      const erro = await client.getCompany(EMPRESA.id).catch((err: unknown) => err);

      expect(erro).toBeInstanceOf(AzevedoOsError);
      expect(erro).toMatchObject({ failure, statusCode: esperado });
      // O corpo do erro externo pode ecoar o cabeçalho enviado: nada dele
      // atravessa para a mensagem que o AZVCHAT devolve.
      expect((erro as Error).message).not.toContain(TOKEN);
    });
  }

  it("timeout vira 504, sem exceção crua", async () => {
    const client = build((async () => {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as typeof fetch);

    await expect(client.getCompany(EMPRESA.id)).rejects.toMatchObject({
      failure: "timeout",
      statusCode: 504,
    });
  });

  it("rede fora do ar vira indisponibilidade", async () => {
    const client = build((async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);

    await expect(client.getCompany(EMPRESA.id)).rejects.toMatchObject({ failure: "unavailable" });
  });

  it("resposta sem `id` não vira empresa fantasma", async () => {
    const client = build((async () => jsonResponse({ nome: "sem id" })) as unknown as typeof fetch);

    await expect(client.getCompany(EMPRESA.id)).rejects.toMatchObject({
      failure: "invalid_response",
    });
  });
});

describe("client do Azevedo-OS — leitura do contrato", () => {
  it("traz os campos do card: número, CNPJ, status, regime, folha e contatos", async () => {
    const client = build((async () => jsonResponse({ data: EMPRESA })) as unknown as typeof fetch);

    const company = await client.getCompany(EMPRESA.id);

    expect(company).toMatchObject({
      id: EMPRESA.id,
      companyNumber: "000123",
      legalName: "Azevedo Comércio Ltda",
      tradeName: "Azevedo Comércio",
      cnpj: "00.000.000/0001-00",
      status: "active",
      taxRegime: "Imune/Isenta",
      payrollInfo: "Só Pró-labore",
    });
    expect(company.contacts).toEqual([
      { name: "Lincoln Azevedo", role: "Sócio", phone: null, email: null },
    ]);
  });

  it("aceita snake_case: rename do outro lado não esvazia o card", async () => {
    const client = build((async () =>
      jsonResponse({
        id: 42,
        company_number: "000999",
        razao_social: "Empresa Teste Ltda",
        regime_tributario: "Simples Nacional",
        folha_pagamento: "Com folha",
        contatos: [{ nome: "Ana", cargo: "Administrativo" }],
      })) as unknown as typeof fetch);

    const company = await client.getCompany("42");

    expect(company.id).toBe("42");
    expect(company.companyNumber).toBe("000999");
    expect(company.legalName).toBe("Empresa Teste Ltda");
    expect(company.taxRegime).toBe("Simples Nacional");
    expect(company.payrollInfo).toBe("Com folha");
    expect(company.contacts).toEqual([
      { name: "Ana", role: "Administrativo", phone: null, email: null },
    ]);
  });

  it("campo ausente vira null (o card esconde o item, não quebra)", async () => {
    const client = build((async () =>
      jsonResponse({ id: "só-o-id" })) as unknown as typeof fetch);

    const company = await client.getCompany("só-o-id");

    expect(company).toEqual({
      id: "só-o-id",
      companyNumber: null,
      legalName: null,
      tradeName: null,
      cnpj: null,
      status: null,
      statusLabel: null,
      taxRegime: null,
      payrollInfo: null,
      contacts: [],
      requestLinks: [],
    });
  });

  /**
   * O Azevedo-OS manda `status` (código, para comparar) e `statusLabel`
   * (rótulo em português, para exibir). Descartar o segundo obrigaria o
   * AZVCHAT a manter o próprio dicionário — e ele já divergiu: `onboarding`
   * chegava, a tabela local não conhecia a chave, e o card escrevia
   * "Onboarding" num painel em português em vez de "Implantação".
   */
  it("lê o rótulo do status ao lado do código", async () => {
    const client = build((async () =>
      jsonResponse({
        id: "empresa-implantacao",
        status: "onboarding",
        statusLabel: "Implantação",
      })) as unknown as typeof fetch);

    const company = await client.getCompany("empresa-implantacao");

    expect(company.status).toBe("onboarding");
    expect(company.statusLabel).toBe("Implantação");
  });

  it("busca aceita lista crua ou envelopada e respeita o limite", async () => {
    const nuas = build((async () =>
      jsonResponse([EMPRESA, { id: "b" }, { id: "c" }])) as unknown as typeof fetch);
    expect(await nuas.searchCompanies("azevedo", 2)).toHaveLength(2);

    const envelopadas = build((async () =>
      jsonResponse({ companies: [EMPRESA] })) as unknown as typeof fetch);
    expect((await envelopadas.searchCompanies("azevedo", 20))[0]?.id).toBe(EMPRESA.id);
  });

  it("o termo da busca vai na query, escapado", async () => {
    const fetchSpy = vi.fn(async () => jsonResponse([]));
    await build(fetchSpy as unknown as typeof fetch).searchCompanies("comércio & cia", 20);

    const [url] = fetchSpy.mock.calls[0] as unknown as [string];
    expect(url).toContain("search=com%C3%A9rcio+%26+cia");
  });
});

describe("client do Azevedo-OS — link de abertura", () => {
  it("sem endereço configurado não inventa link", () => {
    expect(build((async () => jsonResponse({})) as unknown as typeof fetch).companyWebUrl("x")).toBeNull();
  });

  it("usa o endereço real configurado, com o id no lugar de {id}", () => {
    const client = build((async () => jsonResponse({})) as unknown as typeof fetch, {
      webUrlTemplate: "https://gestao.exemplo/empresas/{id}",
    });
    expect(client.companyWebUrl("abc 1")).toBe("https://gestao.exemplo/empresas/abc%201");
  });
});

/**
 * Links de solicitação viram variável de resposta rápida, e a URL vai parar
 * no texto que o cliente recebe. Por isso a leitura é mais desconfiada do que
 * a do resto do card: só http(s), só link vivo, um por tipo, e o tipo no
 * formato que dá para escrever como variável.
 */
describe("client do Azevedo-OS — links de solicitação", () => {
  const LINK_NF = "https://portal.azevedoassessoria.com.br/solicitacao/nota-fiscal/azevedo/AbC123";

  it("lê os links vivos com tipo, rótulo e URL", async () => {
    const client = build((async () =>
      jsonResponse({
        data: {
          ...EMPRESA,
          requestLinks: [
            { type: "nota-fiscal", label: "Nota Fiscal", url: LINK_NF },
            { slug: "admissao", nome: "Admissao de funcionario", link: "https://x.exemplo/a" },
          ],
        },
      })) as unknown as typeof fetch);
    const company = await client.getCompany(EMPRESA.id);
    expect(company.requestLinks).toEqual([
      { type: "nota-fiscal", label: "Nota Fiscal", url: LINK_NF },
      { type: "admissao", label: "Admissao de funcionario", url: "https://x.exemplo/a" },
    ]);
  });

  it("descarta URL que não é http(s), link fora de ativo, tipo torto e tipo repetido", async () => {
    const client = build((async () =>
      jsonResponse({
        ...EMPRESA,
        requestLinks: [
          { type: "nota-fiscal", label: "Nota Fiscal", url: "javascript:alert(1)" },
          { type: "admissao", label: "Admissão", url: "https://x.exemplo/a", status: "expired" },
          { type: "Abertura de Empresa", label: "Abertura", url: "https://x.exemplo/b" },
          { type: "migracao-contabil", label: "Migração", url: "https://x.exemplo/c", status: "active" },
          { type: "migracao-contabil", label: "Migração 2", url: "https://x.exemplo/d" },
          "lixo",
        ],
      })) as unknown as typeof fetch);
    const company = await client.getCompany(EMPRESA.id);
    expect(company.requestLinks).toEqual([
      { type: "migracao-contabil", label: "Migração", url: "https://x.exemplo/c" },
    ]);
  });

  it("Azevedo-OS que ainda não manda o campo dá lista vazia, não erro", async () => {
    const client = build((async () => jsonResponse(EMPRESA)) as unknown as typeof fetch);
    expect((await client.getCompany(EMPRESA.id)).requestLinks).toEqual([]);
  });

  it("o catálogo de tipos vem de /request-link-types, sem URL e sem repetição", async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({
        data: [
          { type: "nota-fiscal", label: "Nota Fiscal" },
          { type: "admissao" },
          { type: "nota-fiscal", label: "Repetido" },
          { type: "com espaço", label: "Torto" },
        ],
      }),
    );
    const client = build(fetchSpy as unknown as typeof fetch);
    const types = await client.requestLinkTypes();
    const [url] = fetchSpy.mock.calls[0] as unknown as [string];
    expect(url).toBe(`${BASE}/request-link-types`);
    expect(types).toEqual([
      { type: "nota-fiscal", label: "Nota Fiscal" },
      { type: "admissao", label: "admissao" },
    ]);
  });

  it("catálogo em formato inesperado vira falha da integração, nunca exceção crua", async () => {
    const client = build((async () => jsonResponse({ algo: 1 })) as unknown as typeof fetch);
    await expect(client.requestLinkTypes()).rejects.toBeInstanceOf(AzevedoOsError);
  });
});

describe("client do Azevedo-OS — cadastro estendido para a IA", () => {
  it("lê sócios, endereço e empresas do grupo, e ignora qualquer campo financeiro", () => {
    const company = normalizeCompany({
      id: "e1",
      legalName: "Empresa X",
      details: {
        endereco: "Rua A, 10",
        cep: "24230-062",
        cnaesSecundarios: ["6911-7/01", "6920-6/01"],
        socios: [{ nome: "Maria", cargo: "Sócia", percentual: 50, responsavel_legal: true }, { nome: "" }],
        groupCompanies: [{ legalName: "Empresa Y", cnpj: "11.111.111/0001-11" }],
        honorario: 1200,
        valorMensal: 1200,
        faturamento: 900000,
        inadimplencia: true,
      },
    });
    expect(company.details?.address).toBe("Rua A, 10");
    expect(company.details?.zipCode).toBe("24230-062");
    expect(company.details?.secondaryActivities).toBe("6911-7/01; 6920-6/01");
    expect(company.details?.partners).toEqual([
      { name: "Maria", role: "Sócia", document: null, share: "50%", legalRepresentative: true },
    ]);
    expect(company.details?.groupCompanies[0]?.legalName).toBe("Empresa Y");
    expect(JSON.stringify(company)).not.toMatch(/1200|900000|honor|faturamento|inadimpl/i);
  });

  it("sem cadastro estendido, `details` fica ausente em vez de vazio", () => {
    expect(normalizeCompany({ id: "e2", legalName: "Empresa Z" }).details).toBeUndefined();
  });
});

describe("companyPlans", () => {
  it("lê o plano de várias empresas em lotes, e quem não tem plano fica fora", async () => {
    const urls: string[] = [];
    const client = build((async (url: string) => {
      urls.push(String(url));
      return jsonResponse({ data: [{ id: "e1", plan: "premium", planLabel: "Premium" }, { id: "e2", plan: null, planLabel: null }] });
    }) as unknown as typeof fetch);
    const plans = await client.companyPlans(["e1", "e1", ...Array.from({ length: 100 }, (_, index) => `x${index}`)]);
    expect(plans).toEqual(new Map([["e1", { code: "premium", label: "Premium" }]]));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/company-plans?ids=e1%2Cx0");
  });

  it("resposta fora do contrato é erro, nunca 'ninguém é Premium'", async () => {
    const client = build((async () => jsonResponse({ ok: true })) as unknown as typeof fetch);
    await expect(client.companyPlans(["e1"])).rejects.toBeInstanceOf(AzevedoOsError);
  });
});
