// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Motor do Ticket Alimentação (`benefit_wallet.v1`). Puro e determinístico: sem consulta, sem LLM.
// Benefício NÃO é renda nem caixa livre: este motor só enxerga a carteira do benefício (contexto separado do livro-razão).
//
// Modelo: crédito fixo (`monthly_credit`) em data certa (`credit_day`), com sobra que acumula (`carries_over`) ou não.
// O saldo é ancorado na última LEITURA de saldo informada; depois dela entram os gastos lançados e os créditos
// (os explícitos e os previstos pela data do crédito, que não precisam ser lançados à mão).
//
// Competência do crédito (`benefit_wallet.v2`): cada crédito pertence ao ciclo que ele paga, não ao dia em que caiu.
// Recarga que cai antes do dia previsto (ex.: empresa antecipa a de 27/12 para 18/12 por causa das festas) é dinheiro
// do PRÓXIMO ciclo: fica guardada à parte e só entra no saldo do ciclo no dia previsto. Assim o ciclo atual não parece
// "rico" e o dia previsto não conta a recarga duas vezes. O mesmo vale para quem informa a competência à mão.
// Datas civis `YYYY-MM-DD` (sem fuso).

export const BENEFIT_ENGINE_VERSION = "benefit_wallet.v2";

export type BenefitKind = "credit" | "spend" | "balance_reading" | "adjustment";

export interface BenefitWalletConfig {
  monthly_credit: number;
  /** 1–31. Em mês mais curto, vale o último dia do mês. */
  credit_day: number;
  carries_over: boolean;
}

export interface BenefitEntry {
  id: string;
  kind: BenefitKind;
  amount: number;
  occurred_on: string;
  merchant?: string | null;
  /** Só crédito: dia previsto da recarga que ele paga, informado pela pessoa. Vazio = o motor deduz. */
  reference_on?: string | null;
}

const DAY_MS = 86_400_000;
const parse = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const benefitAddDays = (iso: string, n: number) => fmt(parse(iso) + n * DAY_MS);
export const daysBetween = (from: string, to: string) => Math.round((parse(to) - parse(from)) / DAY_MS);
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const daysInMonth = (year: number, month0: number) => new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();

/** Data do crédito num mês (0-based), com o dia limitado ao tamanho do mês. */
export function creditDateInMonth(year: number, month0: number, creditDay: number): string {
  return fmt(Date.UTC(year, month0, Math.min(Math.max(1, creditDay), daysInMonth(year, month0))));
}

/** Datas de crédito em (after, upTo]. */
export function creditDatesBetween(creditDay: number, after: string, upTo: string): string[] {
  const out: string[] = [];
  let y = Number(after.slice(0, 4));
  let m = Number(after.slice(5, 7)) - 1;
  const endY = Number(upTo.slice(0, 4));
  const endM = Number(upTo.slice(5, 7)) - 1;
  while (y < endY || (y === endY && m <= endM)) {
    const c = creditDateInMonth(y, m, creditDay);
    if (c > after && c <= upTo) out.push(c);
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return out;
}

export interface CycleBounds {
  start: string;
  next: string;
  total_days: number;
  elapsed_days: number;
  days_left: number;
}

/** Ciclo atual: do último crédito (inclusive) até o próximo (exclusive). */
export function cycleBounds(creditDay: number, today: string): CycleBounds {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1;
  const thisMonth = creditDateInMonth(y, m, creditDay);
  const prevY = m === 0 ? y - 1 : y;
  const prevM = m === 0 ? 11 : m - 1;
  const nextY = m === 11 ? y + 1 : y;
  const nextM = m === 11 ? 0 : m + 1;
  const start = thisMonth <= today ? thisMonth : creditDateInMonth(prevY, prevM, creditDay);
  const next = thisMonth <= today ? creditDateInMonth(nextY, nextM, creditDay) : thisMonth;
  return {
    start,
    next,
    total_days: daysBetween(start, next),
    elapsed_days: daysBetween(start, today),
    days_left: daysBetween(today, next),
  };
}

/** Folga em torno do dia previsto em que a recarga ainda conta como "no dia" (fim de semana, feriado). */
export const CREDIT_MATCH_DAYS = 3;
/** Até quantos dias antes do dia previsto uma recarga cheia é tratada como antecipação do próximo ciclo. */
export const CREDIT_EARLY_MAX_DAYS = 20;
/** Fração mínima da recarga mensal para um crédito fora de data ser lido como a recarga antecipada (não um extra). */
export const CREDIT_EARLY_MIN_SHARE = 0.5;

/** on_time = no dia previsto (± folga); early = antes, paga o próximo ciclo; late = depois, paga um ciclo que já começou;
 *  extra = não é recarga de ciclo (bônus, estorno): conta no dia em que entrou. */
export type CreditRole = "on_time" | "early" | "late" | "extra";

export interface CreditAssignment {
  entry_id: string;
  received_on: string;
  amount: number;
  /** Dia previsto da recarga que este crédito paga (para `extra`, o próprio dia em que entrou). */
  reference_on: string;
  role: CreditRole;
  /** A competência veio da pessoa (`reference_on`), não da dedução do motor. */
  manual: boolean;
}

/** Dia previsto de recarga mais próximo de `iso` (o do mês, o do anterior ou o do seguinte). */
function nearestCreditDate(creditDay: number, iso: string): string {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7)) - 1;
  const cands = [-1, 0, 1].map((k) => {
    const mm = m + k;
    const yy = y + Math.floor(mm / 12);
    return creditDateInMonth(yy, ((mm % 12) + 12) % 12, creditDay);
  });
  return cands.reduce((best, c) => (Math.abs(daysBetween(iso, c)) < Math.abs(daysBetween(iso, best)) ? c : best), cands[0]);
}

