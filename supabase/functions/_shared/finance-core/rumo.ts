// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Motor Rumo (`rumo.v1`) — etapa 1: base e sombra.
//
// Lê o histórico de gastos de UMA pessoa, monta sinais semanais por categoria e
// procura mudanças de patamar que se sustentam ("seu delivery dobrou desde
// agosto"). Cada mudança encontrada vira um fato com:
//   - quando começou (semana do corte) e quando foi percebida;
//   - antes × depois por semana e o efeito no mês ("se continuar assim");
//   - a chance de ser só ruído (teste de permutação com semente fixa);
//   - a causa (frequência, ticket, lugares novos ou que saíram), pelo motor
//     `behavior_change` em janelas de mesmo tamanho;
//   - a data em que o próprio motor confere se a mudança se manteve.
//
// Estatística clássica por pessoa, determinística e explicável. Nada aqui
// escreve em lançamentos: contas fixas e meses deslocados são tratados só na
// leitura (categorias estruturais ficam fora do detector).
import {
  behavioralMetricAmount,
  buildRefundAttribution,
  effectiveCategoryId,
  round2,
  type TransactionRow,
} from "./facts.ts";
import { computeBehaviorChange } from "./behaviorChange.ts";
import { classifyFlexibility } from "./costStructure.ts";
import { medianOf, shiftDays } from "./engineEnvelope.ts";
import type { MerchantAliasRow } from "./merchant.ts";

export const RUMO_VERSION = "rumo.v2";

/** Parâmetros do detector. Mudar qualquer um exige rodar a bateria sintética. */
export const RUMO_PARAMS = {
  /** Semanas mínimas antes do corte. */
  minBefore: 8,
  /** Semanas mínimas depois do corte para afirmar que a mudança se sustenta. */
  minAfter: 4,
  /** Base máxima antes do corte. */
  maxBaseline: 26,
  /** O corte precisa estar nas últimas N semanas. */
  maxLookback: 12,
  /** Variação relativa mínima. */
  minRelChange: 0.25,
  /** Efeito mínimo por mês, em reais. */
  minMonthlyDelta: 100,
  /** |z| mínimo do próprio gasto no corte escolhido. */
  minSpendZ: 0,
  /** Procurar mudança também na soma do dia a dia (v2: ligado, pega o "gastei menos em tudo"). */
  detectTotal: true,
  /** A soma do dia a dia só chega a "possível mudança" (nunca confirmada). */
  totalOnlyPossible: true,
  /**
   * Somar a evidência de frequência e ticket quando os dois apontam para o mesmo lado
   * (Stouffer). Em categorias com muitas compras, os dois canais costumam mexer juntos e
   * cada um sozinho fica abaixo do corte; juntos, a mudança aparece mais cedo.
   * Desligado: nos sintéticos (30 sementes) não achou nenhuma mudança a mais e somou
   * alarmes falsos. Fica a chave para testar de novo.
   */
  combineChannels: false,
  /** Permutações do teste de ruído. */
  permutations: 799,
  /** p máximo aceito. */
  maxPValue: 0.0025,
  /** Confiança mínima para a mudança poder ser mostrada. */
  showConfidence: 70,
  /** Fração mínima de semanas com gasto para a categoria entrar no detector. */
  minActiveShare: 0.35,
  /** p máximo aceito nas rodadas anteriores que confirmam a mudança. */
  confirmPValue: 0.02,
  /** Rodadas anteriores seguidas que precisam ter visto a mesma mudança. */
  confirmWeeks: 1,
  /** Semanas até o motor conferir a própria previsão. */
  verifyAfterWeeks: 4,
  /** Aviso cedo ("possível mudança"): p máximo, sem exigir confirmação. */
  earlyPValue: 0.005,
  /** Aviso cedo: semanas mínimas depois do corte. */
  earlyMinAfter: 3,
  /**
   * Aviso cedo só vale no começo da mudança: depois disso ela confirma ou não. E toda
   * semana depois do corte precisa estar do novo lado (uma compra grande sozinha não basta).
   */
  earlyMaxAfter: 5,
  /** Cartão sem importar: semanas-base precisam ter ao menos isso de compras no cartão por semana. */
  cardGapMinBaseline: 2,
  /** Cartão sem importar: queda de compras no cartão (fração) que indica fatura ainda não importada. */
  cardGapDrop: 0.4,
} as const;

/** Categorias que o Rumo não interpreta (saúde, fé): só leitura, sem inferência. */
const SENSITIVE_RX =
  /d[ií]zimo|igreja|oferta|doa[cç][aã]o|sa[uú]de|farm[aá]cia|drogaria|m[eé]dic|terapia|psic|rem[eé]dio|hospital|odonto|dentista|exame/i;

export const RUMO_TOTAL_KEY = "total:dia_a_dia";
const UNCATEGORIZED = "__none__";

export interface RumoWeekPoint {
  week_start: string;
  spend: number;
  tx_count: number;
  merchants: number;
  /** Gasto de lançamentos fora da curva da própria categoria (não entra em `spend`). */
  extraordinary: number;
  /** Soma de ln(valor) das compras (uso interno do detector de ticket). */
  log_sum: number;
  /** Soma de ln(valor)² das compras (uso interno do detector de ticket). */
  log_sq: number;
  /** Parte de `spend` paga no cartão de crédito (para notar fatura ainda não importada). */
  card_spend?: number;
}

export type RumoIneligibleReason = "estrutural" | "sensivel" | "pouco_ativa" | "sem_categoria" | "contexto" | null;

