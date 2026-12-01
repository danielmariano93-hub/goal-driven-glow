// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Registro de métricas (`metrics_registry.v1`): a definição ÚNICA de "quanto foi gasto/recebido num período".
//
// Causa-raiz que fecha (família A): Home, relatório, Nino e insights somavam o mesmo mês com regras próprias. As
// regras canônicas já existiam em `facts.ts`, mas cada superfície escolhia a sua combinação (data da compra ou da
// fatura, parcela antiga dentro ou fora). Aqui a combinação tem NOME (`basis`) e toda superfície pede pelo nome.
//
//   competence — compra no cartão conta no mês da fatura (parcela antecipada, no mês em que venceria). É o "Tudo
//                do mês" da Home, do relatório e do Nino.
//   purchase   — tudo no dia da compra/lançamento (aba Gastos, balanço de semana).
//   day        — dia da compra, mas parcela 2+ de compra parcelada não é gasto de nenhum dia (ritmo, média diária,
//                projeção do mês).
//
// Estorno abate a despesa (sem clamp); transferência, pagamento de fatura, investimento e dívida não são gasto.
import {
  behavioralDayAmount,
  behavioralMetricAmount,
  reportingCompetenceDate,
  type TransactionRow,
} from "./facts.ts";

export const METRICS_REGISTRY_VERSION = "metrics_registry.v1";

export type MetricBasis = "competence" | "purchase" | "day";
export type FlowMetric = "expense" | "income";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Data em que o lançamento conta para a base pedida (AAAA-MM-DD). */
export function metricDate(t: TransactionRow, basis: MetricBasis): string {
  return basis === "competence" ? reportingCompetenceDate(t) : String(t.occurred_at).slice(0, 10);
}

/** Valor assinado do lançamento na métrica e base pedidas (0 quando não conta). */
export function metricAmount(t: TransactionRow, metric: FlowMetric, basis: MetricBasis): number {
  return basis === "day" ? behavioralDayAmount(t, metric) : behavioralMetricAmount(t, metric);
}

/** Total da métrica num intervalo inclusivo [from, to] na base pedida. */
export function sumMetric(
  txs: readonly TransactionRow[],
  args: { metric: FlowMetric; basis: MetricBasis; from: string; to: string },
): number {
  let total = 0;
  for (const t of txs) {
    const date = metricDate(t, args.basis);
    if (date < args.from || date > args.to) continue;
    total += metricAmount(t, args.metric, args.basis);
  }
  return round2(total);
}

/** Receitas, gastos e resultado (receitas − gastos) do intervalo, na mesma base. */
export function periodFlows(
  txs: readonly TransactionRow[],
  args: { basis: MetricBasis; from: string; to: string },
): { income: number; expense: number; net: number } {
  const income = sumMetric(txs, { ...args, metric: "income" });
  const expense = sumMetric(txs, { ...args, metric: "expense" });
  return { income, expense, net: round2(income - expense) };
}
