// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// shim determinístico do formatador (Deno não tem contexto de privacidade da UI)
const formatPrivateBRL = (n: number): string =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(n || 0));

// Pure factual engine — no arbitrary scores, no linear projections.
// All money in numbers with 2-decimal semantics; caller should format for display.

export type Money = number;

export interface AccountRow {
  id: string;
  name: string;
  type: string;
  opening_balance: number;
  active: boolean;
}

export interface AccountBalanceSnapshotRow {
  account_id: string;
  balance_date: string;
  balance: number;
  status?: string;
  /** `bank_cash_truth.v1`: só `bank_confirmed` pode ancorar o caixa. */
  anchor_kind?: string | null;
  source_document_id?: string | null;
  reconciliation_delta?: number | null;
}

/**
 * Âncora dura (`bank_cash_truth.v1`): snapshot conferido contra extrato oficial,
 * com proveniência documental e delta zero. Posição inferida nunca ancora —
 * ela embute autorizações que o banco ainda vai postar (dupla contagem).
 */
export function isHardBankAnchor(s: AccountBalanceSnapshotRow): boolean {
  if (s.status && s.status !== "confirmed") return false;
  if (s.anchor_kind) return s.anchor_kind === "bank_confirmed";
  // Compatibilidade: snapshot legado só ancora se tiver proveniência documental.
  return Boolean(s.source_document_id);
}


export type PaymentMethod = "account" | "credit_card" | "cash" | "pix" | "other";

export interface TransactionRow {
  id: string;
  account_id: string;
  category_id: string | null;
  type: "income" | "expense" | "transfer";
  status: "confirmed" | "planned";
  amount: number;
  /** Vínculo manual a uma meta de doação (o lançamento continua sendo uma despesa normal). */
  donation_goal_id?: string | null;
  occurred_at: string; // YYYY-MM-DD — data econômica (competência do consumo)
  description: string | null;
  transfer_group_id: string | null;
  payment_method?: PaymentMethod | string | null;
  credit_card_id?: string | null;
  competence_date?: string | null;
  /** Data bancária (caixa) — quando o dinheiro efetivamente entrou/saiu da conta. */
  posted_at?: string | null;
  /** Qualidade da data bancária: statement | import | inferred | manual. */
  posted_at_source?: string | null;
  /** Se preenchido, esta transação é um pagamento de fatura do cartão indicado. */
  settles_card_id?: string | null;
  /** Kind of movement — usado para excluir transferências internas e movimentações de investimento dos totais mensais. */
  movement_kind?: string | null;
  /** Ativo explicitamente escolhido para aplicações/resgates. */
  investment_id?: string | null;
  /** Estorno: despesa original que este crédito devolve (total ou parcial). */
  refund_of_transaction_id?: string | null;
  /** Parcela atual / total de parcelas (compra parcelada no cartão). */
  installment_number?: number | null;
  installments_total?: number | null;
  /** `installment_anticipation.v1`: competência em que a parcela antecipada venceria (NULL = a da fatura). */
  economic_competence_date?: string | null;
  /** Parcela cobrada antes do vencimento do cronograma: liquidação de dívida, não consumo do mês. */
  installment_anticipated?: boolean | null;
  /** Compra parcelada: todas as parcelas compartilham o grupo. */
  purchase_group_id?: string | null;
  purchase_date?: string | null;
}

/** Origens de `posted_at` com autoridade de data bancária real. */
const BANK_POSTING_SOURCES = new Set(["statement", "bank", "ofx", "reconciliation"]);

/** `posted_at` só vale como data de banco quando a origem é bancária. */
export function hasBankPosting(
  t: Pick<TransactionRow, "posted_at" | "posted_at_source">,
): boolean {
  if (!t.posted_at) return false;
  return BANK_POSTING_SOURCES.has(String(t.posted_at_source ?? "inferred"));
}

const monthIndex = (iso: string) => {
  const d = String(iso).slice(0, 10);
  return Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
};

type CarriedProbe = Pick<
  TransactionRow,
  "id" | "payment_method" | "credit_card_id" | "installment_number" | "installments_total"
  | "purchase_group_id" | "purchase_date" | "competence_date" | "occurred_at"
> & { economic_competence_date?: string | null };

/**
 * `goal_consumption.v1` — parcela "carregada": parcela 2+ de compra parcelada no
 * cartão cuja COMPRA foi feita antes do ciclo da fatura em que ela aparece. A
 * decisão de gastar foi tomada naquele mês anterior; a parcela é compromisso, não
 * consumo de agora, então a meta não a conta (fatura, caixa e relatórios
 * continuam contando por competência).
 *
 * Parcela 2+ de compra feita NESTE ciclo (ex.: compra de 30/09 antecipada na
 * fatura de outubro) NÃO é carregada: foi decidida agora. Evidências, nesta ordem:
 *  1. outra parcela do mesmo grupo cai em competência anterior → compra anterior;
 *  2. a compra é de 2+ meses antes da competência → compra anterior;
 *  3. senão, é compra do ciclo atual.
 */