export interface RumoSeries {
  key: string;
  label: string;
  scope: "category" | "total";
  category_id: string | null;
  eligible: boolean;
  ineligible_reason: RumoIneligibleReason;
  points: RumoWeekPoint[];
}

export interface RumoSignals {
  version: string;
  as_of: string;
  /** Segundas-feiras das semanas fechadas, da mais antiga para a mais recente. */
  weeks: string[];
  series: RumoSeries[];
  /** Gasto sem categoria por semana (usado para descontar confiança). */
  uncategorized_by_week: number[];
  /** Compras no cartão de crédito por semana, em todas as categorias (cobertura de dados). */
  card_tx_by_week?: number[];
}

export interface RumoCause {
  kind: "frequencia" | "ticket" | "lugares_novos" | "lugares_que_sairam" | "misto";
  frequency_effect: number;
  ticket_effect: number;
  new_merchants_effect: number;
  lost_merchants_effect: number;
  residual: number;
  window_weeks: number;
  drivers: { label: string; merchant: string | null; amount: number; detail: string }[];
}

export interface RumoFact {
  version: string;
  series_key: string;
  label: string;
  scope: "category" | "total";
  category_id: string | null;
  direction: "up" | "down";
  split_week: string;
  detected_week: string;
  before_weekly: number;
  after_weekly: number;
  rel_change: number | null;
  monthly_delta: number;
  next_12_months_delta: number;
  weeks_persisted: number;
  baseline_weeks: number;
  stat: number;
  /** Canal que mais pesou: gasto total, frequência de compras ou valor por compra. */
  driver: RumoDriver;
  p_value: number;
  uncategorized_share: number;
  confidence: number;
  /** A mesma mudança já aparecia na rodada da semana anterior. */
  confirmed: boolean;
  shown_eligible: boolean;
  /**
   * confirmada = pode ser mostrada como mudança; possivel = aviso cedo, com confiança menor,
   * dito como "pode estar mudando"; candidata = guardada, não mostrada.
   */
  tier: "confirmada" | "possivel" | "candidata";
  /** A queda pode ser só fatura de cartão ainda não importada (não é mostrada). */
  data_gap: boolean;
  cause: RumoCause | null;
  verify_on: string;
}

export interface RumoVerification {
  status: "held" | "reverted" | "pending";
  weeks_checked: number;
  observed_weekly: number | null;
}

// ---------------------------------------------------------------------------
// Datas
// ---------------------------------------------------------------------------

/** Segunda-feira da semana de `date` (YYYY-MM-DD). */
export function rumoWeekStart(date: string): string {
  const d = new Date(`${date.slice(0, 10)}T12:00:00Z`);
  const dow = d.getUTCDay(); // 0 = domingo
  const back = dow === 0 ? 6 : dow - 1;
  return shiftDays(date.slice(0, 10), -back);
}

function weeksBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / (7 * 86400000));
}

/** Última segunda-feira cuja semana já fechou até `asOf` (inclusive). */
function lastClosedWeekStart(asOf: string): string {
  const ws = rumoWeekStart(asOf);
  return shiftDays(asOf, 0) >= shiftDays(ws, 6) ? ws : shiftDays(ws, -7);
}

// ---------------------------------------------------------------------------
// Aleatoriedade com semente (permutações reproduzíveis)
// ---------------------------------------------------------------------------

export function rumoRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rumoHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// Sinais semanais
// ---------------------------------------------------------------------------

