// ExecutedIRBridge (`nino_semantic_ir.v4`)
//
// Traduz o RESULTADO real de uma engine em `executed_ir` — o que de fato foi
// calculado. Sem isso, o gate de preservação não tem como saber que a engine
// respondeu outro recorte, e um filtro perdido virava "resposta confiante".
//
// Duas fontes, nesta ordem:
// 1. `result.executed_ir` declarado pela própria engine (verdade preferida);
// 2. leitura estrutural de resultados canônicos que já carregam período e
//    filtros aplicados — derivação determinística, nunca invenção.
// Nada além disso: engine que não declara nem carrega estrutura devolve `null`
// e a preservação falha fechada.
import type { FinancialQueryV3 } from "./FinancialIRv3.ts";
import type { ExecutedIR } from "./SemanticPreservation.ts";
import type { FinancialFilter } from "./FinancialQueryIR.ts";

const FILTER_FIELDS = ["category", "merchant", "card", "account", "payment_method"] as const;

function filtersFromRecord(raw: unknown): FinancialFilter[] {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const out: FinancialFilter[] = [];
  for (const field of FILTER_FIELDS) {
    const value = obj[field];
    if (value == null || value === "") continue;
    out.push({ field, op: "eq", value: String(value) });
  }
  return out;
}

/**
 * Converte somente o escopo que a engine declarou ter APLICADO, quando ele
 * confirma um filtro explícito do IR. Escopos vindos de "delas/essas" vivem
 * no GroundedReference e são validados separadamente pelo Fulfillment Gate;
 * tratá-los como filtro novo aqui criaria um falso `filter_added`.
 */
function filtersFromAppliedReferenceScope(
  requested: FinancialQueryV3,
  result: unknown,
): FinancialFilter[] {
  const hasRequestedCategory = requested.filters.some((filter) => filter.field === "category");
  if (!hasRequestedCategory) return [];
  const r = (result ?? {}) as Record<string, unknown>;
  const scope = r.applied_reference_scope as Record<string, unknown> | null | undefined;
  if (!scope || scope.target !== "category" || !Array.isArray(scope.entity_labels)) return [];
  return [...new Set(scope.entity_labels.map((value) => String(value).trim()).filter(Boolean))]
    .map((value) => ({ field: "category" as const, op: "eq" as const, value }));
}

function declared(result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  const e = r.executed_ir as Partial<ExecutedIR> | undefined;
  if (!e || typeof e !== "object" || !e.metric || !e.time) return null;
  return {
    metric: String(e.metric),
    filters: Array.isArray(e.filters) ? e.filters as FinancialFilter[] : [],
    time: {
      aspect: e.time.aspect!,
      from: e.time.from ?? null,
      to: e.time.to ?? null,
      n: e.time.n ?? null,
      exclude_partial: Boolean(e.time.exclude_partial),
    },
    grain: (e.grain ?? "none") as ExecutedIR["grain"],
    reduce: (e.reduce ?? "sum") as ExecutedIR["reduce"],
    group_by: Array.isArray(e.group_by) ? e.group_by.map(String) : [],
    comparison_baseline: e.comparison_baseline ?? "period",
    comparison_baseline_window: e.comparison_baseline_window ?? null,
    partial: Boolean(e.partial),
  };
}

/** Derivação estrutural de compare_periods. */
function fromPeriodComparison(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.total_a == null || r.total_b == null || !Array.isArray(r.by_group)) return null;
  if (requested.legacy_operation !== "compare") return null;
  const groupEcho = String(r.requested_group_by ?? "none");
  const requestedGroup = groupEcho === "category" ? ["category"] : groupEcho === "merchant" ? ["merchant"] : [];
  return {
    metric: requested.metric,
    filters: filtersFromAppliedReferenceScope(requested, result),
    time: {
      aspect: requested.time.aspect,
      from: requested.time.from,
      to: requested.time.to,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: requestedGroup,
    comparison_baseline: "period",
    comparison_baseline_window: null,
    partial: false,
  };
}

/** Derivação estrutural da comparação contra média histórica. */
function fromMonthlyAverageComparison(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.baseline_statistic !== "mean" || !Array.isArray(r.by_group)) return null;
  if (requested.legacy_operation !== "compare") return null;
  const target = (r.target_period ?? {}) as Record<string, unknown>;
  return {
    metric: requested.metric,
    filters: filtersFromAppliedReferenceScope(requested, result),
    time: {
      aspect: requested.time.aspect,
      from: target.from ? String(target.from) : requested.time.from,
      to: target.to ? String(target.to) : requested.time.to,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: String(r.requested_group_by ?? "none") === "category" ? ["category"] : [],
    comparison_baseline: "mean_previous_complete_months",
    comparison_baseline_window: Number(r.baseline_window_months ?? r.requested_comparison_baseline_window ?? 0) || null,
    partial: false,
  };
}