export function buildCarriedInstallmentIds(txs: CarriedProbe[]): Set<string> {
  const earliestByGroup = new Map<string, number>();
  const isInstallment = (t: CarriedProbe) => {
    const isCard = Boolean(t.credit_card_id) || String(t.payment_method ?? "") === "credit_card";
    return isCard && Number(t.installments_total ?? 0) > 1;
  };
  for (const t of txs) {
    if (!isInstallment(t) || !t.purchase_group_id) continue;
    const m = monthIndex(reportingCompetenceDate(t));
    const cur = earliestByGroup.get(t.purchase_group_id);
    if (cur == null || m < cur) earliestByGroup.set(t.purchase_group_id, m);
  }
  const out = new Set<string>();
  for (const t of txs) {
    if (!isInstallment(t) || Number(t.installment_number ?? 0) <= 1) continue;
    const comp = monthIndex(reportingCompetenceDate(t));
    const group = t.purchase_group_id ? earliestByGroup.get(t.purchase_group_id) : undefined;
    if (group != null && group < comp) { out.add(t.id); continue; }
    const purchaseMonth = monthIndex(t.purchase_date ?? t.occurred_at);
    if (comp - purchaseMonth >= 2) out.add(t.id);
  }
  return out;
}

/**
 * Data canônica de CAIXA (`bank_cash_truth.v1`).
 * Precedência: postagem bancária COM autoridade → competência → data econômica.
 * `posted_at_source='inferred'` é palpite do app: não define data de banco.
 * Nunca usar para métricas comportamentais (essas seguem `occurred_at`).
 */
export function cashDateOf(
  t: Pick<TransactionRow, "posted_at" | "posted_at_source" | "competence_date" | "occurred_at">,
): string {
  if (hasBankPosting(t)) return String(t.posted_at);
  return t.competence_date || t.occurred_at;
}

/**
 * Data canônica de COMPETÊNCIA DE RELATÓRIO (`reporting_competence.v1`).
 *
 * Regra do produto: compra que pertence à fatura de agosto é competência de
 * agosto, mesmo tendo ocorrido em 30/07. Gasto em conta/débito/pix segue a data
 * econômica. O extrato/histórico continua exibindo `occurred_at` — são duas
 * verdades diferentes e propositalmente separadas.
 *
 * Toda avaliação mensal (meta por categoria, comparação por categoria,
 * fechamento e assessment composto) recorta período por esta função.
 */
export function reportingCompetenceDate(
  t: Pick<TransactionRow, "payment_method" | "credit_card_id" | "competence_date" | "occurred_at"> & {
    economic_competence_date?: string | null;
  },
): string {
  const isCard = Boolean(t.credit_card_id) || String(t.payment_method ?? "") === "credit_card";
  // `installment_anticipation.v1`: parcela antecipada pertence ao mês em que venceria no
  // cronograma; a fatura (`competence_date`) segue mostrando quando foi cobrada.
  if (isCard && t.economic_competence_date) return String(t.economic_competence_date).slice(0, 10);
  if (isCard && t.competence_date) return String(t.competence_date).slice(0, 10);
  return String(t.occurred_at).slice(0, 10);
}




export interface CreditCardRow {
  id: string;
  name: string;
  total_limit: number;
  closing_day: number;
  due_day: number;
  active: boolean;
}

/**
 * Resolve the effective payment origin for a confirmed tx.
 * Legacy rows may have null payment_method; infer from credit_card_id.
 */
export function txOrigin(t: Pick<TransactionRow, "payment_method" | "credit_card_id">):
  "account" | "credit_card" {
  if (t.credit_card_id) return "credit_card";
  const pm = (t.payment_method ?? "").toString().toLowerCase();
  if (pm === "credit_card") return "credit_card";
  return "account";
}

export interface CategoryRow {
  id: string;
  name: string;
  type: "income" | "expense";
}

export interface GoalRow {
  id: string;
  name: string;
  target_amount: number;
  target_date: string | null;
  status: string;
  /** "savings" (padrão) ou "donation" — metas de doação viram compromisso mensal. */
  kind?: string | null;
  donation_mode?: string | null;
  donation_percent?: number | null;
  monthly_target?: number | null;
  donation_income_scope?: string | null;
  donation_income_category_ids?: string[] | null;
  donation_due_day?: number | null;
  donation_end_date?: string | null;
  /** Despesas confirmadas nesta categoria contam no mês da meta de doação. */
  donation_category_id?: string | null;
  created_at?: string | null;
}

export interface GoalContributionRow {
  goal_id: string;
  amount: number;
  occurred_at: string;
}

export interface InvestmentRow {
  id: string;
  name: string;
  invested_amount: number;
  current_value: number;
  goal_id: string | null;
}

export interface DebtRow {
  id: string;
  name: string;
  outstanding_balance: number;
  original_amount: number;
  installment_amount?: number | null;
  due_day?: number | null;
  status: string;
}

export interface RecurringRow {
  id: string;
  name: string;
  type: "income" | "expense";
  amount: number;
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  next_due_date: string;
  active: boolean;
}

/** Round to 2 decimals to avoid float drift */
export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Sum an array's numeric field (safely) */
const sumBy = <T>(arr: T[], get: (x: T) => number) => round2(arr.reduce((a, b) => a + (get(b) || 0), 0));