export interface RumoSignalsInput {
  txs: TransactionRow[];
  categoryNames?: Record<string, string>;
  asOf: string;
  /** Quantas semanas fechadas guardar (padrão 78). */
  maxWeeks?: number;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Teto de um lançamento comum da categoria: acima disso é fora da curva. */
function extraordinaryThreshold(amounts: number[]): number {
  const sorted = amounts.filter((a) => a > 0).sort((a, b) => a - b);
  if (sorted.length < 8) return Number.POSITIVE_INFINITY;
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  return Math.max(300, q3 + 3 * (q3 - q1));
}

export function buildRumoSignals(input: RumoSignalsInput): RumoSignals {
  const names = input.categoryNames ?? {};
  const lastWeek = lastClosedWeekStart(input.asOf);
  const lastDay = shiftDays(lastWeek, 6);
  const attribution = buildRefundAttribution(input.txs);

  // Lançamentos de consumo até o fim da última semana fechada.
  type Entry = { week: string; cat: string; amount: number; merchant: string; card: boolean };
  const entries: Entry[] = [];
  let firstWeek: string | null = null;
  for (const t of input.txs) {
    const day = (t.occurred_at ?? "").slice(0, 10);
    if (!day || day > lastDay) continue;
    const amount = behavioralMetricAmount(t, "expense");
    if (amount === 0) continue;
    const cat = effectiveCategoryId(t, attribution) ?? UNCATEGORIZED;
    const week = rumoWeekStart(day);
    if (!firstWeek || week < firstWeek) firstWeek = week;
    const merchant = String(
      (t as { merchant_name?: string | null }).merchant_name ?? t.description ?? "",
    )
      .trim()
      .toLowerCase()
      .slice(0, 40);
    const card = Boolean((t as { credit_card_id?: string | null }).credit_card_id) ||
      String((t as { payment_method?: string | null }).payment_method ?? "") === "credit_card";
    entries.push({ week, cat, amount, merchant, card });
  }

  const maxWeeks = input.maxWeeks ?? 78;
  const weeks: string[] = [];
  if (firstWeek) {
    let w = lastWeek;
    while (w >= firstWeek && weeks.length < maxWeeks) {
      weeks.unshift(w);
      w = shiftDays(w, -7);
    }
  }
  const weekIndex = new Map(weeks.map((w, i) => [w, i]));

  // Teto de lançamento comum por categoria, só com o que já aconteceu.
  const amountsByCat = new Map<string, number[]>();
  for (const e of entries) {
    if (e.amount <= 0) continue;
    const list = amountsByCat.get(e.cat) ?? [];
    list.push(e.amount);
    amountsByCat.set(e.cat, list);
  }
  const thresholdByCat = new Map<string, number>();
  for (const [cat, list] of amountsByCat) thresholdByCat.set(cat, extraordinaryThreshold(list));

  const blank = (): RumoWeekPoint[] =>
    weeks.map((w) => ({ week_start: w, spend: 0, tx_count: 0, merchants: 0, extraordinary: 0, log_sum: 0, log_sq: 0, card_spend: 0 }));
  const perCat = new Map<string, RumoWeekPoint[]>();
  const merchantSets = new Map<string, Set<string>[]>();
  const totalPoints = blank();
  const totalMerchants: Set<string>[] = weeks.map(() => new Set());
  const uncategorized = weeks.map(() => 0);
  const cardTx = weeks.map(() => 0);

  const flexOf = (cat: string): RumoIneligibleReason => {
    if (cat === UNCATEGORIZED) return "sem_categoria";
    const name = names[cat] ?? "";
    if (SENSITIVE_RX.test(name)) return "sensivel";
    if (classifyFlexibility(name) === "estrutural") return "estrutural";
    return null;
  };

  for (const e of entries) {
    const i = weekIndex.get(e.week);
    if (i === undefined) continue;
    if (!perCat.has(e.cat)) {
      perCat.set(e.cat, blank());
      merchantSets.set(e.cat, weeks.map(() => new Set()));
    }
    const p = perCat.get(e.cat)![i];
    if (e.card && e.amount > 0) cardTx[i] += 1;
    const isExtra = e.amount > (thresholdByCat.get(e.cat) ?? Number.POSITIVE_INFINITY);
    if (isExtra) {
      p.extraordinary = round2(p.extraordinary + e.amount);
      continue;
    }
    p.spend = round2(p.spend + e.amount);
    if (e.card) p.card_spend = round2((p.card_spend ?? 0) + e.amount);
    const ln = e.amount > 0 ? Math.log(e.amount) : 0;
    if (e.amount > 0) {
      p.tx_count += 1;
      p.log_sum += ln;
      p.log_sq += ln * ln;
    }
    if (e.merchant) merchantSets.get(e.cat)![i].add(e.merchant);
    if (e.cat === UNCATEGORIZED) {
      uncategorized[i] = round2(uncategorized[i] + e.amount);
    } else if (flexOf(e.cat) === null) {
      const tp = totalPoints[i];
      tp.spend = round2(tp.spend + e.amount);
      if (e.card) tp.card_spend = round2((tp.card_spend ?? 0) + e.amount);
      if (e.amount > 0) {
        tp.tx_count += 1;
        tp.log_sum += ln;
        tp.log_sq += ln * ln;
      }
      if (e.merchant) totalMerchants[i].add(e.merchant);
    }
  }

  const series: RumoSeries[] = [];
  const recent = Math.min(52, weeks.length);
  for (const [cat, points] of perCat) {
    points.forEach((p, i) => {
      p.merchants = merchantSets.get(cat)![i].size;
      p.spend = Math.max(0, p.spend);
    });
    let reason = flexOf(cat);
    if (!reason) {
      const active = points.slice(-recent).filter((p) => p.spend > 0).length;
      if (recent === 0 || active / recent < RUMO_PARAMS.minActiveShare) reason = "pouco_ativa";
    }
    series.push({
      key: `cat:${cat}`,
      label: cat === UNCATEGORIZED ? "Sem categoria" : (names[cat] ?? "Categoria removida"),
      scope: "category",
      category_id: cat === UNCATEGORIZED ? null : cat,
      eligible: reason === null,
      ineligible_reason: reason,
      points,
    });
  }
  totalPoints.forEach((p, i) => {
    p.merchants = totalMerchants[i].size;
    p.spend = Math.max(0, p.spend);
  });
  series.sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));
  series.unshift({
    key: RUMO_TOTAL_KEY,
    label: "Consumo do dia a dia",
    scope: "total",
    category_id: null,
    // v1 deixava a soma só como contexto. v2 detecta nela também: uma queda espalhada
    // por várias categorias (nenhuma passa sozinha) só aparece aqui.
    eligible: RUMO_PARAMS.detectTotal && weeks.length > 0,
    ineligible_reason: RUMO_PARAMS.detectTotal ? null : "contexto",
    points: totalPoints,
  });

  return {
    version: RUMO_VERSION,
    as_of: input.asOf.slice(0, 10),
    weeks,
    series,
    uncategorized_by_week: uncategorized,
    card_tx_by_week: cardTx,
  };
}

// ---------------------------------------------------------------------------
// Detector de mudança de patamar
// ---------------------------------------------------------------------------

function mean(values: number[]): number {
  return values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0;
}

/** Semanas de uma série no formato que o detector usa. */
export interface RumoWeekly {
  /** Gasto líquido da semana. */
  spend: number[];
  /** Compras (lançamentos positivos) da semana. */
  count: number[];
  /** Soma de ln(valor) das compras da semana. */
  logSum: number[];
  /** Soma de ln(valor)² das compras da semana. */
  logSq: number[];
}