/** Derivação estrutural da distribuição por estabelecimento. */
function fromMerchantDistribution(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.engine !== "merchant_distribution" || !Array.isArray(r.merchants)) return null;
  const period = (r.period ?? {}) as Record<string, unknown>;
  const category = (r.category ?? {}) as Record<string, unknown>;
  const filters: FinancialFilter[] = [];
  if (category.name) filters.push({ field: "category", op: "eq", value: String(category.name) });
  return {
    metric: requested.metric,
    filters,
    time: {
      aspect: requested.time.aspect,
      from: period.from ? String(period.from) : null,
      to: period.to ? String(period.to) : null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: ["merchant"],
    comparison_baseline: requested.comparison_baseline ?? "period",
    comparison_baseline_window: requested.comparison_baseline_window ?? null,
    partial: false,
  };
}

/** Derivação estrutural do perfil de um estabelecimento, inclusive quando o
 * motor aplicou simultaneamente o recorte de categoria. */
function fromMerchantProfile(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.engine !== "merchant_profile" || r.total_metric == null) return null;
  const period = (r.period ?? {}) as Record<string, unknown>;
  return {
    metric: requested.metric,
    filters: filtersFromRecord(r.filters),
    time: {
      aspect: requested.time.aspect,
      from: period.from ? String(period.from) : null,
      to: period.to ? String(period.to) : null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: [],
    comparison_baseline: requested.comparison_baseline ?? "period",
    comparison_baseline_window: requested.comparison_baseline_window ?? null,
    partial: false,
  };
}

/**
 * Agregação genérica (`nino_generic_aggregate.v1`): filtros, dimensão e janela
 * vêm do que o motor APLICOU; aspecto/grão/redução seguem o pedido porque o
 * motor só soma na janela dada (a elegibilidade já barra tendência sem série).
 */
function fromSpendingAggregate(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.engine !== "spending_aggregate" || !Array.isArray(r.groups)) return null;
  const e = (r.executed_ir ?? {}) as Record<string, unknown>;
  const time = (e.time ?? {}) as Record<string, unknown>;
  return {
    metric: String(e.metric ?? requested.metric),
    filters: Array.isArray(e.filters) ? e.filters as FinancialFilter[] : [],
    time: {
      aspect: requested.time.aspect,
      from: time.from ? String(time.from) : null,
      to: time.to ? String(time.to) : null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: Array.isArray(e.group_by) ? e.group_by.map(String) : [],
    comparison_baseline: requested.comparison_baseline ?? "period",
    comparison_baseline_window: requested.comparison_baseline_window ?? null,
    partial: false,
  };
}

/** Derivação estrutural de `spending_report` (analyze_spending). */
function fromSpendingReport(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.kind !== "spending_report") return null;
  const period = (r.period ?? {}) as Record<string, unknown>;
  return {
    // A engine fala "expense"/"income"; o contrato fala `expense_amount`.
    metric: r.metric === "income" ? "income_amount" : r.metric === "expense" ? "expense_amount" : String(r.metric ?? requested.metric),
    // "Por cartão"/"por conta" fixa a origem (payment_method) só para não misturar
    // "Sem cartão" no ranking: é a dimensão, não um filtro que o usuário pediu.
    filters: filtersFromRecord(r.filters).filter((f) =>
      !(f.field === "payment_method"
        && ["card", "account"].includes(String(r.group_by ?? ""))
        && !(requested.filters ?? []).some((q) => q.field === "payment_method"))),
    time: {
      aspect: requested.time.aspect,
      from: period.from ? String(period.from) : null,
      to: period.to ? String(period.to) : null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    // `breakdown` é a renderização DEFAULT da engine: quando a pergunta não
    // pediu dimensão, isso não é troca de recorte — só apresentação. Dimensão
    // pedida é comparada de verdade.
    group_by: (requested.group_by ?? []).length
      ? [String(r.group_by ?? "category")]
      : [],
    partial: r.data_limit === "no_data",
  };
}

/**
 * Métricas de ESTADO (o que você tem agora): saldo, patrimônio, dívida, metas,
 * parcelas futuras e saúde financeira. As engines delas não carregam período
 * nem filtros no resultado, então antes disso o gate de preservação devolvia
 * `executed_ir_missing` e bloqueava perguntas básicas como "qual meu saldo?".
 * Aqui só declaramos o que de fato rodou: a engine devolveu um resultado
 * estruturado e, quando houve filtro de categoria (metas), ela confirmou que o
 * aplicou (`category_filter.applied`). Filtro pedido e não aplicado continua
 * falhando fechado (`filter_lost`).
 */