/**
 * Saldo por conta (`bank_cash_truth.v1`).
 * Âncora = snapshot CONFIRMADO E conferido contra extrato (`bank_confirmed`).
 * Snapshots inferidos/`pending_review`/`superseded` nunca ancoram.
 * O corte e a aplicação usam a data de CAIXA (`cashDateOf`), não a econômica.
 */
export function computeAccountBalances(
  accounts: AccountRow[],
  txs: TransactionRow[],
  snapshots: AccountBalanceSnapshotRow[] = [],
  opts?: { asOf?: string },
): Record<string, number> {
  const map: Record<string, number> = {};
  const cutoff: Record<string, string> = {};
  const asOf = opts?.asOf ?? null;
  for (const a of accounts) map[a.id] = Number(a.opening_balance || 0);
  const anchors = snapshots
    .filter((x) => isHardBankAnchor(x))
    .filter((x) => !asOf || x.balance_date <= asOf)
    .sort((a, b) => a.balance_date.localeCompare(b.balance_date));

  for (const s of anchors) {
    map[s.account_id] = Number(s.balance);
    cutoff[s.account_id] = s.balance_date;
  }
  const withinWindow = (accountId: string, t: TransactionRow) => {
    const d = cashDateOf(t);
    if (cutoff[accountId] && d <= cutoff[accountId]) return false;
    if (asOf && d > asOf) return false;
    return true;
  };
  for (const t of txs) {
    if (t.status !== "confirmed") continue;
    if (t.type === "transfer") continue;
    // Só afeta a conta se a origem for a própria conta (não cartão).
    if (txOrigin(t) !== "account") continue;
    if (!t.account_id) continue;
    if (!withinWindow(t.account_id, t)) continue;
    const amt = Number(t.amount || 0);
    if (!map[t.account_id] && map[t.account_id] !== 0) map[t.account_id] = 0;
    if (t.type === "income") map[t.account_id] += amt;
    else if (t.type === "expense") map[t.account_id] -= amt;
  }
  // Transferências continuam movendo dinheiro entre contas (pares).
  const groups: Record<string, TransactionRow[]> = {};
  for (const t of txs) {
    if (t.type !== "transfer" || t.status !== "confirmed" || !t.transfer_group_id) continue;
    (groups[t.transfer_group_id] ||= []).push(t);
  }
  for (const legs of Object.values(groups)) {
    if (legs.length < 2) continue;
    const sorted = [...legs].sort((a, b) => a.id.localeCompare(b.id));
    const src = sorted[0];
    const dst = sorted[1];
    if (!withinWindow(src.account_id, src)) continue;
    if (!withinWindow(dst.account_id, dst)) continue;
    const amt = Number(src.amount || 0);
    map[src.account_id] = (map[src.account_id] || 0) - amt;
    map[dst.account_id] = (map[dst.account_id] || 0) + amt;
  }
  for (const k of Object.keys(map)) map[k] = round2(map[k]);
  return map;

}

export function computeTotalCash(accounts: AccountRow[], txs: TransactionRow[], snapshots: AccountBalanceSnapshotRow[] = [], opts?: { asOf?: string }): number {
  const bals = computeAccountBalances(accounts, txs, snapshots, opts);
  return round2(Object.values(bals).reduce((a, b) => a + b, 0));

}

/** Fatura em aberto (estimativa v1): soma expenses confirmadas com credit_card_id.
 *  Pagamentos de fatura (transactions payment_method='account' quitando cartão)
 *  ainda não são modelados; considerar limitação e exibir como "estimativa". */
export function computeCreditCardOutstanding(txs: TransactionRow[], cardId?: string): number {
  let total = 0;
  for (const t of txs) {
    if (t.status !== "confirmed" || t.type !== "expense") continue;
    if (cardId) {
      if (t.credit_card_id === cardId) total += Number(t.amount || 0);
      if (t.settles_card_id === cardId) total -= Number(t.amount || 0);
    } else {
      if (txOrigin(t) === "credit_card") total += Number(t.amount || 0);
      if (t.settles_card_id) total -= Number(t.amount || 0);
    }
  }
  return round2(Math.max(0, total));
}

export function computeCreditCardOutstandingByCard(txs: TransactionRow[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const t of txs) {
    if (t.status !== "confirmed" || t.type !== "expense") continue;
    if (t.credit_card_id) map[t.credit_card_id] = (map[t.credit_card_id] || 0) + Number(t.amount || 0);
    if (t.settles_card_id) map[t.settles_card_id] = (map[t.settles_card_id] || 0) - Number(t.amount || 0);
  }
  for (const k of Object.keys(map)) map[k] = round2(Math.max(0, map[k]));
  return map;
}

/** Month = "YYYY-MM" */
export function isInMonth(dateStr: string, ym: string): boolean {
  return dateStr.startsWith(ym);
}

/** Kinds que NÃO representam consumo nem renda comportamental (transferência entre contas
 *  próprias, aplicação/resgate de investimento, transferências externas de/para terceiros).
 *  Afetam caixa, mas ficam fora de totais comportamentais e insights. */
export const EXCLUDED_MOVEMENT_KINDS = new Set([
  "internal_transfer",
  "investment_application",
  "investment_redemption",
  "investment_yield",
  "loan_proceeds",
  "external_transfer_in",
  "external_transfer_out",
]);