/** Primeiro dia previsto de recarga depois de `iso` (exclusive). */
function nextCreditDateAfter(creditDay: number, iso: string): string {
  return creditDatesBetween(creditDay, iso, benefitAddDays(iso, 62))[0];
}

/**
 * A que ciclo pertence cada crédito lançado. Ordem de decisão:
 * 1. competência informada pela pessoa (`reference_on`);
 * 2. caiu no dia previsto (± `CREDIT_MATCH_DAYS`): paga aquele ciclo;
 * 3. recarga cheia (≥ metade do valor mensal) até `CREDIT_EARLY_MAX_DAYS` antes do próximo dia previsto, que ainda não
 *    tem recarga: antecipação do próximo ciclo;
 * 4. o resto é crédito extra, contado no dia em que entrou.
 * Se depois cair também a recarga no dia previsto, ela fica com o ciclo e a "antecipação" vira extra (a regra se
 * corrige sozinha, sem gravar nada).
 */
export function creditAssignments(w: Pick<BenefitWalletConfig, "credit_day" | "monthly_credit">, entries: BenefitEntry[]): CreditAssignment[] {
  const credits = entries.filter((e) => e.kind === "credit").sort((a, b) => (a.occurred_on === b.occurred_on ? 0 : a.occurred_on < b.occurred_on ? -1 : 1));
  const out = new Map<string, CreditAssignment>();
  const covered = new Set<string>();
  const roleFor = (received: string, ref: string): CreditRole => {
    const d = daysBetween(received, ref);
    return Math.abs(d) <= CREDIT_MATCH_DAYS ? "on_time" : d > 0 ? "early" : "late";
  };
  // 1. Informado pela pessoa.
  for (const e of credits) {
    const ref = e.reference_on ? String(e.reference_on).slice(0, 10) : null;
    if (!ref) continue;
    const nominal = nearestCreditDate(w.credit_day, ref);
    if (Math.abs(daysBetween(ref, nominal)) <= CREDIT_MATCH_DAYS) {
      out.set(e.id, { entry_id: e.id, received_on: e.occurred_on, amount: e.amount, reference_on: nominal, role: roleFor(e.occurred_on, nominal), manual: true });
      covered.add(nominal);
    } else {
      out.set(e.id, { entry_id: e.id, received_on: e.occurred_on, amount: e.amount, reference_on: e.occurred_on, role: "extra", manual: true });
    }
  }
  // 2. No dia previsto.
  for (const e of credits) {
    if (out.has(e.id)) continue;
    const nominal = nearestCreditDate(w.credit_day, e.occurred_on);
    if (Math.abs(daysBetween(e.occurred_on, nominal)) <= CREDIT_MATCH_DAYS) {
      out.set(e.id, { entry_id: e.id, received_on: e.occurred_on, amount: e.amount, reference_on: nominal, role: "on_time", manual: false });
      covered.add(nominal);
    }
  }
  // 3 e 4. Antecipação ou extra.
  for (const e of credits) {
    if (out.has(e.id)) continue;
    const next = nextCreditDateAfter(w.credit_day, e.occurred_on);
    const early = !covered.has(next)
      && daysBetween(e.occurred_on, next) <= CREDIT_EARLY_MAX_DAYS
      && e.amount >= w.monthly_credit * CREDIT_EARLY_MIN_SHARE;
    if (early) {
      out.set(e.id, { entry_id: e.id, received_on: e.occurred_on, amount: e.amount, reference_on: next, role: "early", manual: false });
      covered.add(next);
    } else {
      out.set(e.id, { entry_id: e.id, received_on: e.occurred_on, amount: e.amount, reference_on: e.occurred_on, role: "extra", manual: false });
    }
  }
  return credits.map((e) => out.get(e.id)!);
}

/** Dias previstos de recarga que já têm crédito lançado (no dia, antecipado ou atrasado). */
function coveredCreditDates(assignments: CreditAssignment[]): Set<string> {
  return new Set(assignments.filter((a) => a.role !== "extra").map((a) => a.reference_on));
}

/** Recarga antecipada que já entrou e ainda não começou a valer (o ciclo dela começa depois de `date`). */
export interface ReservedCredit {
  reference_on: string;
  amount: number;
  received_on: string[];
}

