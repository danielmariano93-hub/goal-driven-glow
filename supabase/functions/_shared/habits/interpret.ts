// Interpretação determinística de mensagens de hábito no WhatsApp (F2). SEM modelo de IA: casa a frase com os hábitos
// ativos da pessoa e falha fechado (devolve null) diante de qualquer dúvida, para a conversa seguir o caminho normal.
// Documento: docs/NINO_HABITOS_REFINAMENTO_TECNICO.md (seção 7: "IA só onde ajuda"; este caminho nem precisa dela).
import type { HabitKind } from "../habits-core/index.ts";

export type HabitLite = {
  id: string;
  title: string;
  kind: HabitKind;
  quantity_target: number | null;
  quantity_unit: string | null;
  /** Horário de referência do gatilho (HH:MM[:SS]) ou nulo. */
  cue_time: string | null;
};

export type HabitStatusWord = "done" | "minimum" | "skipped" | "rest" | "quantity";

export type HabitIntent =
  | { kind: "log"; habit_id: string; status: HabitStatusWord; quantity?: number; day: "today" | "yesterday" }
  | { kind: "status" }
  | { kind: "undo" }
  | { kind: "ask"; status: HabitStatusWord; candidates: string[]; day: "today" | "yesterday" };

export type InterpretContext = {
  habits: HabitLite[];
  /** Hábitos de modelo diário previstos hoje e ainda sem registro. */
  dueUnlogged: string[];
  /** Entre os acima, os que já passaram do horário do gatilho (ou não têm horário). */
  dueNow: string[];
  /** Há um registro feito pelo WhatsApp nos últimos 15 minutos (desfazível)? */
  recentWhatsappLog: boolean;
};

