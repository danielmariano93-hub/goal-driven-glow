// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Ordem para quitar dívidas (`debt_payoff_order.v1`).
//
// Responde "qual dívida eu pago primeiro?" com uma regra fixa e explicada:
//  1. parcela em atraso vem antes de tudo (multa, juros de mora e nome sujo
//     crescem a cada dia), a mais antiga primeiro;
//  2. depois, a de juros mais caros (taxa informada, ao mês) ou de tipo
//     sabidamente caro (rotativo, cheque especial, informal);
//  3. sem taxa nem tipo caro, a de menor saldo (some mais rápido e libera uma
//     parcela) — dita como critério de desempate, nunca como "a mais cara".
// Nenhuma taxa é inventada: sem taxa, a resposta diz que a ordem pode mudar se
// a pessoa informar os juros.
import { DEBT_COST_CRITICAL_PM, HIGH_COST_DEBT_KINDS } from "./mapaThresholds.ts";

export const DEBT_PAYOFF_ORDER_VERSION = "debt_payoff_order.v1";

export type DebtPayoffBasis = "atraso" | "juros" | "tipo_caro" | "menor_saldo";

export interface DebtPayoffInput {
  name: string;
  situation: string;
  outstanding_balance: number;
  installment_amount: number | null;
  overdue_amount: number;
  days_overdue: number | null;
  interest_rate_pct: number | null;
  interest_rate_period: "mes" | "ano" | null;
  kind: string | null;
}

export interface DebtPayoffItem {
  position: number;
  name: string;
  basis: DebtPayoffBasis;
  outstanding_balance: number;
  installment_amount: number | null;
  overdue_amount: number;
  days_overdue: number | null;
  monthly_rate_pct: number | null;
}

export interface DebtPayoffOrder {
  version: typeof DEBT_PAYOFF_ORDER_VERSION;
  items: DebtPayoffItem[];
  /** Critério que decidiu o primeiro lugar. */
  first_basis: DebtPayoffBasis | null;
  /** Dívidas ativas sem taxa com período informado. */
  missing_rate: string[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Taxa ao mês; taxa sem período não é usada (mesma regra do Mapa). */
export function monthlyRatePct(rate: number | null, period: "mes" | "ano" | null): number | null {
  if (rate == null || !Number.isFinite(rate) || rate < 0 || period == null) return null;
  return period === "ano" ? round2(((1 + rate / 100) ** (1 / 12) - 1) * 100) : round2(rate);
}

export function computeDebtPayoffOrder(debts: readonly DebtPayoffInput[]): DebtPayoffOrder {
  const active = debts.filter((d) => d.situation !== "quitada" && Number(d.outstanding_balance) > 0);
  const scored = active.map((d) => {
    const monthly = monthlyRatePct(d.interest_rate_pct, d.interest_rate_period);
    const overdue = d.situation === "em_atraso";
    const expensiveKind = !!d.kind && (HIGH_COST_DEBT_KINDS as readonly string[]).includes(d.kind);
    // 0 = caro (taxa alta ou tipo caro), 1 = taxa conhecida, 2 = sem taxa.
    const costTier = (monthly != null && monthly >= DEBT_COST_CRITICAL_PM) || (monthly == null && expensiveKind)
      ? 0
      : monthly != null ? 1 : 2;
    const basis: DebtPayoffBasis = overdue
      ? "atraso"
      : monthly != null ? "juros" : expensiveKind ? "tipo_caro" : "menor_saldo";
    return { d, monthly, overdue, costTier, basis };
  });
  scored.sort((a, b) =>
    Number(b.overdue) - Number(a.overdue)
    || (a.overdue ? (b.d.days_overdue ?? 0) - (a.d.days_overdue ?? 0) || b.d.overdue_amount - a.d.overdue_amount : 0)
    || a.costTier - b.costTier
    || (b.monthly ?? -1) - (a.monthly ?? -1)
    || a.d.outstanding_balance - b.d.outstanding_balance
    || a.d.name.localeCompare(b.d.name));
  const items = scored.map((s, index) => ({
    position: index + 1,
    name: s.d.name,
    basis: s.basis,
    outstanding_balance: round2(s.d.outstanding_balance),
    installment_amount: s.d.installment_amount,
    overdue_amount: round2(s.d.overdue_amount),
    days_overdue: s.d.days_overdue,
    monthly_rate_pct: s.monthly,
  }));
  return {
    version: DEBT_PAYOFF_ORDER_VERSION,
    items,
    first_basis: items[0]?.basis ?? null,
    missing_rate: scored.filter((s) => s.monthly == null).map((s) => s.d.name),
  };
}
