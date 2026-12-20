import type { AzevedoOsCompany } from "@azvchat/shared";

/**
 * O que a IA sabe da empresa vinculada à conversa, em linhas "rótulo: valor".
 *
 * É fonte única de propósito: a mesma lista entra no prompt (seção "Dados
 * oficiais do sistema") e volta da ferramenta `lookup_company`. Duas listas
 * escritas à mão acabariam discordando, e a IA leria um CNPJ num lugar e
 * nenhum no outro.
 *
 * ISOLAMENTO: quem chama passa SEMPRE a empresa achada pelo
 * `externalReference` da própria conversa. Nada aqui aceita id vindo do
 * modelo ou do cliente — a ferramenta nem tem argumento —, então não existe
 * caminho para a IA ler outra empresa.
 *
 * Nada financeiro: honorário, contrato e inadimplência não vêm do Azevedo-OS
 * por esta integração (ver CLAUDE.md §15), e o contrato não tem onde trazê-los.
 */
export function companyFactLines(company: AzevedoOsCompany): Array<[label: string, value: string]> {
  const lines: Array<[string, string | null | undefined]> = [
    ["Razão social", company.legalName],
    ["Nome fantasia", company.tradeName],
    ["CNPJ", company.cnpj],
    ["Número da empresa no escritório", company.companyNumber],
    ["Situação", company.statusLabel ?? company.status],
    ["Regime tributário", company.taxRegime],
    ["Folha de pagamento", company.payrollInfo],
  ];

  const details = company.details;
  if (details) {
    const address = [details.address, details.addressComplement, details.zipCode ? `CEP ${details.zipCode}` : null]
      .filter((part): part is string => Boolean(part))
      .join(", ");
    lines.push(
      ["Endereço", address || null],
      ["E-mail da empresa", details.email],
      ["Telefone da empresa", details.phone],
      ["Data de abertura", details.openingDate],
      ["Atividade principal (CNAE)", details.mainActivity],
      ["Atividades secundárias", details.secondaryActivities],
      ["Natureza jurídica", details.legalNature],
      ["Porte", details.size],
      ["Inscrição estadual", details.stateRegistration],
      ["Inscrição municipal", details.municipalRegistration],
      ["Funcionários na folha", details.employeeCount],
    );
    details.partners.forEach((partner) => {
      const parts = [
        partner.role,
        partner.share ? `participação ${partner.share}` : null,
        partner.document ? `documento ${partner.document}` : null,
        partner.legalRepresentative ? "responsável legal" : null,
      ].filter((part): part is string => Boolean(part));
      lines.push(["Sócio", parts.length ? `${partner.name} (${parts.join(", ")})` : partner.name]);
    });
    if (details.groupName) lines.push(["Grupo de empresas", details.groupName]);
    details.groupCompanies.forEach((other) => {
      const parts = [
        other.tradeName,
        other.cnpj ? `CNPJ ${other.cnpj}` : null,
        other.companyNumber ? `número ${other.companyNumber}` : null,
      ].filter((part): part is string => Boolean(part));
      lines.push(["Empresa do mesmo grupo", parts.length ? `${other.legalName} (${parts.join(", ")})` : other.legalName]);
    });
  }

  company.contacts.forEach((contact) => {
    const parts = [contact.role, contact.phone, contact.email].filter((part): part is string => Boolean(part));
    lines.push(["Contato", parts.length ? `${contact.name} (${parts.join(", ")})` : contact.name]);
  });

  return lines.filter((line): line is [string, string] => typeof line[1] === "string" && line[1].trim().length > 0);
}
