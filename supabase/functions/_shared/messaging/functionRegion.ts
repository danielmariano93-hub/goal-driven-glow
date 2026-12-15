// Região de execução das Edge Functions do caminho do WhatsApp — módulo puro
// (sem APIs Deno) para poder ser testado no vitest.
//
// Por padrão a Supabase roda a função na região mais perto de quem chama. A
// WAHA chama o webhook a partir dos EUA, então o webhook rodava em us-east-1
// enquanto o banco fica em São Paulo (sa-east-1). Cada consulta ao banco cruzava
// o continente (130–470 ms) e um turno faz dezenas delas em sequência: era a
// maior parte dos ~20 s que a pessoa esperava pela resposta.
//
// Fixar a região do banco troca uma ida e volta por pedido de webhook por
// dezenas de idas e voltas por turno. Contrapartida documentada pela Supabase:
// com região fixa, uma pane regional não é desviada sozinha — para isso basta
// definir NINO_FUNCTION_REGION=auto e re-sincronizar o webhook.

export const DEFAULT_FUNCTION_REGION = "sa-east-1";

const REGION_RE = /^[a-z]{2}-[a-z]+-\d$/;

/** Região alvo a partir do ambiente. `auto`/`off`/vazio-inválido → `null` (deixa a Supabase escolher). */
export function functionRegionFromEnv(raw: string | null | undefined): string | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return DEFAULT_FUNCTION_REGION;
  if (v === "auto" || v === "off" || v === "none") return null;
  return REGION_RE.test(v) ? v : DEFAULT_FUNCTION_REGION;
}

/** URL de função com `forceFunctionRegion` (para chamadores que não mandam header, como a WAHA). */
export function withFunctionRegion(url: string, region: string | null): string {
  if (!region) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("forceFunctionRegion", region);
    return u.toString();
  } catch {
    return url;
  }
}

/** Header `x-region` para chamadas função→função. */
export function functionRegionHeaders(region: string | null): Record<string, string> {
  return region ? { "x-region": region } : {};
}

/** Região pedida numa URL (`forceFunctionRegion`), ou `null`. */
export function regionOfUrl(url: string | null | undefined): string | null {
  try {
    return new URL(String(url ?? "")).searchParams.get("forceFunctionRegion");
  } catch {
    return null;
  }
}