export type RumoDriver = "gasto" | "frequencia" | "ticket";

export interface RumoSplit {
  /** Índice (na série) da primeira semana depois do corte. */
  k: number;
  before: number[];
  after: number[];
  /** Maior |z| entre os três canais que concordam com a direção do gasto. */
  stat: number;
  driver: RumoDriver;
  z_spend: number;
  z_frequency: number;
  z_ticket: number;
}

function prefixOf(values: number[]): Float64Array {
  const out = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) out[i + 1] = out[i] + values[i];
  return out;
}

/**
 * Estatísticas de cada corte candidato, em três canais:
 *   - gasto: diferença de médias semanais sobre o desvio-padrão agrupado;
 *   - frequência: taxa de compras por semana (Poisson com sobredispersão);
 *   - ticket: média de ln(valor) por compra (t com variância agrupada).
 * Um canal só conta se apontar para o mesmo lado do gasto. Somas acumuladas
 * deixam cada corte em O(1), o que permite o teste de permutação semanal.
 */
function splitStats(
  w: RumoWeekly,
  visit: (k: number, lo: number, stat: number, driver: RumoDriver, z: [number, number, number]) => void,
  minAfter: number = RUMO_PARAMS.minAfter,
): void {
  const n = w.spend.length;
  const S = prefixOf(w.spend);
  const SQ = prefixOf(w.spend.map((v) => v * v));
  const C = prefixOf(w.count);
  const CQ = prefixOf(w.count.map((v) => v * v));
  const L = prefixOf(w.logSum);
  const LQ = prefixOf(w.logSq);
  const firstK = Math.max(RUMO_PARAMS.minBefore, n - RUMO_PARAMS.maxLookback);
  for (let k = firstK; k <= n - minAfter; k++) {
    const lo = Math.max(0, k - RUMO_PARAMS.maxBaseline);
    const nb = k - lo;
    const na = n - k;
    const inv = Math.sqrt(1 / nb + 1 / na);

    // Gasto.
    const mb = (S[k] - S[lo]) / nb;
    const ma = (S[n] - S[k]) / na;
    const ss = Math.max(0, SQ[k] - SQ[lo] - nb * mb * mb) + Math.max(0, SQ[n] - SQ[k] - na * ma * ma);
    const sd = Math.sqrt(ss / Math.max(1, nb + na - 2));
    const floor = Math.max(1, (0.1 * (S[n] - S[lo])) / (n - lo));
    const zS = (ma - mb) / (Math.max(sd, floor) * inv);
    const sign = Math.sign(ma - mb);

    // Frequência.
    let zF = 0;
    const cb = C[k] - C[lo];
    const ca = C[n] - C[k];
    if (cb + ca >= 6) {
      const rb = cb / nb;
      const ra = ca / na;
      const cs = Math.max(0, CQ[k] - CQ[lo] - nb * rb * rb) + Math.max(0, CQ[n] - CQ[k] - na * ra * ra);
      const pooledMean = Math.max(0.05, (cb + ca) / (nb + na));
      const phi = Math.max(1, cs / Math.max(1, nb + na - 2) / pooledMean);
      zF = (ra - rb) / Math.sqrt(phi * pooledMean * (1 / nb + 1 / na));
    }

    // Ticket (escala log: "a mesma compra ficou mais cara/barata").
    let zT = 0;
    if (cb >= 6 && ca >= 3) {
      const lb = (L[k] - L[lo]) / cb;
      const la = (L[n] - L[k]) / ca;
      const ls = Math.max(0, LQ[k] - LQ[lo] - cb * lb * lb) + Math.max(0, LQ[n] - LQ[k] - ca * la * la);
      const vp = Math.max(0.05, ls / Math.max(1, cb + ca - 2));
      zT = (la - lb) / Math.sqrt(vp * (1 / cb + 1 / ca));
    }

    // O gasto é frequência × ticket: com compras suficientes, os dois canais
    // dizem a mesma coisa com menos ruído e o gasto vira só filtro de efeito.
    const hasDrivers = cb + ca >= 6;
    let stat = hasDrivers ? 0 : Math.abs(zS);
    let driver: RumoDriver = "gasto";
    if (Math.sign(zF) === sign && Math.abs(zF) > stat) {
      stat = Math.abs(zF);
      driver = "frequencia";
    }
    if (Math.sign(zT) === sign && Math.abs(zT) > stat) {
      stat = Math.abs(zT);
      driver = "ticket";
    }
    // Frequência e ticket são quase independentes (gasto = compras × valor): quando os
    // dois andam para o mesmo lado, somar as evidências dá mais poder sem inventar sinal.
    // O teste de permutação usa a mesma regra, então o p continua honesto.
    if (RUMO_PARAMS.combineChannels && Math.sign(zF) === sign && Math.sign(zT) === sign && zF !== 0 && zT !== 0) {
      const combined = (Math.abs(zF) + Math.abs(zT)) / Math.SQRT2;
      if (combined > stat) stat = combined;
    }
    visit(k, lo, stat, driver, [zS, zF, zT]);
  }
}

function maxStat(w: RumoWeekly, minAfter: number): number {
  let best = 0;
  splitStats(w, (_k, _lo, stat) => {
    if (stat > best) best = stat;
  }, minAfter);
  return best;
}