export interface BalanceResult {
  /** Saldo do CICLO ATUAL (sem as recargas antecipadas do próximo). null enquanto não há leitura de saldo. */
  balance: number | null;
  /** O que o cartão mostra: saldo do ciclo + recargas antecipadas guardadas. */
  card_balance: number | null;
  /** Recargas que já entraram, mas são de ciclos que ainda não começaram. */
  reserved: ReservedCredit[];
  /** Quanto do dinheiro guardado para o próximo ciclo já foi usado neste (0 quando nada). */
  borrowed_from_next: number;
  anchor: { date: string; amount: number } | null;
  reading_age_days: number | null;
  /** O saldo calculado ficou negativo (faltam lançamentos); o valor mostrado é limitado a zero. */
  inconsistent: boolean;
}

type Ev =
  | { date: string; order: number; kind: "credit"; amount: number; reference_on: string; role: CreditRole }
  | { date: string; order: number; kind: "release"; reference_on: string }
  | { date: string; order: number; kind: "delta"; amount: number };

/** Crédito previsto que o usuário não precisou lançar: uma data de crédito sem crédito lançado que a pague. */
function impliedCredits(w: BenefitWalletConfig, assignments: CreditAssignment[], after: string, upTo: string): string[] {
  const covered = coveredCreditDates(assignments);
  return creditDatesBetween(w.credit_day, after, upTo).filter((c) => !covered.has(c));
}

/** Eventos de saldo depois de `after` (exclusive) até `upTo` (inclusive), em ordem cronológica. No mesmo dia, entradas
 *  de dinheiro e início de ciclo vêm antes dos gastos. */
function eventsAfter(w: BenefitWalletConfig, entries: BenefitEntry[], assignments: CreditAssignment[], after: string, upTo: string): Ev[] {
  const events: Ev[] = [];
  for (const e of entries) {
    if (e.occurred_on <= after || e.occurred_on > upTo) continue;
    if (e.kind === "spend") events.push({ date: e.occurred_on, order: 2, kind: "delta", amount: -e.amount });
    else if (e.kind === "adjustment") events.push({ date: e.occurred_on, order: 2, kind: "delta", amount: e.amount });
  }
  for (const a of assignments) {
    if (a.received_on > after && a.received_on <= upTo) events.push({ date: a.received_on, order: 0, kind: "credit", amount: a.amount, reference_on: a.reference_on, role: a.role });
    // Antecipada: o dinheiro entra guardado e passa para o ciclo no dia previsto.
    if (a.role === "early" && a.reference_on > after && a.reference_on <= upTo) events.push({ date: a.reference_on, order: 1, kind: "release", reference_on: a.reference_on });
  }
  for (const c of impliedCredits(w, assignments, after, upTo)) events.push({ date: c, order: 0, kind: "credit", amount: w.monthly_credit, reference_on: c, role: "on_time" });
  return events.sort((a, b) => (a.date === b.date ? a.order - b.order : a.date < b.date ? -1 : 1));
}

/** Saldo em `today`. A leitura vale para o fim do dia: lançamentos do mesmo dia da leitura já estão dentro dela.
 *  A leitura é o saldo do CARTÃO: dele sai o que já entrou antecipado para ciclos que ainda não começaram. */
export function computeBalance(w: BenefitWalletConfig, entries: BenefitEntry[], today: string): BalanceResult {
  const readings = entries.filter((e) => e.kind === "balance_reading" && e.occurred_on <= today);
  if (!readings.length) return { balance: null, card_balance: null, reserved: [], borrowed_from_next: 0, anchor: null, reading_age_days: null, inconsistent: false };
  let anchor = readings[0];
  for (const r of readings) if (r.occurred_on >= anchor.occurred_on) anchor = r;
  const assignments = creditAssignments(w, entries);
  const reserved = new Map<string, { amount: number; received_on: string[] }>();
  const reserve = (a: { reference_on: string; amount: number; received_on: string }) => {
    const r = reserved.get(a.reference_on) ?? { amount: 0, received_on: [] };
    r.amount += a.amount;
    r.received_on.push(a.received_on);
    reserved.set(a.reference_on, r);
  };
  // Na leitura, o que já tinha entrado antecipado para um ciclo ainda não iniciado está no cartão, mas não é do ciclo.
  for (const a of assignments) if (a.role === "early" && a.received_on <= anchor.occurred_on && a.reference_on > anchor.occurred_on) reserve(a);
  const reservedTotal = () => [...reserved.values()].reduce((s, r) => s + r.amount, 0);
  let cur = anchor.amount - reservedTotal();
  const resetDone = new Set<string>();
  const cycleCredit = (amount: number, reference: string, fromReserve: boolean) => {
    // Sem acúmulo, a recarga do ciclo substitui a sobra; duas partes da mesma recarga no mesmo ciclo somam. Se a recarga
    // estava guardada e parte dela já foi usada no ciclo anterior, o que foi usado sai dela.
    if (w.carries_over || resetDone.has(reference)) cur += amount;
    else cur = fromReserve ? amount + Math.min(0, cur) : amount;
    resetDone.add(reference);
  };
  for (const ev of eventsAfter(w, entries, assignments, anchor.occurred_on, today)) {
    if (ev.kind === "delta") cur += ev.amount;
    else if (ev.kind === "credit") {
      if (ev.role === "early" && ev.reference_on > ev.date) reserve({ reference_on: ev.reference_on, amount: ev.amount, received_on: ev.date });
      else if (ev.role === "extra") cur += ev.amount;
      else cycleCredit(ev.amount, ev.reference_on, false);
    } else {
      const r = reserved.get(ev.reference_on);
      if (r) { reserved.delete(ev.reference_on); cycleCredit(r.amount, ev.reference_on, true); }
    }
  }
  const held = reservedTotal();
  const total = cur + held;
  return {
    balance: round2(Math.max(0, cur)),
    card_balance: round2(Math.max(0, total)),
    reserved: [...reserved.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([reference_on, r]) => ({ reference_on, amount: round2(r.amount), received_on: r.received_on })),
    borrowed_from_next: cur < -0.004 && held > 0 ? round2(Math.min(-cur, held)) : 0,
    anchor: { date: anchor.occurred_on, amount: anchor.amount },
    reading_age_days: daysBetween(anchor.occurred_on, today),
    inconsistent: total < -0.004,
  };
}