const STATE_METRICS = new Set(["balance", "net_worth", "debt_balance", "goal_progress", "future_installments", "financial_health", "benefit_balance", "card_invoice", "transaction_list", "spendable_amount", "debt_priority"]);

function fromStateEngine(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const isForecast = requested.time?.aspect === "projection" && result != null && typeof result === "object"
    && Number.isFinite(Number((result as Record<string, unknown>).point));
  if (!isForecast && !STATE_METRICS.has(String(requested.metric))) return null;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const r = result as Record<string, unknown>;
  if (r.error || r.ok === false || Object.keys(r).length === 0) return null;
  let filters: FinancialFilter[] = [];
  if (requested.metric === "goal_progress") {
    const applied = r.category_filter as Record<string, unknown> | undefined;
    if (applied && applied.applied === true && applied.requested) {
      filters = [{ field: "category", op: "eq", value: String(applied.requested) }];
    }
  }
  if (requested.metric === "future_installments") {
    const applied = r.merchant_filter as Record<string, unknown> | undefined;
    if (applied && applied.applied === true && applied.requested) filters = [{ field: "merchant", op: "eq", value: String(applied.requested) }];
  }
  if (requested.metric === "transaction_list") {
    const cat = r.category_filter as Record<string, unknown> | undefined;
    if (cat && cat.applied === true && cat.requested) filters.push({ field: "category", op: "eq", value: String(cat.requested) });
    const mer = r.merchant_filter as Record<string, unknown> | undefined;
    if (mer && mer.applied === true && mer.requested) filters.push({ field: "merchant", op: "eq", value: String(mer.requested) });
  }
  if (requested.metric === "card_invoice") {
    const applied = r.card_filter as Record<string, unknown> | undefined;
    if (applied && applied.requested) filters = [{ field: "card", op: "eq", value: String(applied.requested) }];
  }
  if (requested.metric === "balance") {
    const applied = r.account_filter as Record<string, unknown> | undefined;
    // Conta inexistente também foi "executada" fielmente: a ferramenta procurou o
    // filtro pedido e o formatter responde honestamente que ela não existe.
    if (applied && applied.requested) {
      filters = [{ field: "account", op: "eq", value: String(applied.requested) }];
    }
  }
  return {
    metric: String(requested.metric),
    filters,
    time: {
      aspect: requested.time.aspect,
      from: requested.time.from ?? null,
      to: requested.time.to ?? null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    // Cadastro ("quais cartões/contas eu tenho?"): a engine entrega as duas listas, então a dimensão pedida foi atendida.
    group_by: Array.isArray(r.cards) && Array.isArray(r.accounts) ? [...(requested.group_by ?? [])] : [],
    partial: false,
  };
}

/**
 * Lista de lançamentos usada para uma leitura de FLUXO ("meu salário já caiu?" = entradas de Salário, uma a uma).
 * A lista diz o que rodou: o tipo (entrada/gasto), o período e a categoria aplicada (`category_filter.applied`).
 * Categoria pedida e não encontrada não é declarada, e o gate continua falhando fechado (`filter_lost`).
 */
function fromPeriodTransactionsAsFlow(requested: FinancialQueryV3, result: unknown): ExecutedIR | null {
  const r = (result ?? {}) as Record<string, unknown>;
  if (r.engine !== "list_period_transactions") return null;
  if (requested.metric !== "income_amount" && requested.metric !== "expense_amount") return null;
  const cat = r.category_filter as Record<string, unknown> | undefined;
  return {
    metric: r.kind === "income" ? "income_amount" : "expense_amount",
    filters: cat && cat.applied === true && cat.requested ? [{ field: "category", op: "eq", value: String(cat.requested) }] : [],
    time: {
      aspect: requested.time.aspect,
      from: r.from ? String(r.from) : null,
      to: r.to ? String(r.to) : null,
      n: requested.time.n,
      exclude_partial: requested.time.exclude_partial,
    },
    grain: requested.grain,
    reduce: requested.reduce,
    group_by: [],
    partial: false,
  };
}

export function executedIRFrom(
  requested: FinancialQueryV3,
  result: unknown,
): ExecutedIR | null {
  return fromSpendingAggregate(requested, result)
    ?? declared(result)
    ?? fromMonthlyAverageComparison(requested, result)
    ?? fromPeriodComparison(requested, result)
    ?? fromMerchantDistribution(requested, result)
    ?? fromMerchantProfile(requested, result)
    ?? fromSpendingReport(requested, result)
    ?? fromPeriodTransactionsAsFlow(requested, result)
    ?? fromStateEngine(requested, result);
}