function passesEffectFilters(split: RumoSplit): boolean {
  // O gasto em si também precisa ter se movido de forma clara: frequência ou
  // ticket sozinhos, sem reflexo no gasto, costumam ser ruído.
  if (Math.abs(split.z_spend) < RUMO_PARAMS.minSpendZ) return false;
  const b = mean(split.before);
  const a = mean(split.after);
  const delta = a - b;
  if (Math.abs(delta) * (52 / 12) < RUMO_PARAMS.minMonthlyDelta) return false;
  if (b > 0 && Math.abs(delta) / b < RUMO_PARAMS.minRelChange) return false;
  const mid = (a + b) / 2;
  const onNewSide = (v: number) => (delta > 0 ? v > mid : v < mid);
  // Sustentada = as duas metades do período novo e as últimas 4 semanas ficam
  // do lado novo. (Contar semana a semana reprovava mudança real: semana de
  // gasto é muito variável mesmo depois de mudar de patamar.)
  const half = Math.floor(split.after.length / 2);
  if (!onNewSide(mean(split.after.slice(0, half))) || !onNewSide(mean(split.after.slice(half)))) return false;
  const tail = split.after.slice(-Math.min(4, split.after.length));
  return onNewSide(mean(tail));
}

export interface RumoShift {
  split: RumoSplit;
  p_value: number;
}

function sliceWeekly(w: RumoWeekly, from: number, to?: number): RumoWeekly {
  return {
    spend: w.spend.slice(from, to),
    count: w.count.slice(from, to),
    logSum: w.logSum.slice(from, to),
    logSq: w.logSq.slice(from, to),
  };
}

/** Série semanal só com o gasto (frequência e ticket ficam neutros). */
export function rumoWeeklyFromSpend(spend: number[]): RumoWeekly {
  return { spend, count: spend.map(() => 0), logSum: spend.map(() => 0), logSq: spend.map(() => 0) };
}

/**
 * Melhor mudança sustentada numa série semanal, ou null. `p_value` compara a
 * estatística observada com a de semanas embaralhadas (cada semana leva junto
 * as suas compras), refazendo a busca do corte em cada embaralhamento.
 */
export function detectRumoShift(
  weekly: RumoWeekly,
  seed: number,
  opts: { minAfter?: number; stopAbove?: number } = {},
): RumoShift | null {
  const minAfter = opts.minAfter ?? RUMO_PARAMS.minAfter;
  const total = weekly.spend.length;
  if (total < RUMO_PARAMS.minBefore + minAfter) return null;
  const offset = Math.max(0, total - (RUMO_PARAMS.maxBaseline + RUMO_PARAMS.maxLookback));
  const win = sliceWeekly(weekly, offset);
  const candidates: RumoSplit[] = [];
  splitStats(win, (k, lo, stat, driver, z) => {
    const split: RumoSplit = {
      k,
      before: win.spend.slice(lo, k),
      after: win.spend.slice(k),
      stat,
      driver,
      z_spend: z[0],
      z_frequency: z[1],
      z_ticket: z[2],
    };
    if (passesEffectFilters(split)) candidates.push(split);
  }, minAfter);
  if (candidates.length === 0) return null;
  const best = candidates.reduce((x, y) => (y.stat > x.stat ? y : x));

  const rng = rumoRng(seed);
  const n = win.spend.length;
  const order = Array.from({ length: n }, (_, i) => i);
  const perm: RumoWeekly = { spend: new Array(n), count: new Array(n), logSum: new Array(n), logSq: new Array(n) };
  let atLeast = 0;
  for (let r = 0; r < RUMO_PARAMS.permutations; r++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (let i = 0; i < n; i++) {
      const o = order[i];
      perm.spend[i] = win.spend[o];
      perm.count[i] = win.count[o];
      perm.logSum[i] = win.logSum[o];
      perm.logSq[i] = win.logSq[o];
    }
    if (maxStat(perm, minAfter) >= best.stat) atLeast += 1;
    // Parada antecipada: quando já é certo que p passa do limite que interessa a quem
    // chamou, o resto das permutações não muda a decisão (o p devolvido é um piso, acima
    // do limite). Corta o custo das séries sem mudança, que são a maioria.
    if (opts.stopAbove !== undefined && (atLeast + 1) / (RUMO_PARAMS.permutations + 1) > opts.stopAbove) break;
  }
  const p = (atLeast + 1) / (RUMO_PARAMS.permutations + 1);
  return { split: { ...best, k: best.k + offset }, p_value: p };
}

// ---------------------------------------------------------------------------
// Causa e fatos
// ---------------------------------------------------------------------------