/** Transferências externas (PIX de/para terceiros): afetam caixa, nunca resultado,
 *  e NÃO usam `transfer_group_id` (não são pares entre contas próprias). */
export const EXTERNAL_TRANSFER_KINDS = new Set([
  "external_transfer_in",
  "external_transfer_out",
]);

/**
 * `pix_consumption.v2` — Pix/transferência a pessoa com categoria de CONSUMO conta como gasto (promovido a
 * `movement_kind = 'transaction'` no banco, gatilho `trg_zz_promote_categorized_transfer`). Fora de consumo:
 * dívida/empréstimo, divisão de rolê/reembolso, fatura, aplicação/investimento e transferência.
 * Espelha `public.category_is_consumption` (SQL); `pix-consumption-contract.test.ts` confere que os dois não divergem.
 */
export const NON_CONSUMPTION_CATEGORY_SOURCE = "(aplica[cç]|investiment|poupan|d[ií]vida|empr[eé]stimo|financiament|divis[aã]o|reembols|fatura|transfer[eê]ncia)";
const NON_CONSUMPTION_CATEGORY_RX = new RegExp(NON_CONSUMPTION_CATEGORY_SOURCE, "i");
export function isConsumptionCategoryName(name?: string | null, slug?: string | null): boolean {
  return !NON_CONSUMPTION_CATEGORY_RX.test(`${name ?? ""} ${slug ?? ""}`);
}

/**
 * `income_classification.v1` — entrada por Pix/TED com categoria de RENDA conta como renda (promovida a
 * `movement_kind = 'transaction'` pelo mesmo gatilho `trg_zz_promote_categorized_transfer`). Fora da renda: o que é
 * fora do consumo e também estorno e resgate (entram no caixa, mas não são renda). Espelha
 * `public.category_is_earned_income` (SQL); `income-classification-contract.test.ts` confere que os dois não divergem.
 */
export const NON_EARNED_INCOME_CATEGORY_SOURCE = "(aplica[cç]|investiment|poupan|d[ií]vida|empr[eé]stimo|financiament|divis[aã]o|reembols|fatura|transfer[eê]ncia|estorn|resgat)";
const NON_EARNED_INCOME_CATEGORY_RX = new RegExp(NON_EARNED_INCOME_CATEGORY_SOURCE, "i");
export function isEarnedIncomeCategoryName(name?: string | null, slug?: string | null): boolean {
  return !NON_EARNED_INCOME_CATEGORY_RX.test(`${name ?? ""} ${slug ?? ""}`);
}

export function isExternalTransfer(t: Pick<TransactionRow, "movement_kind">): boolean {
  return EXTERNAL_TRANSFER_KINDS.has(String(t.movement_kind ?? ""));
}


/** Versão canônica do motor comportamental — deve casar com o `formula_version`
 *  registrado em `financial_daily_facts` e nos templates de relatório. */
export const FORMULA_VERSION = "financial_daily.v2";

/** Regra canônica única para totais mensais reais — usada em Home, relatórios e insights.
 *  Espelha exatamente `public.is_behavioral_consumption` (SQL):
 *  - status confirmado;
 *  - `type <> 'transfer'` e `transfer_group_id IS NULL`;
 *  - `movement_kind` = 'transaction' (nenhum kind patrimonial nem refund);
 *  - `settles_card_id IS NULL` (fatura fica fora). */
export function isRealMonthlyMovement(t: TransactionRow): boolean {
  if (t.status !== "confirmed") return false;
  if (t.type === "transfer") return false;
  if (t.transfer_group_id) return false;
  const mk = (t.movement_kind ?? "transaction").toString();
  if (EXCLUDED_MOVEMENT_KINDS.has(mk)) return false;
  if (mk !== "transaction") return false;
  if (t.settles_card_id) return false;
  return true;
}

/**
 * Valor assinado da métrica comportamental — paridade estrita com o SQL
 * `refresh_financial_daily_facts`:
 * - despesa comum (`is_behavioral_consumption`) soma consumo;
 * - refund abate consumo APENAS quando `type='income'` e
 *   `transfer_group_id IS NULL`; refund como expense é dado inconsistente
 *   e retorna 0 (não abate, não conta como despesa);
 * - entradas comuns somam renda;
 * - qualquer outro kind patrimonial, transferência ou fatura retorna 0.
 */
export function behavioralMetricAmount(
  t: TransactionRow,
  metric: "expense" | "income",
): number {
  if (t.status !== "confirmed" || t.type === "transfer") return 0;
  const mk = (t.movement_kind ?? "transaction").toString();
  if (mk === "refund") {
    if (metric !== "expense") return 0;
    if (t.type !== "income") return 0;
    if (t.transfer_group_id) return 0;
    return -Number(t.amount || 0);
  }
  if (!isRealMonthlyMovement(t) || t.type !== metric) return 0;
  return Number(t.amount || 0);
}

/**
 * `installment_day_rule.v1` — compra parcelada no cartão: cada parcela guarda `occurred_at` = dia da COMPRA, então
 * somar todas as linhas por data jogaria a compra inteira (e as parcelas antecipadas) no dia em que ela foi feita.
 * Para indicador de DIA/ritmo/projeção do mês, vale a 1ª parcela no dia da compra; as demais entram pela fatura
 * (competência). `bridges` (conciliação caixa × resultado) continua na regra de compra inteira: não usa estas funções.
 */
