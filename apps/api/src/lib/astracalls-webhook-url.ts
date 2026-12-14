/**
 * A rota do webhook exige o segredo na query ou no header. O AstraCalls não
 * manda header nosso: o segredo vai na URL que gravamos na sessão. Se a URL
 * do ambiente já tem `secret`, não duplica. O resultado não pode ir para log.
 */
export function webhookUrlWithSecret(url: string | undefined, secret: string | undefined): string | undefined {
  if (!url) return undefined;
  if (!secret) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.searchParams.has("secret")) return url;
  parsed.searchParams.set("secret", secret);
  return parsed.toString();
}