export interface RateResult {
  per_day: number;
  source: "spends" | "readings" | "none";
  days_observed: number;
}

/**
 * Ritmo diário: gastos lançados nos últimos 14 dias FECHADOS (de ontem para trás); sem gastos lançados, a diferença
 * entre duas leituras de saldo. Hoje fica de fora: o dia ainda não acabou, e contá-lo como um dia inteiro com o gasto
 * parcial fazia o ritmo SUBIR quando a pessoa gastava menos que a média (e parecer baixo de manhã, antes do primeiro gasto).
 */
export function computeRate(w: BenefitWalletConfig, entries: BenefitEntry[], today: string, windowDays = 14): RateResult {
  if (!entries.length) return { per_day: 0, source: "none", days_observed: 0 };
  const first = entries.reduce((min, e) => (e.occurred_on < min ? e.occurred_on : min), entries[0].occurred_on);
  const observed = Math.max(0, Math.min(windowDays, daysBetween(first, today)));
  const from = benefitAddDays(today, -windowDays);
  const spends = entries.filter((e) => e.kind === "spend" && e.occurred_on >= from && e.occurred_on < today);
  if (spends.length > 0 && observed >= 3) {
    const total = spends.reduce((s, e) => s + e.amount, 0);
    return { per_day: round2(total / observed), source: "spends", days_observed: observed };
  }
  const readings = entries.filter((e) => e.kind === "balance_reading" && e.occurred_on <= today).sort((a, b) => (a.occurred_on < b.occurred_on ? -1 : 1));
  if (readings.length >= 2) {
    const r1 = readings[readings.length - 1];
    const r0 = readings[readings.length - 2];
    const days = daysBetween(r0.occurred_on, r1.occurred_on);
    if (days >= 3) {
      // Leituras são do cartão: conta todo dinheiro que entrou entre elas, no dia em que entrou (antecipado ou não).
      const credits = eventsAfter(w, entries, creditAssignments(w, entries), r0.occurred_on, r1.occurred_on)
        .filter((e): e is Extract<Ev, { kind: "credit" }> => e.kind === "credit");
      let spent: number;
      if (!credits.length) spent = r0.amount - r1.amount;
      else if (w.carries_over) spent = r0.amount + credits.reduce((s, c) => s + c.amount, 0) - r1.amount;
      else spent = credits[credits.length - 1].amount - r1.amount;
      if (spent > 0) return { per_day: round2(spent / days), source: "readings", days_observed: days };
    }
  }
  return { per_day: 0, source: "none", days_observed: observed };
}

export type BenefitStatus = "ok" | "tight" | "short" | "unknown";

export interface Projection {
  /** Quantos dias o saldo cobre no ritmo dado; null = sem ritmo. */
  covers_days: number | null;
  /** Data em que o saldo acaba; null se cobre até o próximo crédito. */
  depletion_date: string | null;
  uncovered_days: number;
  /** O que sairia do bolso até o próximo crédito. */
  shortfall: number;
  /** O que sobra para o próximo ciclo (a sobra acumula quando a carteira permite). */
  leftover: number;
  status: BenefitStatus;
}