export function isLaterInstallment(
  t: Pick<TransactionRow, "credit_card_id" | "payment_method" | "installment_number" | "installments_total">,
): boolean {
  const isCard = Boolean(t.credit_card_id) || String(t.payment_method ?? "") === "credit_card";
  return isCard && Number(t.installments_total ?? 0) > 1 && Number(t.installment_number ?? 0) > 1;
}

/** `behavioralMetricAmount` para indicadores de dia: parcela 2+ de compra parcelada não é gasto de nenhum dia. */
export function behavioralDayAmount(t: TransactionRow, metric: "expense" | "income"): number {
  if (metric === "expense" && isLaterInstallment(t) && String(t.movement_kind ?? "transaction") !== "refund") return 0;
  return behavioralMetricAmount(t, metric);
}

/** Gasto comportamental por data da compra (`installment_day_rule.v1`): base de média diária, ritmo e projeção do mês. */
export function computeDayLevelExpense(
  txs: TransactionRow[],
  range: { start: string; end: string },
): number {
  let expense = 0;
  for (const t of txs) {
    if (t.occurred_at < range.start || t.occurred_at > range.end) continue;
    expense += behavioralDayAmount(t, "expense");
  }
  return round2(expense);
}

// Totais mensais financeiros usam competência de relatório (fatura do cartão).
// Métricas de hábito/ritmo continuam em `computeBehavioralExpense`/`occurred_at`.
export function computeMonthlyTotals(txs: TransactionRow[], ym: string) {
  let income = 0, expense = 0;
  for (const t of txs) {
    if (!isInMonth(reportingCompetenceDate(t), ym)) continue;
    income += behavioralMetricAmount(t, "income");
    expense += behavioralMetricAmount(t, "expense");
  }
  // Sem clamp: estorno abate honestamente a despesa da competência.
  return { income: round2(income), expense: round2(expense), net: round2(income - expense) };
}

/** Despesa comportamental em intervalo inclusivo [start,end] (YYYY-MM-DD).
 *  Mesma regra de `computeMonthlyTotals`: exclui transferências, movimentações
 *  de investimento, pagamento de fatura; `refund` abate (sem clamp em 0). */
export function computeBehavioralExpense(
  txs: TransactionRow[],
  range: { start: string; end: string },
): number {
  let expense = 0;
  for (const t of txs) {
    if (t.occurred_at < range.start || t.occurred_at > range.end) continue;
    expense += behavioralMetricAmount(t, "expense");
  }
  return round2(expense);
}

export function computeMonthlyIncomeExpense(
  txs: TransactionRow[],
  ym: string,
  filter?: { origin?: "account" | "credit_card" | "all" },
) {
  const origin = filter?.origin ?? "all";
  const inMonth = txs.filter((t) => isInMonth(t.occurred_at, ym));
  const scoped = origin === "all" ? inMonth : inMonth.filter((t) => txOrigin(t) === origin);
  let income = 0, expense = 0;
  for (const t of scoped) {
    income += behavioralMetricAmount(t, "income");
    expense += behavioralMetricAmount(t, "expense");
  }
  // Sem clamp: estorno abate honestamente a despesa da competência.
  return { income: round2(income), expense: round2(expense), net: round2(income - expense) };
}

// ────────────────────────────────────────────────────────────────────────────
// Fluxo bancário LITERAL (extrato) — usado nos KPIs da Home.
// Diferente de `isRealMonthlyMovement`, aqui incluímos resgates/aplicações de
// investimento e refunds como movimentos brutos da conta. Não deve ser usado
// para métricas comportamentais de "gastos de consumo".
// ────────────────────────────────────────────────────────────────────────────

export interface AccountStatementTotals {
  accountIn: number;
  accountOut: number;
  cardOut: number;
  net: number;
}

export function isGrossAccountMovement(
  t: TransactionRow,
  opts?: { scopeAccountId?: string },
): boolean {
  // status !== "confirmed" cobre planned/cancelled/deleted (nunca regredir).
  if (t.status !== "confirmed") return false;
  if (t.type === "transfer") return false;
  if (txOrigin(t) !== "account") return false;
  // Pagamento de fatura (settles_card_id) É um débito bancário real e conta em accountOut.
  const mk = (t.movement_kind ?? "transaction").toString();
  // No consolidado, transferências internas se cancelam entre contas próprias.
  if (mk === "internal_transfer" && !opts?.scopeAccountId) return false;
  return true;
}

export function isGrossCardMovement(t: TransactionRow): boolean {
  if (t.status !== "confirmed") return false;
  if (t.type !== "expense") return false;
  if (txOrigin(t) !== "credit_card") return false;
  const mk = (t.movement_kind ?? "transaction").toString();
  if (mk === "internal_transfer") return false;
  return true;
}

/**
 * Totais brutos para os KPIs "Entrou / Saiu / Fatura" da Home.
 * - Refund entra em accountIn (crédito real na conta), nunca abate accountOut.
 * - Aplicação em investimento → accountOut. Resgate → accountIn.
 * - Fatura do cartão fica separada em cardOut.
 */
