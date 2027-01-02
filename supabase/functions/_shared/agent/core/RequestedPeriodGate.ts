// RequestedPeriodGate (`nino_requested_period_gate.v1`)
//
// Etapa 2 do plano de arquitetura (02/01/2027): parte do pedido que a ferramenta não atende não pode sumir em
// silêncio. Caso que abriu a etapa: "fechei dezembro com qnto no bolso" foi entendido como saldo de dezembro, mas a
// ferramenta escolhida só sabe o saldo de HOJE; o "dezembro" caiu no caminho e a resposta foi janeiro zerado. O
// verificador de escopo (ExecutionScopeGate) só conferia período em comparações.
//
// Regra geral, para qualquer ferramenta: se a pessoa pediu um período, pelo menos uma chamada bem-sucedida tem de ter
// lido uma janela que cruza esse período. A janela vem dos argumentos ou do resultado da chamada; ferramentas que
// sempre leem "agora" (saldo de hoje, quanto sobra até o fim do mês, projeção de caixa...) leem o mês corrente.
// Ferramenta sem janela conhecida não é julgada (melhor não barrar do que barrar por engano).
//
// Validador: recusa, nunca reinterpreta. Em sombra (chave `period_fulfillment_gate_v1` desligada para a pessoa) só
// registra no rastreio do turno; ligado, a resposta vira a falha honesta em vez de um número de outro período.
import type { FinancialReadContractV4 } from "./FinancialReadContract.ts";

export type PeriodWindow = { from: string; to: string };
export type RequestedPeriodViolation = { code: "requested_period_not_executed"; detail: string };

type Call = { tool_name?: string; args?: Record<string, unknown> | null; result?: unknown; ok?: boolean };

export const REQUESTED_PERIOD_GATE_VERSION = "nino_requested_period_gate.v1";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

function lastDayOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}

function addMonths(day: string, n: number): string {
  const [y, m] = day.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return lastDayOf(d.toISOString().slice(0, 7));
}

function windowFrom(value: unknown): PeriodWindow | null {
  if (typeof value === "string") {
    if (MONTH.test(value)) return { from: `${value}-01`, to: lastDayOf(value) };
    const range = value.match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
    if (range && range[1] <= range[2]) return { from: range[1], to: range[2] };
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const from = v.from ?? v.start ?? v.date_from ?? v.start_date;
  const to = v.to ?? v.end ?? v.date_to ?? v.end_date;
  if (typeof from === "string" && typeof to === "string") {
    const f = from.slice(0, 10), t = to.slice(0, 10);
    if (DAY.test(f) && DAY.test(t) && f <= t) return { from: f, to: t };
  }
  return null;
}

const WINDOW_KEYS = ["period", "window", "range", "scope", "period_a", "period_b", "base_period", "comparison_period", "month", "competence"];

/** Janelas que um objeto (argumentos ou resultado) declara: ele mesmo, as chaves de período e listas de períodos. */
function windowsIn(value: unknown): PeriodWindow[] {
  if (!value || typeof value !== "object") return [];
  const out: PeriodWindow[] = [];
  const self = windowFrom(value);
  if (self) out.push(self);
  const v = value as Record<string, unknown>;
  for (const key of WINDOW_KEYS) {
    const w = windowFrom(v[key]);
    if (w) out.push(w);
  }
  for (const key of ["periods", "months", "windows"]) {
    const list = v[key];
    if (Array.isArray(list)) for (const item of list.slice(0, 48)) { const w = windowFrom(item); if (w) out.push(w); }
  }
  const date = v.date ?? v.as_of ?? v.reference_date;
  if (typeof date === "string" && DAY.test(date.slice(0, 10))) out.push({ from: date.slice(0, 10), to: date.slice(0, 10) });
  return out;
}

/**
 * Ferramentas que leem sempre "agora". Sem janela declarada, a janela delas é esta (e não "desconhecida"): é exatamente
 * o caso em que um período passado era descartado em silêncio.
 */
const IMPLICIT_WINDOW: Record<string, (today: string) => PeriodWindow> = {
  get_financial_snapshot: (today) => ({ from: `${today.slice(0, 8)}01`, to: today }),
  get_account_balance: (today) => ({ from: today, to: today }),
  get_net_worth: (today) => ({ from: today, to: today }),
  list_financial_sources: (today) => ({ from: today, to: today }),
  get_spendable_until_month_end: (today) => ({ from: today, to: lastDayOf(today.slice(0, 7)) }),
  explain_cash_projection: (today) => ({ from: today, to: lastDayOf(today.slice(0, 7)) }),
  get_future_installments: (today) => ({ from: today, to: addMonths(today, 24) }),
};

/** Janelas que a chamada leu. `null` = não dá para saber (ferramenta sem janela declarada e fora da lista acima). */
export function executedWindows(call: Call, today: string): PeriodWindow[] | null {
  const found = [...windowsIn(call.args), ...windowsIn(call.result)];
  if (call.result && typeof call.result === "object") {
    const r = call.result as Record<string, unknown>;
    for (const key of ["data", "summary", "evidence"]) found.push(...windowsIn(r[key]));
  }
  if (found.length) return found;
  const implicit = IMPLICIT_WINDOW[String(call.tool_name ?? "")];
  return implicit ? [implicit(today)] : null;
}

function overlaps(a: PeriodWindow, b: PeriodWindow): boolean {
  return a.from <= b.to && b.from <= a.to;
}

function label(w: PeriodWindow): string {
  return `${w.from}..${w.to}`;
}

/**
 * Cada período pedido precisa cruzar alguma janela lida por uma chamada bem-sucedida. Só julga quando TODAS as
 * chamadas bem-sucedidas têm janela conhecida (declarada ou implícita): uma ferramenta desconhecida pode ter lido o
 * período sem dizer, e aí não há como provar o descarte.
 */
export function verifyRequestedPeriodsExecuted(args: {
  contract: Pick<FinancialReadContractV4, "semantic_periods"> | null;
  tool_calls: readonly Call[];
  today: string;
}): RequestedPeriodViolation[] {
  const requested = (args.contract?.semantic_periods ?? []).filter((w) => w && DAY.test(w.from) && DAY.test(w.to) && w.from <= w.to);
  if (!requested.length) return [];
  const calls = args.tool_calls.filter((c) => c.ok === true);
  if (!calls.length) return [];
  const executed: PeriodWindow[] = [];
  for (const call of calls) {
    const windows = executedWindows(call, args.today);
    if (!windows) return [];
    executed.push(...windows);
  }
  const missing = requested.filter((want) => !executed.some((got) => overlaps(want, got)));
  if (!missing.length) return [];
  return [{
    code: "requested_period_not_executed",
    detail: `pedido ${missing.map(label).join(",")}; lido ${[...new Set(executed.map(label))].slice(0, 4).join(",")}`.slice(0, 200),
  }];
}