export function project(balance: number, daysLeft: number, perDay: number, today: string): Projection {
  if (!(perDay > 0)) return { covers_days: null, depletion_date: null, uncovered_days: 0, shortfall: 0, leftover: round2(balance), status: "unknown" };
  const covers = balance / perDay;
  const uncovered = Math.max(0, daysLeft - covers);
  const need = perDay * daysLeft;
  return {
    covers_days: round2(covers),
    // Último dia em que ainda há saldo: nunca o dia do crédito (nele entra dinheiro novo). Ex.: cobre 9,3 de 10 dias → acaba no 10º dia, o dia anterior ao crédito.
    depletion_date: covers < daysLeft ? benefitAddDays(today, Math.max(0, Math.ceil(covers) - 1)) : null,
    uncovered_days: round2(uncovered),
    shortfall: round2(Math.max(0, need - balance)),
    leftover: round2(Math.max(0, balance - need)),
    status: uncovered >= 3 ? "short" : uncovered > 0 ? "tight" : "ok",
  };
}

export interface BenefitState {
  version: typeof BENEFIT_ENGINE_VERSION;
  today: string;
  cycle: CycleBounds;
  balance: number | null;
  /** Há leitura, mas não é de hoje: o saldo é estimado. */
  estimated: boolean;
  reading_age_days: number | null;
  needs_reading: boolean;
  inconsistent: boolean;
  rate: RateResult;
  /** Saldo do INÍCIO do dia (saldo agora + o que já foi gasto hoje): base estável do ideal e da projeção durante o dia. */
  day_start_balance: number | null;
  /** Quanto dá para gastar por dia até o próximo crédito (saldo do início do dia ÷ dias que faltam, contando hoje). */
  ideal_per_day: number | null;
  /** Gasto lançado hoje. */
  spent_today: number;
  /** Quanto ainda cabe hoje dentro do ideal (nunca negativo). */
  today_remaining: number | null;
  /** Quanto já passou do ideal de hoje (0 quando não passou). */
  today_over: number;
  /** O mesmo estouro em % do ideal do dia; nulo sem ideal. */
  today_over_pct: number | null;
  /** Quanto dá para gastar por dia a partir de amanhã, com o saldo de agora, até o próximo crédito; nulo se hoje é o último dia ou sem saldo. */
  ideal_from_tomorrow: number | null;
  projection: Projection | null;
  /** Gastos lançados no ciclo atual. */
  spent_in_cycle: number;
  /** Quanto sobrou do ciclo anterior; null se não dá para saber. */
  carry_in: number | null;
  /** O que o cartão mostra agora (saldo do ciclo + recarga antecipada guardada). Igual a `balance` sem antecipação. */
  card_balance: number | null;
  /** Recarga do próximo ciclo que já entrou antes do dia previsto: fica fora do saldo do ciclo atual. */
  next_cycle_funded: NextCycleFunded | null;
  /** Quanto da recarga guardada para o próximo ciclo já foi gasto neste (o saldo do ciclo passou de zero). */
  borrowed_from_next: number;
}

export interface NextCycleFunded {
  amount: number;
  /** Dia previsto da recarga (= início do ciclo que ela paga). */
  reference_on: string;
  received_on: string[];
  /** Último dia do ciclo que essa recarga paga (véspera da recarga seguinte). */
  cycle_end: string;
}

export function computeBenefitState(w: BenefitWalletConfig, entries: BenefitEntry[], today: string): BenefitState {
  const cycle = cycleBounds(w.credit_day, today);
  const bal = computeBalance(w, entries, today);
  const rate = computeRate(w, entries, today);
  const spentInCycle = round2(entries.filter((e) => e.kind === "spend" && e.occurred_on >= cycle.start && e.occurred_on <= today).reduce((s, e) => s + e.amount, 0));
  let carryIn: number | null = null;
  if (w.carries_over) {
    const atStart = computeBalance(w, entries, benefitAddDays(cycle.start, -1));
    if (atStart.balance !== null) carryIn = atStart.balance;
  } else {
    carryIn = 0;
  }
  const balance = bal.balance;
  const funded = bal.reserved[0] ?? null;
  const spentToday = round2(entries.filter((e) => e.kind === "spend" && e.occurred_on === today).reduce((sum, e) => sum + e.amount, 0));
  // Ideal e projeção partem do saldo do início do dia: gastar hoje não muda o "ideal" de hoje, só mostra quanto ainda cabe.
  const dayStart = balance === null ? null : round2(balance + spentToday);
  const ideal = dayStart === null ? null : round2(dayStart / Math.max(1, cycle.days_left));
  return {
    version: BENEFIT_ENGINE_VERSION,
    today,
    cycle,
    balance,
    estimated: bal.anchor !== null && (bal.reading_age_days ?? 0) > 0,
    reading_age_days: bal.reading_age_days,
    needs_reading: balance === null,
    inconsistent: bal.inconsistent,
    rate,
    day_start_balance: dayStart,
    ideal_per_day: ideal,
    spent_today: spentToday,
    today_remaining: ideal === null ? null : round2(Math.max(0, ideal - spentToday)),
    today_over: ideal === null ? 0 : round2(Math.max(0, spentToday - ideal)),
    today_over_pct: ideal === null || ideal <= 0 ? null : Math.round((Math.max(0, spentToday - ideal) / ideal) * 100),
    ideal_from_tomorrow: balance === null || cycle.days_left <= 1 ? null : round2(Math.max(0, balance) / (cycle.days_left - 1)),
    projection: dayStart === null ? null : project(dayStart, cycle.days_left, rate.per_day, today),
    spent_in_cycle: spentInCycle,
    carry_in: carryIn,
    card_balance: bal.card_balance,
    next_cycle_funded: funded
      ? { amount: funded.amount, reference_on: funded.reference_on, received_on: funded.received_on, cycle_end: benefitAddDays(cycleBounds(w.credit_day, funded.reference_on).next, -1) }
      : null,
    borrowed_from_next: bal.borrowed_from_next,
  };
}