export function computeAccountStatementTotals(
  txs: TransactionRow[],
  range: { start: string; end: string },
  opts?: { scopeAccountId?: string },
): AccountStatementTotals {
  const scope = opts?.scopeAccountId ?? null;
  let accountIn = 0;
  let accountOut = 0;
  let cardOut = 0;
  for (const t of txs) {
    // Fluxo bancário usa data de CAIXA; itens de cartão seguem a data econômica.
    const refDate = txOrigin(t) === "credit_card" ? t.occurred_at : cashDateOf(t);
    if (refDate < range.start || refDate > range.end) continue;
    if (scope && t.account_id !== scope) {
      // Para transferências internas (par), inclui apenas se a perna é da conta escopada.
      // Caso contrário, ignora — mas para as demais movimentações permanece o filtro de conta.
      if (t.type !== "transfer") continue;
    }
    if (t.type === "transfer") {
      // Perna do transfer só aparece no filtro por conta específica.
      if (!scope || t.account_id !== scope) continue;
      const amt = Number(t.amount || 0);
      // Sem sinal explícito: usamos o par (transfer_group_id) — a perna com id menor é a origem.
      // Heurística mínima: se houver contraparte no mesmo grupo, decidimos pelo ordering; senão, ignora.
      const peers = txs.filter((x) => x.transfer_group_id && x.transfer_group_id === t.transfer_group_id);
      if (peers.length < 2) continue;
      const sorted = [...peers].sort((a, b) => a.id.localeCompare(b.id));
      const isSource = sorted[0].id === t.id;
      if (isSource) accountOut += amt; else accountIn += amt;
      continue;
    }
    if (isGrossAccountMovement(t, { scopeAccountId: scope ?? undefined })) {
      const amt = Number(t.amount || 0);
      if (t.type === "income") accountIn += amt;
      else if (t.type === "expense") accountOut += amt;
      continue;
    }
    if (isGrossCardMovement(t)) {
      cardOut += Number(t.amount || 0);
    }
  }
  const rIn = round2(accountIn);
  const rOut = round2(Math.max(0, accountOut));
  const rCard = round2(Math.max(0, cardOut));
  return { accountIn: rIn, accountOut: rOut, cardOut: rCard, net: round2(rIn - rOut - rCard) };
}

/**
 * Breakdown de categorias — usa a MESMA regra comportamental dos totais mensais
 * (`behavioralMetricAmount`): estorno abate, transferência/investimento/fatura
 * ficam fora. Nunca somar `amount` cru aqui.
 */
/**
 * Atribuição canônica de categoria para estornos (`finance_contract.v9`).
 *
 * Um estorno pertence economicamente à categoria da despesa que ele devolve.
 * Sem isso, "Estorno Uber" abate uma categoria genérica e Transporte segue
 * inflado — o total do mês fecha, mas a leitura por categoria mente.
 */
export function buildRefundAttribution(
  txs: Pick<TransactionRow, "id" | "category_id" | "refund_of_transaction_id" | "movement_kind">[],
): Map<string, string | null> {
  const categoryById = new Map<string, string | null>();
  for (const t of txs) categoryById.set(t.id, t.category_id ?? null);

  const attribution = new Map<string, string | null>();
  for (const t of txs) {
    const original = t.refund_of_transaction_id;
    if (!original) continue;
    if (!categoryById.has(original)) continue;
    attribution.set(t.id, categoryById.get(original) ?? null);
  }
  return attribution;
}

/** Categoria efetiva de uma linha: a do estorno cede lugar à da despesa original. */
export function effectiveCategoryId(
  t: Pick<TransactionRow, "id" | "category_id">,
  attribution?: Map<string, string | null>,
): string | null {
  if (attribution?.has(t.id)) return attribution.get(t.id) ?? null;
  return t.category_id ?? null;
}

/**
 * Despesa (ou receita) do mês por categoria — `reporting_competence.v1`.
 *
 * Recorta por COMPETÊNCIA canônica: compra de cartão pertence ao mês da fatura.
 * É a mesma lente do teto por categoria, do relatório e do Nino — sem isso a
 * mesma categoria mostrava dois valores diferentes em duas telas.
 */
export function computeCategoryBreakdown(
  txs: TransactionRow[],
  categories: CategoryRow[],
  ym: string,
  type: "income" | "expense" = "expense"
) {
  const byCat: Record<string, number> = {};
  const attribution = buildRefundAttribution(txs);
  for (const t of txs) {
    if (!isInMonth(reportingCompetenceDate(t), ym)) continue;
    const signed = behavioralMetricAmount(t, type);
    if (signed === 0) continue;
    const key = effectiveCategoryId(t, attribution) ?? "__none__";
    byCat[key] = (byCat[key] || 0) + signed;
  }


  const catName = (id: string) =>
    id === "__none__" ? "Sem categoria" : categories.find((c) => c.id === id)?.name ?? "Categoria removida";
  const total = round2(Object.values(byCat).reduce((a, b) => a + b, 0));
  return Object.entries(byCat)
    .map(([id, v]) => ({ id, name: catName(id), amount: round2(v), share: total > 0 ? round2(v) / total : 0 }))
    .filter((row) => row.amount !== 0)
    .sort((a, b) => b.amount - a.amount);
}