function causeFor(
  txs: TransactionRow[],
  series: RumoSeries,
  splitWeek: string,
  lastWeek: string,
  categoryNames: Record<string, string>,
  aliases: MerchantAliasRow[],
  driver: RumoDriver,
): RumoCause | null {
  const afterWeeks = Math.min(12, weeksBetween(splitWeek, lastWeek) + 1);
  if (afterWeeks < 1) return null;
  const period = { from: splitWeek, to: shiftDays(splitWeek, afterWeeks * 7 - 1) };
  const comparisonPeriod = { from: shiftDays(splitWeek, -afterWeeks * 7), to: shiftDays(splitWeek, -1) };
  let scoped = txs;
  if (series.scope === "category") {
    const attribution = buildRefundAttribution(txs);
    scoped = txs.filter((t) => effectiveCategoryId(t, attribution) === series.category_id);
  } else {
    const names = categoryNames;
    scoped = txs.filter((t) => {
      const c = t.category_id;
      if (!c) return false;
      const n = names[c] ?? "";
      return !SENSITIVE_RX.test(n) && classifyFlexibility(n) !== "estrutural";
    });
  }
  const env = computeBehaviorChange({ txs: scoped, period, comparisonPeriod, categoryNames, aliases });
  const f = env.facts;
  const effects: [RumoCause["kind"], number][] = [
    ["frequencia", f.frequency_effect],
    ["ticket", f.ticket_effect],
    ["lugares_novos", f.new_merchants_effect],
    ["lugares_que_sairam", f.lost_merchants_effect],
  ];
  const total = effects.reduce((s, [, v]) => s + Math.abs(v), 0);
  const top = effects.reduce((x, y) => (Math.abs(y[1]) > Math.abs(x[1]) ? y : x));
  // O canal estatístico que sustentou a mudança manda; a decomposição por
  // estabelecimento só decide quando o próprio gasto foi o canal.
  const kind: RumoCause["kind"] =
    driver === "frequencia" || driver === "ticket"
      ? driver
      : total > 0 && Math.abs(top[1]) / total >= 0.5
        ? top[0]
        : "misto";
  return {
    kind,
    frequency_effect: f.frequency_effect,
    ticket_effect: f.ticket_effect,
    new_merchants_effect: f.new_merchants_effect,
    lost_merchants_effect: f.lost_merchants_effect,
    residual: f.residual,
    window_weeks: afterWeeks,
    drivers: (env.drivers ?? []).slice(0, 3).map((d) => ({
      label: d.label,
      merchant: d.merchant,
      amount: d.amount,
      detail: d.detail,
    })),
  };
}

export function rumoWeeklyOf(series: RumoSeries): RumoWeekly {
  // No total do dia a dia o "ticket" mistura categorias: se uma categoria cara some por
  // uma semana (fatura ainda não importada), o valor médio cai sem ninguém ter mudado de
  // hábito. Ali só valem o gasto e a quantidade de compras.
  const mixed = series.scope === "total";
  return {
    spend: series.points.map((p) => p.spend),
    count: series.points.map((p) => p.tx_count),
    logSum: series.points.map((p) => (mixed ? 0 : p.log_sum)),
    logSq: series.points.map((p) => (mixed ? 0 : p.log_sq)),
  };
}

export interface RumoDetectInput {
  txs: TransactionRow[];
  asOf: string;
  categoryNames?: Record<string, string>;
  aliases?: MerchantAliasRow[];
  /** Sinais já montados para o mesmo `asOf` (evita refazer). */
  signals?: RumoSignals;
  /** Pular a causa (mais rápido; usado na bateria sintética e na repetição do histórico). */
  skipCause?: boolean;
}

function windowMean(values: number[], from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += values[i] ?? 0;
  return to > from ? sum / (to - from) : 0;
}

/**
 * Fatura de cartão ainda não importada: as compras no cartão (em todas as categorias)
 * quase sumiram depois do corte, e sem o cartão a queda da série não passa nos filtros.
 * Nesse caso a "queda" pode ser só dado faltando: o fato fica guardado e não é mostrado.
 */
function cardGapExplains(signals: RumoSignals, series: RumoSeries, lo: number, k: number, n: number): boolean {
  const cardTx = signals.card_tx_by_week;
  if (!cardTx) return false;
  const before = windowMean(cardTx, lo, k);
  const after = windowMean(cardTx, k, n);
  if (before < RUMO_PARAMS.cardGapMinBaseline || after > (1 - RUMO_PARAMS.cardGapDrop) * before) return false;
  const nonCard = series.points.map((p) => p.spend - (p.card_spend ?? 0));
  const b = windowMean(nonCard, lo, k);
  const a = windowMean(nonCard, k, n);
  const delta = a - b;
  const passes =
    delta < 0 &&
    Math.abs(delta) * (52 / 12) >= RUMO_PARAMS.minMonthlyDelta &&
    (b <= 0 || Math.abs(delta) / b >= RUMO_PARAMS.minRelChange);
  return !passes;
}

/**
 * Semanas finais em que a fatura do cartão ainda não chegou: o cartão costumava ter
 * compras toda semana e, de repente, as últimas semanas têm bem menos. Essas semanas
 * ficam de fora das séries que dependem do cartão até a fatura ser importada, em vez de
 * virarem "você gastou menos".
 */
export function rumoCardIncompleteTail(signals: RumoSignals): number {
  const cardTx = signals.card_tx_by_week;
  if (!cardTx || cardTx.length < 12) return 0;
  const n = cardTx.length;
  const base = windowMean(cardTx, Math.max(0, n - 32), n - 6);
  if (base < RUMO_PARAMS.cardGapMinBaseline) return 0;
  let tail = 0;
  while (tail < 8 && n - 1 - tail >= 0 && cardTx[n - 1 - tail] < (1 - RUMO_PARAMS.cardGapDrop) * base) tail++;
  return tail;
}

function cardShareOf(series: RumoSeries): number {
  let card = 0;
  let all = 0;
  for (const p of series.points) {
    card += p.card_spend ?? 0;
    all += p.spend;
  }
  return all > 0 ? card / all : 0;
}