export const norm = (s: unknown): string =>
  String(s ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();

const FINANCE_RX = /(r\$|\breais?\b|\bgastei\b|\bpaguei\b|\bcomprei\b|\brecebi\b|\btransferi\b|\bpix\b|\bfatura\b|\bsaldo\b|\bparcela\b|\bcartao\b|\bboleto\b|\bconta\b)/;
const STATUS_RX = /\b(meus habitos|como (estao|esta|ficaram) (meus |os )?habitos|o que falta (hoje|de habito|fazer)|falta (algum )?habito|habitos (de hoje|do dia|pendentes)|resumo dos habitos|quais habitos)\b/;
const UNDO_RX = /^(desfaz|desfazer|desfaca|foi engano|errei|cancela isso|anula)\b/;
const SKIP_RX = /\b(hoje nao|nao rolou|nao deu|nao fiz|nao consegui|nao vou conseguir|pulei|deixei passar)\b/;
const REST_RX = /\b(folga|tirei folga|tirar folga)\b/;
const MINIMUM_RX = /\b(so o minimo|versao minima|fiz o minimo|so o basico|so um pouco|so um pouquinho)\b|^minimo$/;
const DONE_RX = /\b(feito|feita|fiz|ja fiz|fiz sim|terminei|conclui|concluido|completei|cumpri|bati a meta)\b/;
const NEGATIVE_RX = /\b(mal|nada|pouco|pouca|quase|tentei|tentando|pessimo|ruim)\b/;
const FILLER = new Set(["ja", "sim", "ok", "pronto", "entao", "a", "o", "ai", "foi", "hoje", "agora", "acabei", "de", "fazer", "e", "ta", "tá", "beleza", "obrigado", "valeu"]);
const STOP_TOKENS = new Set(["minutos", "minuto", "min", "para", "antes", "depois", "durante", "todo", "todos", "dia", "dias", "pelo", "pela", "uma", "umas", "uns", "com", "por", "das", "dos", "meu", "minha"]);

// Formas de primeira pessoa do passado que não seguem a regra regular (infinitivo -> -ei / -i).
const IRREGULAR_PAST: Record<string, string[]> = { ler: ["li"], beber: ["bebi"], dormir: ["dormi"], fazer: ["fiz"], comer: ["comi"], correr: ["corri"], estudar: ["estudei"], alongar: ["aloguei", "alonguei"] };
const IRREGULAR_PAST_KEYS = Object.keys(IRREGULAR_PAST);

const tokens = (title: string): string[] => norm(title).replace(/[^a-z0-9 ]/g, " ").split(" ").filter(Boolean);

/** Formas verbais no passado (1ª pessoa) derivadas do infinitivo dos tokens do título. */
export function pastForms(title: string): string[] {
  const out = new Set<string>();
  for (const t of tokens(title)) {
    if (IRREGULAR_PAST_KEYS.includes(t)) IRREGULAR_PAST[t].forEach((f) => out.add(f));
    if (t.length >= 5 && /ar$/.test(t)) out.add(t.slice(0, -2) + "ei");
    else if (t.length >= 5 && /(er|ir)$/.test(t)) out.add(t.slice(0, -2) + "i");
  }
  return [...out];
}

/** Radicais de substantivos/verbos do título (4+ letras), para casar "meditar" com "meditação". */
export function titleStems(title: string): string[] {
  return tokens(title)
    .filter((t) => t.length >= 4 && !STOP_TOKENS.has(t) && !/^\d+$/.test(t))
    .map((t) => t.slice(0, Math.max(4, t.length - 2)));
}

const hasWord = (text: string, form: string) => new RegExp(`(^|\\W)${form}(\\W|$)`).test(text);
const hasStem = (text: string, stem: string) => new RegExp(`(^|\\W)${stem}`).test(text);

// Unidades que sabemos converter. Fora destas (páginas, copos, passos…) a unidade é tratada como contagem simples.
const UNIT_CANON: Record<string, string> = {
  ml: "ml", mililitro: "ml", mililitros: "ml",
  l: "l", lt: "l", litro: "l", litros: "l",
  min: "min", minuto: "min", minutos: "min", mins: "min",
  h: "h", hr: "h", hrs: "h", hora: "h", horas: "h",
  km: "km", quilometro: "km", quilometros: "km",
  m: "m", metro: "m", metros: "m",
};
// Conversão para uma base por família (volume em ml, tempo em min, distância em m).
const UNIT_BASE: Record<string, { fam: string; factor: number }> = {
  ml: { fam: "vol", factor: 1 }, l: { fam: "vol", factor: 1000 },
  min: { fam: "time", factor: 1 }, h: { fam: "time", factor: 60 },
  m: { fam: "dist", factor: 1 }, km: { fam: "dist", factor: 1000 },
};

const canonUnit = (u: string | null | undefined): string | null => (u ? UNIT_CANON[norm(u)] ?? null : null);

type QtyParse = { value: number | null; incompatible: boolean; hadUnit: boolean };

/**
 * Lê "<número> [unidade]" e devolve a quantidade já na unidade do hábito.
 *  - sem número: { value:null } (a frase vira "feito", sem quantidade);
 *  - sem unidade na frase, ou palavra que não é unidade conhecida: usa o número na unidade do hábito;
 *  - unidade compatível: converte (250 ml -> 0,25 em litros; 30 min -> 0,5 em horas);
 *  - unidade incompatível (ex.: "250 min" num hábito em litros): { incompatible:true },
 *    para o caminho determinístico falhar fechado em vez de lançar um valor errado.
 */
function parseQuantity(text: string, habitUnit: string | null): QtyParse {
  const m = text.match(/(\d+(?:[.,]\d+)?)\s*([a-z]+)?/);
  if (!m) return { value: null, incompatible: false, hadUnit: false };
  const n = Number(m[1].replace(",", "."));
  if (!Number.isFinite(n)) return { value: null, incompatible: false, hadUnit: false };

  const msgUnit = m[2] ? canonUnit(m[2]) : null; // palavra não reconhecida (ex.: "páginas") -> null -> usa o número
  if (!msgUnit) return { value: n, incompatible: false, hadUnit: false };

  const habUnit = canonUnit(habitUnit);
  if (!habUnit) return { value: null, incompatible: true, hadUnit: true }; // frase trouxe unidade, mas o hábito não tem unidade conversível
  if (msgUnit === habUnit) return { value: n, incompatible: false, hadUnit: true };

  const a = UNIT_BASE[msgUnit], b = UNIT_BASE[habUnit];
  if (!a || !b || a.fam !== b.fam) return { value: null, incompatible: true, hadUnit: true };
  return { value: Math.round((n * a.factor / b.factor) * 1000) / 1000, incompatible: false, hadUnit: true };
}

function cueFrom(text: string): HabitStatusWord | null {
  if (SKIP_RX.test(text)) return "skipped";
  if (REST_RX.test(text)) return "rest";
  if (MINIMUM_RX.test(text)) return "minimum";
  if (DONE_RX.test(text)) return "done";
  return null;
}

/** A mensagem é só o gatilho de ação ("feito", "já fiz", "hoje não")? Qualquer outra palavra de conteúdo desqualifica. */
function isBareCue(text: string): boolean {
  const rest = text
    .replace(SKIP_RX, " ").replace(REST_RX, " ").replace(MINIMUM_RX, " ").replace(DONE_RX, " ")
    .replace(/[^a-z0-9 ]/g, " ").split(" ").filter(Boolean)
    .filter((w) => !FILLER.has(w));
  return rest.length === 0;
}

/**
 * Entende a mensagem ou devolve null. Regras de segurança:
 *  - frases longas, perguntas (exceto o resumo dos hábitos) e qualquer assunto de dinheiro ficam com o agente;
 *  - só vira registro quando há um hábito inequívoco (nome, forma verbal, ou o único hábito pendente);
 *  - empate entre hábitos vira pergunta, nunca palpite.
 */
export function interpretHabitMessage(raw: string, ctx: InterpretContext): HabitIntent | null {
  const text = norm(raw);
  if (!text || text.length > 140 || ctx.habits.length === 0) return null;
  if (STATUS_RX.test(text)) return { kind: "status" };
  if (UNDO_RX.test(text)) return ctx.recentWhatsappLog ? { kind: "undo" } : null;
  if (text.includes("?") || FINANCE_RX.test(text)) return null;

  const day: "today" | "yesterday" = /\bontem\b/.test(text) ? "yesterday" : "today";
  const cue = cueFrom(text);

  // 1) Casamento com os hábitos pelo nome.
  // O SUBSTANTIVO específico ("água") pesa mais que o verbo, porque é o objeto que diz QUAL hábito é.
  // Assim "tomei 250 ml de água" vai para "Beber água", e não para "Tomar vitamina/Whey" (verbo "tomar" genérico).
  const scored = ctx.habits.map((h) => {
    const verbHit = pastForms(h.title).some((f) => hasWord(text, f));
    const stemHits = titleStems(h.title).filter((s) => hasStem(text, s)).length;
    return { h, verbHit, stemHits, score: (verbHit ? 2 : 0) + stemHits * 3 };
  }).filter((x) => x.score > 0);

  if (scored.length > 0) {
    const top = Math.max(...scored.map((x) => x.score));
    const best = scored.filter((x) => x.score === top);
    // Sem palavra de ação, só vale a forma verbal no passado ("treinei"). Substantivo solto ("água") não registra.
    let status: HabitStatusWord | null = cue ?? (best.some((x) => x.verbHit) ? "done" : null);
    // Exceção: quantidade medida com unidade explícita ("250 ml de água") num hábito de quantidade
    // é registro por si só, mesmo sem verbo de ação ("tomei água" sozinho continua não registrando).
    if (!status && best.length === 1 && best[0].h.kind === "do_quantity") {
      const q = parseQuantity(text, best[0].h.quantity_unit);
      if (q.value != null && q.hadUnit) status = "quantity";
    }
    if (!status) return null;
    // "dormi mal", "li pouco": a forma verbal sozinha não basta quando há palavra que nega ou relativiza.
    if (!cue && NEGATIVE_RX.test(text)) return null;
    if (best.length > 1) return { kind: "ask", status, candidates: best.map((x) => x.h.id), day };
    const h = best[0].h;
    if (h.kind === "do_quantity" && (status === "done" || status === "quantity")) {
      const q = parseQuantity(text, h.quantity_unit);
      if (q.value != null && q.value >= 0 && q.value <= 100000) return { kind: "log", habit_id: h.id, status: "quantity", quantity: q.value, day };
      // Número com unidade incompatível (ex.: "250 min" de um hábito em litros): não arrisca lançar errado.
      if (q.incompatible) return null;
    }
    return { kind: "log", habit_id: h.id, status: status === "quantity" ? "done" : status, day };
  }

  // 2) Sem nome de hábito: só um gatilho curto e isolado ("feito", "hoje não") se aplica ao hábito pendente.
  if (!cue || !isBareCue(text)) return null;
  const pool = ctx.dueNow.length > 0 ? ctx.dueNow : ctx.dueUnlogged;
  if (pool.length === 1) return { kind: "log", habit_id: pool[0], status: cue, day };
  if (pool.length > 1) return { kind: "ask", status: cue, candidates: pool, day };
  return null;
}