export interface GoalProgressFacts {
  contributed: number;
  investedLinked: number;
  total: number;
  remaining: number;
  pct: number;
}

/**
 * Helper puro e canônico de progresso de meta:
 * contribuições da meta + valor atual dos investimentos vinculados a ela.
 * Fonte única — App, Pulso, MCP e Nino devem delegar aqui.
 */
export function computeGoalProgressFacts(
  targetAmount: number | string,
  goalId: string,
  contributions: Array<{ goal_id: string; amount: number | string }> = [],
  investments: Array<{ goal_id: string | null; current_value: number | string }> = [],
): GoalProgressFacts {
  const contributed = round2(
    sumBy(contributions.filter((c) => c.goal_id === goalId), (c) => Number(c.amount ?? 0)),
  );
  const investedLinked = round2(
    sumBy(investments.filter((i) => i.goal_id === goalId), (i) => Number(i.current_value ?? 0)),
  );
  const total = round2(contributed + investedLinked);
  const target = Number(targetAmount) || 0;
  const remaining = round2(Math.max(0, target - total));
  const pct = target > 0 ? Math.min(1, total / target) : 0;
  return { contributed, investedLinked, total, remaining, pct };
}

export function computeGoalProgress(
  goal: GoalRow,
  contributions: GoalContributionRow[],
  investments: Array<{ goal_id: string | null; current_value: number | string }> = [],
): GoalProgressFacts {
  return computeGoalProgressFacts(goal.target_amount, goal.id, contributions, investments);
}

/** Valor atual total da carteira de investimentos. */
export function computeInvestmentsTotal(
  investments: Array<{ current_value: number | string }> = [],
): number {
  return round2(sumBy(investments, (i) => Number(i.current_value ?? 0)));
}

/** Principal efetivamente aportado (custo), sem rendimento. */
export function computeInvestedPrincipal(
  investments: Array<{ invested_amount: number | string }> = [],
): number {
  return round2(sumBy(investments, (i) => Number(i.invested_amount ?? 0)));
}

/** Saldo devedor total das dívidas ativas (exclui liquidadas). */
export function computeActiveDebtsTotal(
  debts: Array<{ status?: string | null; outstanding_balance: number | string }> = [],
): number {
  return round2(
    sumBy(debts.filter((d) => (d.status ?? "active") === "active"), (d) => Number(d.outstanding_balance ?? 0)),
  );
}

