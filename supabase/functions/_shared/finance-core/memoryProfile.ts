// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Memória em camadas (`memory_layers.v1`) — função pura.
//
// PERFIL: quem a pessoa é e como quer ser ajudada (preferências, preocupações, família, trabalho, eventos de vida).
//   Curto (≤ 600 caracteres), em linguagem simples, entra em TODA resposta. Nunca carrega número financeiro.
// EPISÓDIOS: o que ela pediu, planejou ou combinou, com data. Só entram quando o assunto da mensagem bate.
// Regra de entrada no perfil (C2): o que a pessoa DISSE entra direto; o que foi INFERIDO só depois de 3 observações.

import { normalizeNoteText } from "./memoryKeys.ts";

export const MEMORY_LAYERS_VERSION = "memory_layers.v1";
export const PROFILE_MAX_CHARS = 600;
export const EPISODES_MAX_CHARS = 300;
export const INFERRED_MIN_OBSERVATIONS = 3;
const EPISODE_WINDOW_DAYS = 60;

export type MemoryFactLike = {
  kind: string;
  key: string;
  value: unknown;
  source?: string | null;
  confidence?: number | string | null;
  created_at?: string | null;
  updated_at?: string | null;
  expires_at?: string | null;
};

export type MemoryLayer = "profile" | "episode" | "none";

/** Dados sensíveis nunca entram na memória (mesma regra do compositor, aplicada também na gravação). */
export const SENSITIVE_MEMORY = /(sa[úu]de|doen[çc]a|diagn[óo]stic|rem[ée]dio|religi|pol[íi]tic|orienta[çc][ãa]o sexual|\bcpf\b|senha)/i;
/** Número financeiro nunca entra no perfil. */
const MONEY_LIKE = /r\$|\d{2,}(?:[.,]\d+)?\s*(?:reais|mil)?/i;

const PROFILE_TOPICS = new Set(["preference", "concern", "family", "work", "life_event", "constraint", "tone", "goal_priority", "contact_window"]);
const EPISODE_TOPICS = new Set(["plan", "life_plan"]);

const asObject = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

export function layerOf(fact: MemoryFactLike): MemoryLayer {
  const value = asObject(fact.value);
  if (fact.kind === "context") {
    const topic = String(value.topic ?? "");
    if (EPISODE_TOPICS.has(topic)) return "episode";
    if (PROFILE_TOPICS.has(topic) || !topic) return "profile";
    return "none";
  }
  if (fact.kind === "response_preference" || fact.kind === "advisor_preference") return "profile";
  return "none";
}

/** Inferido só conta depois de N observações; dito pela pessoa (ou correção) entra direto. */
export function eligibleForProfile(fact: MemoryFactLike): boolean {
  if (fact.source === "user" || fact.source === "correction") return true;
  const observations = Number(asObject(fact.value).observations ?? 0);
  return observations >= INFERRED_MIN_OBSERVATIONS;
}

const COMPARISON_TEXT: Record<string, string> = {
  ROLLING_30D: "Costuma olhar os últimos 30 dias",
  MTD_EQUIVALENT: "Compara o mês atual com o mesmo período do mês anterior",
  PREVIOUS_MONTH: "Compara com o mês anterior inteiro",
};
const VERBOSITY_TEXT: Record<string, string> = {
  detailed: "Prefere respostas detalhadas, com o porquê",
  short: "Prefere respostas curtas e diretas",
  concise: "Prefere respostas curtas e diretas",
};

/** Uma linha legível por fato (ou null quando não há o que dizer sem número/dado sensível). */
export function profileLine(fact: MemoryFactLike): string | null {
  const value = asObject(fact.value);
  let line: string | null = null;
  if (fact.kind === "context") {
    // Texto livre (veio da conversa): barra número financeiro e dado sensível.
    line = String(value.note ?? "").trim() || null;
    if (line && (SENSITIVE_MEMORY.test(line) || MONEY_LIKE.test(line))) return null;
  } else if (fact.kind === "advisor_preference") line = COMPARISON_TEXT[String(value.preferred_comparison_mode ?? "")] ?? null;
  else if (fact.kind === "response_preference") line = VERBOSITY_TEXT[String(value.verbosity ?? "")] ?? null;
  if (!line) return null;
  return line.replace(/\s+/g, " ").slice(0, 160);
}