export function detectRumoFacts(input: RumoDetectInput): RumoFact[] {
  const names = input.categoryNames ?? {};
  const signals = input.signals ?? buildRumoSignals({ txs: input.txs, categoryNames: names, asOf: input.asOf });
  const weeks = signals.weeks;
  if (weeks.length === 0) return [];
  const lastWeek = weeks[weeks.length - 1];
  const facts: RumoFact[] = [];
  const cardTail = rumoCardIncompleteTail(signals);

  for (const series of signals.series) {
    if (!series.eligible) continue;
    const full = rumoWeeklyOf(series);
    const tail = cardTail > 0 && cardShareOf(series) >= 0.15 ? cardTail : 0;
    const weekly = tail > 0 ? sliceWeekly(full, 0, -tail) : full;
    const nEff = weekly.spend.length;
    const seed = rumoHash(`${series.key}|${lastWeek}`);
    const stopAbove = Math.max(RUMO_PARAMS.maxPValue, RUMO_PARAMS.confirmPValue, RUMO_PARAMS.earlyPValue);
    let shift = detectRumoShift(weekly, seed, { stopAbove });
    let early = false;
    if (!shift || shift.p_value > RUMO_PARAMS.maxPValue) {
      // Aviso cedo: com 3 semanas depois do corte e p mais folgado, sem confirmação.
      // Vira "possível mudança" (dita com cautela); a confirmação vem nas semanas seguintes.
      const e = detectRumoShift(weekly, seed, { minAfter: RUMO_PARAMS.earlyMinAfter, stopAbove: RUMO_PARAMS.earlyPValue });
      if (!e || e.p_value > RUMO_PARAMS.earlyPValue) continue;
      shift = e;
      early = true;
    }
    const { split } = shift;
    // Confirmação: a mesma mudança (direção e corte ±2 semanas) já aparecia nas
    // rodadas das semanas anteriores. Ruído raramente se repete semanas seguidas.
    const sameDir = (s: RumoSplit) => Math.sign(mean(s.after) - mean(s.before));
    let confirmed = !early;
    for (let back = 1; back <= RUMO_PARAMS.confirmWeeks && confirmed; back++) {
      const prev = detectRumoShift(
        sliceWeekly(weekly, 0, -back),
        rumoHash(`${series.key}|${weeks[nEff - 1 - back] ?? ""}`),
        { stopAbove: RUMO_PARAMS.confirmPValue },
      );
      confirmed =
        !!prev &&
        prev.p_value <= RUMO_PARAMS.confirmPValue &&
        sameDir(prev.split) === sameDir(split) &&
        Math.abs(prev.split.k - split.k) <= 2;
    }
    const before = round2(mean(split.before));
    const after = round2(mean(split.after));
    const splitWeek = weeks[split.k];
    const delta = after - before;

    const lo = split.k - split.before.length;
    let unc = 0;
    let cat = 0;
    for (let i = lo; i < nEff; i++) {
      unc += Math.max(0, signals.uncategorized_by_week[i] ?? 0);
      cat += Math.max(0, signals.series[0].points[i]?.spend ?? 0);
    }
    const uncShare = unc + cat > 0 ? unc / (unc + cat) : 0;
    // A soma do dia a dia nos usuários sintéticos ainda erra demais para virar mudança
    // confirmada (somava ~4 pontos de alarme falso): por ora ela só vira "possível mudança".
    const totalOnlyPossible = series.scope === "total" && RUMO_PARAMS.totalOnlyPossible;
    const dataGap = delta < 0 && cardGapExplains(signals, series, lo, split.k, nEff);
    const confidence = Math.round(
      100 *
        (1 - shift.p_value) *
        Math.min(1, split.after.length / 6) *
        Math.min(1, split.before.length / 12) *
        (1 - Math.min(0.6, uncShare)),
    );

    facts.push({
      version: RUMO_VERSION,
      series_key: series.key,
      label: series.label,
      scope: series.scope,
      category_id: series.category_id,
      direction: delta > 0 ? "up" : "down",
      split_week: splitWeek,
      detected_week: lastWeek,
      before_weekly: before,
      after_weekly: after,
      rel_change: before > 0 ? round2(delta / before) : null,
      monthly_delta: round2((delta * 52) / 12),
      next_12_months_delta: round2(delta * 52),
      weeks_persisted: split.after.length,
      baseline_weeks: split.before.length,
      stat: round2(split.stat),
      driver: split.driver,
      p_value: round2(shift.p_value * 1000) / 1000,
      uncategorized_share: round2(uncShare),
      confidence,
      confirmed,
      shown_eligible: !dataGap && !totalOnlyPossible && confirmed && confidence >= RUMO_PARAMS.showConfidence,
      tier: dataGap
        ? "candidata"
        : confirmed && confidence >= RUMO_PARAMS.showConfidence
          ? totalOnlyPossible
            ? "possivel"
            : "confirmada"
          : shift.p_value <= RUMO_PARAMS.earlyPValue &&
              split.after.length >= RUMO_PARAMS.earlyMinAfter &&
              split.after.length <= RUMO_PARAMS.earlyMaxAfter &&
              split.after.every((v) => Math.sign(v - before) === Math.sign(delta))
            ? "possivel"
            : "candidata",
      data_gap: dataGap,
      cause: input.skipCause ? null : causeFor(input.txs, series, splitWeek, lastWeek, names, input.aliases ?? [], split.driver),
      verify_on: shiftDays(lastWeek, 7 * RUMO_PARAMS.verifyAfterWeeks + 6),
    });
  }
  facts.sort((a, b) => b.confidence - a.confidence || Math.abs(b.monthly_delta) - Math.abs(a.monthly_delta));
  return facts;
}

/**
 * Confere se uma mudança se manteve: nas semanas fechadas depois da detecção,
 * o gasto médio precisa seguir do mesmo lado e manter ao menos metade do efeito.
 */
