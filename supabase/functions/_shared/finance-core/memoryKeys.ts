// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Chave canônica das notas de relacionamento (`life:*`) — função pura.
//
// Causa das duplicatas medida em 01/12/2026: o modelo inventa uma chave a cada turno (`pref_detailed_cash`,
// `life_pref_detalhada_caixa`, …) e o gravador só evitava duplicata pela chave; resultado: 43 notas, 19 textos, uma
// delas repetida 20 vezes. A chave passa a nascer do TEXTO normalizado: a mesma nota sempre cai na mesma linha.
// A migração de consolidação usa exatamente a mesma normalização em SQL (translate + regexp_replace).

const ACCENTS_FROM = "áàâãäéèêëíìîïóòôõöúùûüçñ";
const ACCENTS_TO = "aaaaaeeeeiiiiooooouuuucn";

export function normalizeNoteText(note: string): string {
  let out = "";
  for (const ch of String(note ?? "").toLowerCase()) {
    const i = ACCENTS_FROM.indexOf(ch);
    out += i >= 0 ? ACCENTS_TO[i] : ch;
  }
  return out.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
}

const TOPICS = new Set(["preference", "concern", "plan", "constraint", "goal_priority", "tone", "contact_window", "life_plan", "life_event", "family", "work"]);

export function canonicalLifeKey(topic: string, note: string): string | null {
  const slug = normalizeNoteText(note);
  if (!slug) return null;
  const t = TOPICS.has(String(topic)) ? String(topic) : "context";
  return `life:${t}:${slug}`;
}

/** Notas para leitura: sem repetição de texto (a primeira ocorrência vence). */
export function dedupeNotes(notes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const note of notes) {
    const key = normalizeNoteText(note);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(note);
  }
  return out;
}
