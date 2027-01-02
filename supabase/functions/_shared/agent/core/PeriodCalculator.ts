// PeriodCalculator (`period_calculator.v1`) — calculadora determinística sobre períodos.
//
// Causa-raiz que fecha (família D): perguntas de vários passos ("média por mês de agosto a outubro", "somando
// agosto, setembro e outubro") dependiam do modelo para fazer a conta, ou de uma expressão regular para notar a
// palavra "somando". Quando nenhum dos dois acertava, o Nino listava os meses sem a conta ou recusava.
// Aqui a conta é sempre do código, sobre os MESMOS totais já executados e mostrados, com o passo a passo.

export type PeriodCombine = "sum" | "average" | "net";
export type PeriodWindow = { from: string; to: string; label?: string };

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const round2 = (n: number) => Math.round(n * 100) / 100;

/** O período é exatamente um mês do calendário inteiro (dia 1 ao último dia). */
export function isWholeMonth(from: string, to: string): boolean {
  if (!/^\d{4}-\d{2}-01$/.test(from) || from.slice(0, 7) !== String(to).slice(0, 7)) return false;
  const [y, m, d] = String(to).split("-").map(Number);
  return d === lastDay(y, m);
}

/**
 * "De agosto a outubro" como meses inteiros: [agosto, setembro, outubro]. Só divide quando o período começa no
 * dia 1 e termina no último dia de um mês (média por mês de meses parciais seria outra pergunta). `null` = não
 * é uma sequência de meses inteiros, ou é um mês só.
 */
export function splitWholeMonths(period: PeriodWindow): PeriodWindow[] | null {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (!iso.test(period.from) || !iso.test(period.to) || period.from > period.to) return null;
  const [fy, fm, fd] = period.from.split("-").map(Number);
  const [ty, tm, td] = period.to.split("-").map(Number);
  if (fd !== 1 || td !== lastDay(ty, tm)) return null;
  const count = (ty * 12 + tm) - (fy * 12 + fm) + 1;
  if (count < 2 || count > 24) return null;
  const out: PeriodWindow[] = [];
  for (let i = 0; i < count; i++) {
    const idx = fy * 12 + (fm - 1) + i;
    const y = Math.floor(idx / 12), m = (idx % 12) + 1;
    out.push({ from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}`, label: `${MONTHS[m - 1]} de ${y}` });
  }
  return out;
}

export type CombineResult = {
  version: "period_calculator.v1";
  op: PeriodCombine;
  value: number;
  total: number;
  count: number;
  /** Passo a passo da conta, com os mesmos números mostrados por período. */
  steps: string;
};

const money = (value: number) => `R$ ${value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Soma ou média dos totais por período. Exige TODOS os totais (nunca conta parcial em silêncio). */
export function combinePeriodTotals(totals: Array<number | null>, op: PeriodCombine): CombineResult | null {
  if (totals.length < 2 || totals.some((t) => t == null || !Number.isFinite(t))) return null;
  const values = totals as number[];
  const total = round2(values.reduce((a, b) => a + b, 0));
  const value = op === "sum" ? total : round2(total / values.length);
  const parts = values.map(money).join(" + ");
  const steps = op === "sum"
    ? `${parts} = ${money(total)}`
    : `(${parts}) ÷ ${values.length} = ${money(value)}`;
  return { version: "period_calculator.v1", op, value, total, count: values.length, steps };
}

const AVERAGE_INTENT = /\b(media|medio|em media|por mes em media)\b/;

/** Fallback textual quando o interpretador não marcou a conta: "média por mês". */
export function wantsPeriodAverage(text: string): boolean {
  const t = String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
  return AVERAGE_INTENT.test(t);
}

/** Frase de abertura com o resultado da conta. */
export function combineHeadline(result: CombineResult, unit: "mês" | "período"): string {
  if (result.op === "average") {
    return `*Média por ${unit}: ${money(result.value)}* (total de ${money(result.total)} em ${result.count} ${unit === "mês" ? "meses" : "períodos"}).`;
  }
  return `*Somando os ${result.count} ${unit === "mês" ? "meses" : "períodos"}: ${money(result.value)}.*`;
}

/**
 * "Sobrou ou faltou" num período: receitas − gastos, cada um executado pelo motor de fluxo sobre a MESMA janela.
 * O retrato de saldo (snapshot) não serve: ele mostra o mês corrente, não o período pedido.
 */
const NET_MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/** "Em dezembro de 2026" quando a janela é UM mês inteiro; senão o resultado é do acumulado. */
export function netScope(window: { from: string; to: string } | null | undefined): string {
  if (window && window.from.slice(0, 7) === window.to.slice(0, 7) && isWholeMonth(window.from, window.to)) {
    return `Em ${NET_MONTHS[Number(window.from.slice(5, 7)) - 1]} de ${window.from.slice(0, 4)}`;
  }
  return "No acumulado";
}

export function netResult(income: number | null, expense: number | null, scope = "No acumulado"): { value: number; income: number; expense: number; headline: string } | null {
  if (income == null || expense == null || !Number.isFinite(income) || !Number.isFinite(expense)) return null;
  const value = round2(income - expense);
  const tail = `(receitas de ${money(income)} menos gastos de ${money(expense)})`;
  const headline = value >= 0
    ? `*${scope}, sobrou ${money(value)}* ${tail}.`
    : `*${scope}, faltou ${money(Math.abs(value))}* ${tail}.`;
  return { value, income: round2(income), expense: round2(expense), headline };
}

/** Junta períodos contíguos (agosto, setembro, outubro) numa janela só; `null` se houver buraco ou sobreposição. */
export function mergeContiguous(periods: PeriodWindow[]): PeriodWindow | null {
  if (!periods.length) return null;
  const sorted = [...periods].sort((a, b) => a.from.localeCompare(b.from));
  for (let i = 1; i < sorted.length; i++) {
    const prevEnd = new Date(`${sorted[i - 1].to}T12:00:00Z`);
    prevEnd.setUTCDate(prevEnd.getUTCDate() + 1);
    if (prevEnd.toISOString().slice(0, 10) !== sorted[i].from) return null;
  }
  return { from: sorted[0].from, to: sorted[sorted.length - 1].to };
}