/** "E se eu gastar R$ X por dia?" */
export function whatIf(state: BenefitState, perDay: number): Projection | null {
  if (state.day_start_balance === null) return null;
  return project(state.day_start_balance, state.cycle.days_left, perDay, state.today);
}

/** Saldo dia a dia no ciclo atual (null antes da primeira leitura). */
export function balanceSeries(w: BenefitWalletConfig, entries: BenefitEntry[], today: string): Array<{ date: string; balance: number | null }> {
  const { start } = cycleBounds(w.credit_day, today);
  const out: Array<{ date: string; balance: number | null }> = [];
  for (let d = start; d <= today; d = benefitAddDays(d, 1)) out.push({ date: d, balance: computeBalance(w, entries, d).balance });
  return out;
}

export const BENEFIT_WEEKDAY_LABELS = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"] as const;

/** Quão firme é o padrão: baixa (< 14 dias de histórico), média (< 28) ou alta. */
export type PatternConfidence = "low" | "medium" | "high";

export interface WeekdayPattern {
  by_weekday: Array<{ weekday: number; label: string; total: number; avg_per_occurrence: number; share_pct: number }>;
  total: number;
  /** Dias observados (do primeiro gasto até hoje, no máximo `weeks` semanas). */
  days_observed: number;
  confidence: PatternConfidence;
  /** null só quando não há o mínimo para dizer algo (menos de 3 gastos ou menos de 5 dias observados). */
  peak: { weekday: number; label: string; share_pct: number; avg_per_occurrence: number; others_avg: number; ratio: number } | null;
}

/**
 * Gasto por dia da semana nas últimas `weeks` semanas. Mostra o que já existe desde os primeiros dias e diz a
 * confiança: com pouca base o resultado é uma primeira leitura, não uma conclusão. A média de cada dia divide pelas
 * ocorrências reais daquele dia da semana na janela observada (e não por um número fixo de semanas).
 */
export function weekdayPattern(entries: BenefitEntry[], today: string, weeks = 8): WeekdayPattern {
  const from = benefitAddDays(today, -(weeks * 7 - 1));
  const spends = entries.filter((e) => e.kind === "spend" && e.occurred_on >= from && e.occurred_on <= today);
  const weekdayOf = (iso: string) => (new Date(parse(iso)).getUTCDay() + 6) % 7;
  const totals = Array.from({ length: 7 }, () => 0);
  for (const s of spends) totals[weekdayOf(s.occurred_on)] += s.amount;
  const total = totals.reduce((a, b) => a + b, 0);
  const firstSpend = spends.reduce((min, e) => (e.occurred_on < min ? e.occurred_on : min), today);
  // Hoje só entra na conta se já houve gasto hoje (o dia ainda não terminou).
  const spentToday = spends.some((e) => e.occurred_on === today);
  const lastDay = spentToday ? today : benefitAddDays(today, -1);
  const occurrences = Array.from({ length: 7 }, () => 0);
  for (let d = firstSpend; d <= lastDay; d = benefitAddDays(d, 1)) occurrences[weekdayOf(d)] += 1;
  const daysObserved = spends.length ? Math.max(1, daysBetween(firstSpend, lastDay) + 1) : 0;
  const by = totals.map((t, i) => ({
    weekday: i,
    label: BENEFIT_WEEKDAY_LABELS[i],
    total: round2(t),
    avg_per_occurrence: occurrences[i] > 0 ? round2(t / occurrences[i]) : 0,
    share_pct: total > 0 ? Math.round((t / total) * 100) : 0,
  }));
  const confidence: PatternConfidence = daysObserved >= 28 ? "high" : daysObserved >= 14 ? "medium" : "low";
  let peak: WeekdayPattern["peak"] = null;
  if (spends.length >= 3 && daysObserved >= 5 && total > 0) {
    const top = by.reduce((best, d) => (d.total > best.total ? d : best), by[0]);
    const otherOcc = occurrences.reduce((a, b) => a + b, 0) - occurrences[top.weekday];
    const othersAvg = otherOcc > 0 ? (total - top.total) / otherOcc : 0;
    peak = {
      weekday: top.weekday,
      label: top.label,
      share_pct: top.share_pct,
      avg_per_occurrence: top.avg_per_occurrence,
      others_avg: round2(othersAvg),
      ratio: othersAvg > 0 ? round2(top.avg_per_occurrence / othersAvg) : 0,
    };
  }
  return { by_weekday: by, total: round2(total), days_observed: daysObserved, confidence, peak };
}