/** Intervalo inclusivo do mês YYYY-MM (sem depender do timezone do browser). */
export function monthRangeOfYM(ym: string): { start: string; end: string } {
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${ym}-01`, end: `${ym}-${String(last).padStart(2, "0")}` };
}

export function computeNetWorth(
  accounts: AccountRow[],
  txs: TransactionRow[],
  investments: InvestmentRow[],
  debts: DebtRow[],
  snapshots: AccountBalanceSnapshotRow[] = [],
  opts?: { asOf?: string },
) {
  const cash = computeTotalCash(accounts, txs, snapshots, opts);
  const invested = sumBy(investments, (i) => Number(i.current_value));
  const cardsOwed = computeCreditCardOutstanding(txs);
  const cashAsset = round2(Math.max(0, cash));
  const accountOverdraft = round2(Math.max(0, -cash));
  const otherDebts = sumBy(
    debts.filter((d) => d.status === "active"),
    (d) => Number(d.outstanding_balance)
  );
  const assets = round2(cashAsset + invested);
  const owed = round2(accountOverdraft + cardsOwed + otherDebts);
  const net = round2(assets - owed);
  return { cash, cashAsset, accountOverdraft, invested, assets, cardsOwed, otherDebts, owed, net };
}

export function nextRecurringOccurrences(recurring: RecurringRow[], horizonDays: number, today = new Date()) {
  const result: { id: string; name: string; type: "income" | "expense"; amount: number; date: string }[] = [];
  const t0 = new Date(today);
  t0.setHours(0, 0, 0, 0);
  const t1 = new Date(t0);
  t1.setDate(t1.getDate() + horizonDays);
  for (const r of recurring) {
    if (!r.active) continue;
    const cursor = new Date(r.next_due_date + "T00:00:00");
    while (cursor <= t1) {
      if (cursor >= t0) {
        result.push({ id: r.id, name: r.name, type: r.type, amount: Number(r.amount), date: cursor.toISOString().slice(0, 10) });
      }
      if (r.frequency === "daily") cursor.setDate(cursor.getDate() + 1);
      else if (r.frequency === "weekly") cursor.setDate(cursor.getDate() + 7);
      else if (r.frequency === "monthly") cursor.setMonth(cursor.getMonth() + 1);
      else if (r.frequency === "yearly") cursor.setFullYear(cursor.getFullYear() + 1);
      else break;
    }
  }
  return result.sort((a, b) => a.date.localeCompare(b.date));
}

export function computeUpcomingCommitments(
  recurring: RecurringRow[],
  plannedTxs: TransactionRow[],
  horizonDays = 30
) {
  const today = todayISO();
  const horizon = new Date(`${today}T00:00:00`);
  horizon.setDate(horizon.getDate() + horizonDays);
  const horizonISO = todayISO(horizon);
  const next = nextRecurringOccurrences(recurring, horizonDays);
  const planned = plannedTxs
    .filter((t) => t.status === "planned" && t.type !== "transfer" && !t.settles_card_id && t.occurred_at >= today && t.occurred_at <= horizonISO)
    .map((t) => ({ id: t.id, name: t.description || "Compromisso", type: t.type as "income" | "expense", amount: Number(t.amount), date: t.occurred_at }));
  const combined = [...next, ...planned].sort((a, b) => a.date.localeCompare(b.date));
  const totalExpense = sumBy(combined.filter((c) => c.type === "expense"), (c) => c.amount);
  const totalIncome = sumBy(combined.filter((c) => c.type === "income"), (c) => c.amount);
  return { items: combined, totalIncome, totalExpense };
}

// ────────────────────────────────────────────────────────────────────────────
// Disponível até o fim do período — projeção conservadora usada na Home.
// Fórmula: saldo atual em conta + entradas planejadas − despesas planejadas
//          − recorrências previstas − fatura em aberto do cartão.
// Não usa média histórica nem projeção linear.
// ────────────────────────────────────────────────────────────────────────────
export interface AvailableUntilInput {
  accounts: AccountRow[];
  txs: TransactionRow[];
  recurring: RecurringRow[];
  snapshots?: AccountBalanceSnapshotRow[];
  endDate: string; // inclusive YYYY-MM-DD
  today?: Date;
  /** Dívida oficial de cartão (card_exposure.v2). Quando informada, tem
   *  precedência absoluta sobre a estimativa por transações. */
  cardDebtOverride?: number | null;
}

export interface AvailableUntilOutput {
  currentCash: number;
  plannedIncome: number;
  plannedExpense: number;
  recurringOut: number;
  recurringIn: number;
  cardsOwed: number;
  available: number;
}

/**
 * Lançamento futuro já registrado: planejado OU confirmado com data depois de hoje, sem cartão.
 * O saldo de hoje não o contém e a estimativa de renda o descarta como duplicado; sem isto
 * (ex.: salário lançado na véspera) ele sumiria da projeção.
 */
export function isScheduledFutureTx(
  t: Pick<TransactionRow, "status" | "type" | "occurred_at" | "settles_card_id"> & { credit_card_id?: string | null; payment_method?: string | null },
  todayIso: string,
): boolean {
  if (t.type === "transfer" || t.settles_card_id) return false;
  if (t.status === "planned") return true;
  if (t.status !== "confirmed") return false;
  if (t.credit_card_id || String(t.payment_method ?? "") === "credit_card") return false;
  return String(t.occurred_at ?? "").slice(0, 10) > todayIso;
}

export function computeAvailableUntil(input: AvailableUntilInput): AvailableUntilOutput {
  const today = input.today ?? new Date();
  const currentCash = computeTotalCash(
    input.accounts,
    input.txs,
    input.snapshots ?? [],
    { asOf: todayISO(today) },
  );
  const end = new Date(input.endDate + "T23:59:59");
  const horizonDays = Math.max(0, Math.ceil((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)));
  let plannedIncome = 0;
  let plannedExpense = 0;
  for (const t of input.txs) {
    if (!isScheduledFutureTx(t, todayISO(today))) continue;
    // Pagamento de fatura planejado NÃO entra em compromissos: a fatura já é
    // descontada em `cardsOwed`. Somar os dois contaria a mesma dívida 2x.
    if (t.settles_card_id) continue;
    if (t.occurred_at < todayISO(today) || t.occurred_at > input.endDate) continue;
    const amt = Number(t.amount || 0);
    if (t.type === "income") plannedIncome += amt;
    else if (t.type === "expense") plannedExpense += amt;
  }
  const next = nextRecurringOccurrences(input.recurring, horizonDays, today);
  const recurringIn = sumBy(next.filter((r) => r.type === "income"), (r) => r.amount);
  const recurringOut = sumBy(next.filter((r) => r.type === "expense"), (r) => r.amount);
  const cardsOwed = input.cardDebtOverride == null
    ? computeCreditCardOutstanding(input.txs)
    : round2(Number(input.cardDebtOverride));
  const available = round2(currentCash + plannedIncome + recurringIn - plannedExpense - recurringOut - cardsOwed);
  return {
    currentCash: round2(currentCash),
    plannedIncome: round2(plannedIncome),
    plannedExpense: round2(plannedExpense),
    recurringIn: round2(recurringIn),
    recurringOut: round2(recurringOut),
    cardsOwed: round2(cardsOwed),
    available,
  };
}

/** Format helpers used across UI */
export function formatBRL(n: number): string {
  return formatPrivateBRL(n);
}

// ── Âncora de data única: America/Sao_Paulo (contrato P2-4) ──────────────────
// Nunca usar o timezone do browser para datas financeiras: fim de mês e
// meia-noite divergiriam entre App, Edge Functions e banco.
const SP_TZ = "America/Sao_Paulo";

/** Data de hoje em America/Sao_Paulo (YYYY-MM-DD). Fonte única no app. */
export function todaySP(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SP_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  return parts; // en-CA já entrega YYYY-MM-DD
}

export function currentMonthYM(now = new Date()): string {
  return todaySP(now).slice(0, 7);
}

export function todayISO(now = new Date()): string {
  return todaySP(now);
}