const rank = (fact: MemoryFactLike) => (fact.source === "correction" ? 3 : fact.source === "user" ? 2 : 1);
const freshness = (fact: MemoryFactLike) => Date.parse(String(fact.updated_at ?? fact.created_at ?? "1970-01-01")) || 0;
/** Quando a nota foi registrada: `noted_at` (dia civil) vence `updated_at`, que muda em qualquer manutenção. */
const notedAt = (fact: MemoryFactLike) => {
  const noted = String(asObject(fact.value).noted_at ?? "");
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(noted) ? Date.parse(`${noted}T12:00:00Z`) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.parse(String(fact.created_at ?? "1970-01-01")) || 0;
};
const live = (fact: MemoryFactLike, nowMs: number) => !fact.expires_at || Date.parse(String(fact.expires_at)) > nowMs;

export function buildProfile(facts: MemoryFactLike[], now: Date, maxChars = PROFILE_MAX_CHARS): string[] {
  const nowMs = now.getTime();
  const seen = new Set<string>();
  const lines: string[] = [];
  let used = 0;
  const ordered = facts.filter((f) => live(f, nowMs) && layerOf(f) === "profile" && eligibleForProfile(f))
    .sort((a, b) => rank(b) - rank(a) || freshness(b) - freshness(a));
  for (const fact of ordered) {
    const line = profileLine(fact);
    if (!line) continue;
    const key = normalizeNoteText(line);
    if (!key || seen.has(key)) continue;
    if (used + line.length + 3 > maxChars) break;
    seen.add(key);
    lines.push(line);
    used += line.length + 3;
  }
  return lines;
}

const STOP = new Set(["para", "sobre", "como", "quero", "queria", "voce", "meus", "minha", "minhas", "esse", "essa", "isso", "mais", "menos", "qual", "quais", "quanto", "quantos", "mes", "dias", "solicitou", "pediu", "quer", "entender", "melhor", "atual", "passado", "comparacao"]);
const words = (text: string) => new Set(normalizeNoteText(text).split("_").filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.slice(0, 6)));

/** Episódios recentes cujo assunto bate com a mensagem (pelo menos uma palavra significativa em comum). */
export function selectEpisodes(facts: MemoryFactLike[], userText: string, now: Date, maxChars = EPISODES_MAX_CHARS): string[] {
  const nowMs = now.getTime();
  const query = words(userText);
  if (!query.size) return [];
  const since = nowMs - EPISODE_WINDOW_DAYS * 86_400_000;
  const seen = new Set<string>();
  const out: string[] = [];
  let used = 0;
  const candidates = facts.filter((f) => live(f, nowMs) && layerOf(f) === "episode" && notedAt(f) >= since)
    .sort((a, b) => notedAt(b) - notedAt(a));
  for (const fact of candidates) {
    const value = asObject(fact.value);
    const note = String(value.note ?? "").trim();
    if (!note || SENSITIVE_MEMORY.test(note) || MONEY_LIKE.test(note)) continue;
    const overlap = [...words(note)].some((w) => query.has(w));
    if (!overlap) continue;
    const key = normalizeNoteText(note);
    if (seen.has(key)) continue;
    const horizon = typeof value.horizon === "string" && value.horizon ? ` (${value.horizon})` : "";
    const line = `${note}${horizon}`.slice(0, 160);
    if (used + line.length + 3 > maxChars) break;
    seen.add(key);
    out.push(line);
    used += line.length + 3;
  }
  return out;
}

/** Texto entregue ao compositor: perfil sempre; episódios só quando o assunto bate. null = nada a dizer. */
export function buildRelationshipContext(facts: MemoryFactLike[], userText: string, now: Date): string | null {
  const profile = buildProfile(facts, now);
  const episodes = selectEpisodes(facts, userText, now);
  if (!profile.length && !episodes.length) return null;
  const parts: string[] = [];
  if (profile.length) parts.push(`PERFIL:\n${profile.map((l) => `• ${l}`).join("\n")}`);
  if (episodes.length) parts.push(`LEMBRA DESTE ASSUNTO:\n${episodes.map((l) => `• ${l}`).join("\n")}`);
  return parts.join("\n");
}