export interface BenefitMerchantRow {
  merchant: string;
  total: number;
  share_pct: number;
}

/** Para onde foi no ciclo atual: ranking por estabelecimento (sem nome vira "Sem nome"; o excedente vira "Outros"). */
export function merchantBreakdown(entries: BenefitEntry[], from: string, to: string, limit = 5): BenefitMerchantRow[] {
  const groups = new Map<string, { label: string; total: number }>();
  for (const e of entries) {
    if (e.kind !== "spend" || e.occurred_on < from || e.occurred_on > to) continue;
    const label = (e.merchant ?? "").trim() || "Sem nome";
    const key = label.toLocaleLowerCase("pt-BR");
    const g = groups.get(key) ?? { label, total: 0 };
    g.total += e.amount;
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort((a, b) => b.total - a.total);
  const total = rows.reduce((s, r) => s + r.total, 0);
  const head = rows.slice(0, limit);
  const rest = rows.slice(limit).reduce((s, r) => s + r.total, 0);
  const out = head.map((r) => ({ merchant: r.label, total: round2(r.total), share_pct: total > 0 ? Math.round((r.total / total) * 100) : 0 }));
  if (rest > 0) out.push({ merchant: "Outros", total: round2(rest), share_pct: total > 0 ? Math.round((rest / total) * 100) : 0 });
  return out;
}

export interface Suggestion {
  id: "weekday_cap" | "half_delivery" | "daily_cap";
  title: string;
  body: string;
  /** Economia estimada por mês; null quando é uma meta, não uma economia. */
  monthly_saving: number | null;
}

const DELIVERY_RX = /ifood|rappi|uber ?eats|99 ?food|delivery/i;
const roundTo5 = (n: number) => Math.max(5, Math.round(n / 5) * 5);
const brl = (n: number) => `R$ ${n.toFixed(2).replace(".", ",").replace(/,00$/, "")}`;

/** Sugestões determinísticas e ancoradas nos dados (nenhuma texto de IA, nenhum número inventado). */
export function suggestions(state: BenefitState, pattern: WeekdayPattern, merchants: BenefitMerchantRow[]): Suggestion[] {
  const out: Suggestion[] = [];
  const peak = pattern.peak;
  if (peak && pattern.confidence !== "low" && peak.share_pct >= 25 && peak.ratio >= 1.5 && peak.others_avg > 0) {
    const cap = roundTo5(peak.others_avg * 1.6);
    const saving = Math.max(0, peak.avg_per_occurrence - cap) * 4.3;
    if (saving >= 10) {
      out.push({
        id: "weekday_cap",
        title: `Teto de ${brl(cap)} às ${peak.label === "sáb" ? "sábados" : peak.label === "dom" ? "domingos" : `${peak.label === "seg" ? "segundas" : peak.label === "ter" ? "terças" : peak.label === "qua" ? "quartas" : peak.label === "qui" ? "quintas" : "sextas"}`}`,
        body: `Hoje esse dia custa em média ${brl(peak.avg_per_occurrence)}, ${peak.ratio.toFixed(1).replace(".", ",")} vezes a média dos outros dias (${brl(peak.others_avg)}). Com esse teto, você segura cerca de ${brl(Math.round(saving / 5) * 5)} por mês.`,
        monthly_saving: Math.round(saving / 5) * 5,
      });
    }
  }
  const delivery = merchants.filter((m) => DELIVERY_RX.test(m.merchant)).reduce((s, m) => s + m.total, 0);
  if (delivery >= 20) {
    out.push({
      id: "half_delivery",
      title: "Metade do delivery",
      body: `Foram ${brl(delivery)} em delivery neste ciclo. Cortar pela metade deixa ${brl(Math.round(delivery / 2))} de folga.`,
      monthly_saving: Math.round(delivery / 2),
    });
  }
  if (state.ideal_per_day !== null && state.projection && state.projection.status !== "ok") {
    out.push({
      id: "daily_cap",
      title: `${brl(Math.floor(state.ideal_per_day))} por dia fecha o ciclo`,
      body: `Com esse teto o saldo dura até o próximo crédito, em ${state.cycle.next.slice(8, 10)}/${state.cycle.next.slice(5, 7)}.`,
      monthly_saving: null,
    });
  }
  return out;
}

/** Categorias que contam como comida paga do bolso nas análises do Ticket Alimentação. Uma só lista para app e agente.
 *  Mercado/supermercado ficam de fora: o Ticket Alimentação do dono da conta só vale para refeição, e as compras de
 *  mercado são de outro benefício (Ticket Mercado), que o Nino ainda não acompanha. */
const FOOD_CATEGORY_KEYS = new Set(["restaurante", "restaurantes", "delivery", "padaria", "lanche", "lanches", "alimentacao", "ifood"]);
export const benefitFoodKey = (name: unknown) => String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
export const isBenefitFoodCategory = (name: unknown) => FOOD_CATEGORY_KEYS.has(benefitFoodKey(name));

/** Ciclos do Ticket, da recarga até a véspera da próxima. A recarga real lançada (até 3 dias antes/depois do dia
 *  previsto) marca o início; sem ela, vale o dia previsto. Vai do ciclo do primeiro lançamento até o ciclo de `today`.
 *  `incomplete`: sem recarga lançada e com dados começando depois do início do ciclo (`data_from`). */
export interface TicketCycle { start: string; end: string; label_month: string; open: boolean; incomplete: boolean; data_from: string | null; has_credit: boolean }
export function ticketCycles(w: Pick<BenefitWalletConfig, "credit_day"> & Partial<Pick<BenefitWalletConfig, "monthly_credit">>, entries: BenefitEntry[], today: string): TicketCycle[] {
  const known = entries.filter((e) => e.occurred_on <= today);
  if (!known.length) return [];
  // Competência de cada crédito: a recarga no dia (± folga) marca o início do ciclo; a antecipada não muda o início do
  // ciclo (ele continua no dia previsto) e conta como recarga do ciclo que ela paga.
  const assignments = creditAssignments({ credit_day: w.credit_day, monthly_credit: w.monthly_credit ?? 0 }, known);
  const onTime = assignments.filter((a) => a.role === "on_time");
  const firstEntry = known.reduce((m, e) => (e.occurred_on < m ? e.occurred_on : m), known[0].occurred_on);
  const origin = cycleBounds(w.credit_day, firstEntry).start;
  const nominal = [origin, ...creditDatesBetween(w.credit_day, origin, benefitAddDays(today, 40))];
  const startOf = (d: string) => onTime.filter((a) => a.reference_on === d).map((a) => a.received_on).sort()[0] ?? d;
  const starts = [...new Set(nominal.map(startOf))].sort()
    .filter((d, i, a) => i === 0 || daysBetween(a[i - 1], d) > 5);
  const out: TicketCycle[] = [];
  for (let i = 0; i < starts.length - 1 && starts[i] <= today; i++) {
    const start = starts[i]; const end = benefitAddDays(starts[i + 1], -1);
    const hasCredit = assignments.some((a) => {
      const d = a.role === "extra" ? a.received_on : a.reference_on;
      return d >= start && d <= end && a.received_on <= today;
    });
    const incomplete = !hasCredit && firstEntry > start;
    out.push({ start, end, label_month: end.slice(0, 7), open: end >= today, incomplete, data_from: incomplete ? firstEntry : null, has_credit: hasCredit });
  }
  return out;
}

/** Alimentação por CICLO do Ticket (da recarga até a véspera da próxima), separada por fonte: Ticket (gastos lançados
 *  na carteira) × dinheiro próprio (despesas de contas/cartões nas categorias de comida, mesma regra do "Comida fora do
 *  Ticket"), pela data da compra. A recarga real lançada (até 3 dias antes/depois do dia previsto) marca o início do ciclo.
 *  Começa no ciclo do primeiro lançamento do Ticket, mesmo sem recarga lançada; o ciclo cujos dados começam depois
 *  do seu início e que não tem recarga lançada sai marcado como `incomplete` (com `data_from`). O ciclo atual só entra
 *  se já tiver gasto. Rótulo = mês em que o ciclo termina. */
export interface FoodSourceCycle { start: string; end: string; label_month: string; ticket: number; own: number; total: number; ticket_pct: number; own_pct: number; partial: boolean; incomplete: boolean; data_from: string | null }
export function foodSourceByCycle(w: Pick<BenefitWalletConfig, "credit_day"> & Partial<Pick<BenefitWalletConfig, "monthly_credit">>, entries: BenefitEntry[], own: Array<{ occurred_at: string; amount: number }>, today: string): FoodSourceCycle[] {
  const spends = entries.filter((e) => e.kind === "spend" && e.occurred_on <= today);
  if (!spends.length) return [];
  const out: FoodSourceCycle[] = [];
  for (const c of ticketCycles(w, entries, today)) {
    const inside = (d: string) => d >= c.start && d <= c.end && d <= today;
    const t = round2(spends.filter((e) => inside(e.occurred_on)).reduce((a, e) => a + Math.abs(Number(e.amount) || 0), 0));
    const o = round2(own.filter((r) => inside(String(r.occurred_at).slice(0, 10))).reduce((a, r) => a + Math.abs(Number(r.amount) || 0), 0));
    const total = round2(t + o);
    if (c.open && total === 0) continue;
    const tp = total > 0 ? Math.round((t / total) * 100) : 0;
    out.push({ start: c.start, end: c.end, label_month: c.label_month, ticket: t, own: o, total, ticket_pct: tp, own_pct: total > 0 ? 100 - tp : 0, partial: c.open, incomplete: c.incomplete, data_from: c.data_from });
  }
  return out;
}