export function verifyRumoFact(
  fact: Pick<RumoFact, "series_key" | "detected_week" | "before_weekly" | "after_weekly">,
  signals: RumoSignals,
  maxWeeks = 8,
): RumoVerification {
  const series = signals.series.find((s) => s.key === fact.series_key);
  if (!series) return { status: "pending", weeks_checked: 0, observed_weekly: null };
  const later = series.points.filter((p) => p.week_start > fact.detected_week).slice(0, maxWeeks);
  if (later.length < RUMO_PARAMS.verifyAfterWeeks) {
    return { status: "pending", weeks_checked: later.length, observed_weekly: null };
  }
  const observed = round2(mean(later.map((p) => p.spend)));
  const effect = fact.after_weekly - fact.before_weekly;
  const kept = observed - fact.before_weekly;
  const held = Math.sign(kept) === Math.sign(effect) && Math.abs(kept) >= 0.5 * Math.abs(effect);
  return { status: held ? "held" : "reverted", weeks_checked: later.length, observed_weekly: observed };
}

// ---------------------------------------------------------------------------
// Repetição do histórico (como o motor teria agido semana a semana)
// ---------------------------------------------------------------------------

export interface RumoReplayDetection {
  series_key: string;
  label: string;
  direction: "up" | "down";
  split_week: string;
  detected_week: string;
  lag_weeks: number;
  monthly_delta: number;
  confidence: number;
  shown_eligible: boolean;
  /** Melhor nível que a mudança atingiu ao longo da repetição. */
  tier: RumoFact["tier"];
  /** Semana em que virou "confirmada" (null = nunca). */
  confirmed_week: string | null;
  data_gap: boolean;
  verification: RumoVerification;
}

export interface RumoReplaySummary {
  version: string;
  weeks_replayed: number;
  detections: number;
  shown: number;
  /** Ficaram só como "possível mudança" (nunca confirmadas). */
  early: number;
  /** Quedas guardadas por suspeita de fatura de cartão não importada. */
  data_gap: number;
  held: number;
  reverted: number;
  pending: number;
  /** Entre as mostráveis já conferidas, quantas não se mantiveram. */
  shown_false_alarm_rate: number | null;
  median_lag_weeks: number | null;
}

const TIER_RANK: Record<RumoFact["tier"], number> = { candidata: 0, possivel: 1, confirmada: 2 };

export function replayRumo(input: {
  txs: TransactionRow[];
  from: string;
  to: string;
  categoryNames?: Record<string, string>;
}): { detections: RumoReplayDetection[]; summary: RumoReplaySummary } {
  const names = input.categoryNames ?? {};
  const finalSignals = buildRumoSignals({ txs: input.txs, categoryNames: names, asOf: input.to });
  const detections: RumoReplayDetection[] = [];
  let weeksReplayed = 0;
  let asOf = shiftDays(rumoWeekStart(input.from), 6);
  while (asOf <= input.to) {
    weeksReplayed += 1;
    const facts = detectRumoFacts({ txs: input.txs, asOf, categoryNames: names, skipCause: true });
    for (const f of facts) {
      const dup = detections.find(
        (d) =>
          d.series_key === f.series_key &&
          d.direction === f.direction &&
          Math.abs(weeksBetween(d.split_week, f.split_week)) <= 8,
      );
      if (dup) {
        // A mesma mudança vista de novo: só sobe de nível (possível → confirmada).
        if (TIER_RANK[f.tier] > TIER_RANK[dup.tier]) {
          dup.tier = f.tier;
          dup.data_gap = f.data_gap;
          dup.confidence = Math.max(dup.confidence, f.confidence);
          if (f.shown_eligible && !dup.shown_eligible) {
            dup.shown_eligible = true;
            dup.confirmed_week = f.detected_week;
            dup.monthly_delta = f.monthly_delta;
            dup.verification = verifyRumoFact(f, finalSignals);
          }
        }
        continue;
      }
      detections.push({
        series_key: f.series_key,
        label: f.label,
        direction: f.direction,
        split_week: f.split_week,
        detected_week: f.detected_week,
        lag_weeks: weeksBetween(f.split_week, f.detected_week) + 1,
        monthly_delta: f.monthly_delta,
        confidence: f.confidence,
        shown_eligible: f.shown_eligible,
        tier: f.tier,
        confirmed_week: f.shown_eligible ? f.detected_week : null,
        data_gap: f.data_gap,
        verification: verifyRumoFact(f, finalSignals),
      });
    }
    asOf = shiftDays(asOf, 7);
  }
  const shown = detections.filter((d) => d.shown_eligible);
  const shownChecked = shown.filter((d) => d.verification.status !== "pending");
  const lags = detections.map((d) => d.lag_weeks);
  return {
    detections,
    summary: {
      version: RUMO_VERSION,
      weeks_replayed: weeksReplayed,
      detections: detections.length,
      shown: shown.length,
      early: detections.filter((d) => d.tier === "possivel").length,
      data_gap: detections.filter((d) => d.data_gap).length,
      held: detections.filter((d) => d.verification.status === "held").length,
      reverted: detections.filter((d) => d.verification.status === "reverted").length,
      pending: detections.filter((d) => d.verification.status === "pending").length,
      shown_false_alarm_rate: shownChecked.length
        ? round2(shownChecked.filter((d) => d.verification.status === "reverted").length / shownChecked.length)
        : null,
      median_lag_weeks: lags.length ? medianOf(lags) : null,
    },
  };
}
