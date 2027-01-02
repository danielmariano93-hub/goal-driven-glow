// IRCapabilityAdapter (`nino_semantic_ir.v2`)
// ÚNICO lugar onde IR semântico conhece a implementação atual.
// Regra crítica: filtro que o motor não suporta torna a query UNSUPPORTED.
// Nunca descartar filtro silenciosamente.
import type { CapabilityDecision } from "./CapabilityRouter.ts";
import type { FinancialFilter, FinancialQuery, FinancialQueryIR } from "./FinancialQueryIR.ts";
import { genericAggregateMapping } from "./GenericAggregateEligibility.ts";

type Mapping = {
  tool: string;
  capability: CapabilityDecision["name"];
  execution: CapabilityDecision["execution"];
  args: Record<string, unknown>;
};

function filter(q: FinancialQuery, field: FinancialFilter["field"]): string | null {
  return q.filters.find((f) => f.field === field && f.op === "eq")?.value?.trim() || null;
}

/** Todas as categorias do recorte, sem repetição (recorte de várias categorias = OR). */
function categoryValues(q: FinancialQuery): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of q.filters) {
    if (f.field !== "category" || f.op !== "eq") continue;
    const value = String(f.value ?? "").trim();
    if (value && !seen.has(value.toLowerCase())) { seen.add(value.toLowerCase()); out.push(value); }
  }
  return out;
}

function onlyFilters(q: FinancialQuery, allowed: FinancialFilter["field"][]): boolean {
  return q.filters.every((f) => allowed.includes(f.field) && f.op === "eq");
}

/**
 * Período efetivo da query. Multi-período (`period_truth.v2`) vincula o
 * intervalo NA query: a métrica/filtros/dimensões são compilados uma vez e o
 * mesmo contrato roda para cada período pedido.
 */
function periodOf(q: FinancialQuery, ir: Pick<FinancialQueryIR, "period">): FinancialQueryIR["period"] {
  return q.period ?? ir.period;
}

function spendingArgs(q: FinancialQuery, ir: FinancialQueryIR): Record<string, unknown> | null {
  if (!onlyFilters(q, ["category", "card", "account", "payment_method"])) return null;
  const payment = filter(q, "payment_method");
  if (payment && !["account", "credit_card"].includes(payment)) return null;
  const group = q.group_by[0] ?? "category";
  if (!["category", "card", "account"].includes(group)) return null;
  const period = periodOf(q, ir);
  const view = q.operation === "rank" ? "rank"
    : q.operation === "breakdown" ? "breakdown"
    : "total";
  return {
    from: period.from,
    to: period.to,
    metric: q.metric === "income_amount" ? "income" : "expense",
    group_by: group,
    view,
    ...(q.limit ? { limit: q.limit } : {}),
    ...(filter(q, "category") ? { category: filter(q, "category") } : {}),
    ...(filter(q, "card") ? { card: filter(q, "card") } : {}),
    ...(filter(q, "account") ? { account: filter(q, "account") } : {}),
    ...(payment ? { payment_method: payment } : {}),
    // "por cartão" e "por conta" são dimensões de fonte; não misture "Sem cartão"
    // ou "Sem conta" no ranking se o usuário pediu explicitamente esse corte.
    ...(!payment && group === "card" ? { payment_method: "credit_card" } : {}),
    ...(!payment && group === "account" ? { payment_method: "account" } : {}),
  };
}

function mapQuery(q: FinancialQuery, ir: FinancialQueryIR): Mapping | null {
  const period = periodOf(q, ir);
  if (q.metric === "expense_amount" || q.metric === "income_amount") {
    const metric = q.metric === "income_amount" ? "income" : "expense";
    const group = q.group_by[0] ?? null;
    const merchant = filter(q, "merchant");
    const monthlyCategory = filter(q, "category");

    // "Meu salário já caiu?", "quanto recebi de salário este mês?": entradas de UMA categoria de renda saem
    // uma a uma, com data e valor (a mais recente primeiro), além do total. Antes o total do mês juntava o
    // salário do mês e o seguinte pago adiantado, e a resposta dizia que o salário "chegou em duas parcelas"
    // (rodadas de 28 a 31/12/2026, A02).
    if (metric === "income" && !q.group_by.length && ["value", "sum"].includes(q.operation)
      && q.filters.length === 1 && monthlyCategory) {
      return {
        tool: "list_period_transactions", capability: "financial_analysis", execution: "deterministic",
        args: { from: period.from, to: period.to, category: monthlyCategory, kind: "income" },
      };
    }

    // "mês a mês" é semanticamente uma série factual, independentemente de o
    // compilador representá-la como trend ou como sum agrupado por month. As
    // duas formas significam o mesmo cálculo executável; rejeitar sum+month
    // criava um falso unsupported em produção.
    if (metric === "expense"
      && group === "month"
      && ["sum", "trend"].includes(q.operation)
      && onlyFilters(q, ["category", "merchant"])) {
      // Sem filtro também é série factual ("gastos mês a mês"): o motor longitudinal responde
      // "estou melhorando?" com médias e virada, não com o total de cada mês, e a trava de números
      // o barrava (valores fora da evidência).
      return {
        tool: "spending_timeseries_monthly",
        capability: "financial_analysis",
        execution: "deterministic",
        args: {
          from: period.from, to: period.to,
          ...(monthlyCategory ? { category_name: monthlyCategory } : {}),
          ...(merchant ? { merchant } : {}),
        },
      };
    }

    // Série por grão (dia/semana/trimestre), com recorte opcional de categoria
    // e/ou estabelecimento (motor nino_scoped_series.v1). Sem este mapeamento o
    // validador recusava o plano antes do handler rodar.
    if (metric === "expense"
      && (group === "day" || group === "week" || group === "quarter")
      && ["sum", "trend"].includes(q.operation)
      && onlyFilters(q, ["category", "merchant"])) {
      return {
        tool: "spending_timeseries_scoped",
        capability: "financial_analysis",
        execution: "deterministic",
        args: {
          grain: group,
          from: period.from, to: period.to,
          ...(monthlyCategory ? { category_name: monthlyCategory } : {}),
          ...(merchant ? { merchant } : {}),
        },
      };
    }

    if (["value", "sum", "rank", "breakdown"].includes(q.operation)) {
      // Consulta literal de um estabelecimento, com recorte opcional de
      // categoria. O merchant_profile aplica alias/estorno no motor canônico e
      // declara os dois filtros executados; nenhum filtro é descartado.
      if (merchant) {
        if (metric !== "expense" || group || !["value", "sum"].includes(q.operation)
          || !onlyFilters(q, ["merchant", "category"])) return null;
        return {
          tool: "merchant_profile",
          capability: "financial_analysis",
          execution: "deterministic",
          args: {
            query: merchant,
            from: period.from,
            to: period.to,
            ...(filter(q, "category") ? { category_name: filter(q, "category") } : {}),
          },
        };
      }
      if (group === "merchant") {
        if (metric !== "expense" || !onlyFilters(q, ["category"])) return null;
        return {
          tool: "merchant_distribution",
          capability: "merchant_distribution",
          execution: "deterministic",
          args: {
            from: period.from, to: period.to,
            ...(filter(q, "category") ? { category_name: filter(q, "category") } : {}),
            ...(q.limit ? { limit: q.limit } : {}),
          },
        };
      }
      const args = spendingArgs(q, ir);
      if (!args) return null;
      return {
        tool: "analyze_spending",
        capability: "financial_analysis",
        execution: "deterministic",
        args,
      };
    }

    if (q.operation === "compare") {
      // O motor canônico já aceita `category_scope`; o adaptador antigo negava
      // qualquer filtro e criava um falso "unsupported" para perguntas como
      // "compare Lazer com o período anterior". A ontologia deve refletir a
      // capacidade REAL do engine, não uma restrição histórica do adaptador.
      if ((group && group !== "category" && group !== "merchant") || !onlyFilters(q, ["category"])) return null;
      const categories = categoryValues(q);
      if (group === "merchant") {
        // Comparação por estabelecimento: só gasto, base por período e no máximo UMA categoria de recorte.
        if (metric !== "expense" || categories.length > 1 || !ir.comparison_period
          || q.comparison_baseline === "mean_previous_complete_months") return null;
        return {
          tool: "compare_periods",
          capability: "financial_comparison",
          execution: "llm_scoped",
          args: {
            metric,
            group_by: "merchant",
            comparison_direction: q.comparison_direction ?? "any",
            limit: q.limit ?? null,
            period_a: { from: ir.comparison_period.from, to: ir.comparison_period.to },
            period_b: { from: period.from, to: period.to },
            ...(categories.length ? { category_scope: categories } : {}),
          },
        };
      }
      const categoryScope = categories.length ? categories : undefined;
      if (q.comparison_baseline === "mean_previous_complete_months") {
        const months = Number(q.comparison_baseline_window);
        if (!Number.isInteger(months) || months < 2 || months > 24) return null;
        return {
          tool: "compare_to_monthly_average",
          capability: "financial_comparison",
          execution: "deterministic",
          args: {
            metric,
            group_by: group === "category" ? "category" : "none",
            comparison_direction: q.comparison_direction ?? "any",
            limit: q.limit ?? null,
            months,
            target_period: { from: period.from, to: period.to, label: period.label },
            ...(categoryScope ? { category_scope: categoryScope } : {}),
          },
        };
      }
      if (!ir.comparison_period) return null;
      return {
        tool: "compare_periods",
        capability: "financial_comparison",
        execution: "llm_scoped",
        args: {
          metric,
          group_by: group === "category" ? "category" : "none",
          comparison_direction: q.comparison_direction ?? "any",
          limit: q.limit ?? null,
          period_a: { from: ir.comparison_period.from, to: ir.comparison_period.to },
          period_b: { from: period.from, to: period.to },
          ...(categoryScope ? { category_scope: categoryScope } : {}),
        },
      };
    }

    if (q.operation === "trend") {
      // Trajetória mês a mês: motor longitudinal (ponto de virada, tendência).
      if (group === "month" && !q.filters.length) {
        return {
          tool: "analyze_longitudinal_trajectory",
          capability: "financial_analysis",
          execution: "deterministic",
          args: { from: period.from, to: period.to },
        };
      }
      // Tendência COM recorte (categoria/cartão): o motor de comparação canônica
      // suporta o corte; antes a query inteira virava `unsupported`.
      const cat = filter(q, "category");
      const card = filter(q, "card");
      if ((cat || card) && metric === "expense" && !group && ir.comparison_period) {
        return {
          tool: "compare_financial_metric",
          capability: "financial_comparison",
          execution: "llm_scoped",
          args: {
            metric: cat ? "category_spend" : "card_spend",
            mode: "CUSTOM_PERIOD",
            ...(cat ? { category_name: cat } : {}),
            from: period.from,
            to: period.to,
          },
        };
      }
      if (q.filters.length || group) return null;
      return metric === "expense"
        ? {
          tool: "spending_average_daily_trend",
          capability: "financial_analysis",
          execution: "llm_scoped",
          args: { from: period.from, to: period.to },
        }
        : {
          tool: "spending_timeseries_daily",
          capability: "financial_analysis",
          execution: "llm_scoped",
          args: { metric: "income", from: period.from, to: period.to },
        };
    }

    if (q.operation === "forecast") {
      if (metric !== "expense" || q.filters.length || group) return null;
      return {
        tool: "forecast_month_close",
        capability: "forecast_month_close",
        execution: "deterministic",
        args: {},
      };
    }

    if (q.operation === "explain") {
      if (metric !== "expense" || q.filters.length || group || !ir.comparison_period) return null;
      return {
        tool: "explain_spending_change",
        capability: "financial_analysis",
        execution: "llm_scoped",
        args: {
          period_a: { from: ir.comparison_period.from, to: ir.comparison_period.to },
          period_b: { from: period.from, to: period.to },
        },
      };
    }
    return null;
  }

  // Saúde financeira ("estou melhorando ou piorando?") é veredito holístico:
  // vale para value/sum e também para trend/compare/explain, porque o motor já
  // compõe direção, tendência, sobra, dívida e patrimônio numa única leitura.
  if (q.metric === "financial_health" && !q.filters.length && !q.group_by.length
    && ["value", "sum", "trend", "compare", "explain"].includes(q.operation)) {
    return { tool: "assess_financial_health", capability: "holistic_assessment", execution: "deterministic", args: {} };
  }

  // "Qual foi a economia de novembro com as metas?": mês JÁ FECHADO vai para o fechamento das metas (mesmo cálculo do
  // aviso de fechamento). Antes o período era descartado e a resposta mostrava o mês atual (incidente de 02/12/2026).
  if (q.metric === "goal_progress" && !q.filters.length && !q.group_by.length
    && ["value", "sum", "explain", "breakdown"].includes(q.operation)) {
    const closedMonth = closedMonthOf(period);
    if (closedMonth) {
      return { tool: "get_goal_month_result", capability: "goals_overview", execution: "deterministic", args: { month: closedMonth } };
    }
  }

  // "Como está minha meta de alimentação?": metas aceitam UM filtro de categoria,
  // que a ferramenta aplica e confirma (`category_filter.applied`).
  if (q.metric === "goal_progress" && !q.group_by.length && ["value", "sum"].includes(q.operation)) {
    const only = q.filters.length === 1 ? q.filters[0] : null;
    if (only && only.field === "category" && only.op === "eq" && String(only.value ?? "").trim()) {
      return { tool: "get_goals_overview", capability: "goals_overview", execution: "deterministic", args: { category: String(only.value).trim() } };
    }
  }

  // "Liste meus gastos de outubro": lançamentos do período, com categoria e/ou estabelecimento opcionais.
  if (q.metric === "transaction_list" && !q.group_by.length && ["value", "sum"].includes(q.operation)) {
    if (!q.filters.every((f) => f.op === "eq" && (f.field === "category" || f.field === "merchant"))) return null;
    const cat = filter(q, "category");
    const mer = filter(q, "merchant");
    return {
      tool: "list_period_transactions", capability: "financial_analysis", execution: "deterministic",
      args: { from: period.from, to: period.to, ...(cat ? { category: cat } : {}), ...(mer ? { merchant: mer } : {}) },
    };
  }

  // "Quanto falta pagar no JIM.COM?": parcelas futuras de UM estabelecimento, confirmado pela ferramenta.
  if (q.metric === "future_installments" && !q.group_by.length && ["value", "sum"].includes(q.operation)
    && q.filters.length === 1 && q.filters[0].field === "merchant" && q.filters[0].op === "eq" && String(q.filters[0].value ?? "").trim()) {
    return { tool: "get_future_installments", capability: "financial_analysis", execution: "deterministic", args: { months: 24, merchant: String(q.filters[0].value).trim() } };
  }

  // "Quanto vem na fatura de novembro?": fatura de UMA competência (mês da query), com cartão opcional.
  if (q.metric === "card_invoice" && !q.group_by.length && ["value", "sum"].includes(q.operation)) {
    const card = q.filters.length === 1 && q.filters[0].field === "card" && q.filters[0].op === "eq" ? String(q.filters[0].value ?? "").trim() : "";
    if (q.filters.length && !card) return null;
    const month = String(period.from ?? "").slice(0, 7);
    return {
      tool: "get_card_invoice", capability: "financial_analysis", execution: "deterministic",
      args: { ...(/^\d{4}-\d{2}$/.test(month) ? { month } : {}), ...(card ? { card } : {}) },
    };
  }

  // "Saldo da conta Itaú": UM filtro de conta, aplicado e confirmado pela ferramenta.
  if (q.metric === "balance" && !q.group_by.length && ["value", "sum"].includes(q.operation)) {
    const only = q.filters.length === 1 ? q.filters[0] : null;
    if (only && only.field === "account" && only.op === "eq" && String(only.value ?? "").trim()) {
      return { tool: "get_account_balance", capability: "financial_snapshot", execution: "deterministic", args: { account: String(only.value).trim() } };
    }
  }

  // "Quais cartões eu tenho?", "quais contas eu tenho?": cadastro ativo.
  if (q.metric === "balance" && q.operation === "breakdown" && !q.filters.length
    && q.group_by.length === 1 && ["card", "account"].includes(q.group_by[0])) {
    return { tool: "list_financial_sources", capability: "financial_snapshot", execution: "deterministic", args: {} };
  }

  // "Quanto posso gastar até o fim do mês?", "quanto sobra até o fim do mês?": o mesmo número da tela inicial
  // ("livre após compromissos conhecidos"), com a conta que o compõe.
  if (q.metric === "spendable_amount" && !q.filters.length && !q.group_by.length
    && ["value", "sum", "forecast"].includes(q.operation)) {
    return { tool: "get_spendable_until_month_end", capability: "financial_snapshot", execution: "deterministic", args: {} };
  }

  // "Qual dívida eu pago primeiro?": ordem para quitar, calculada pelo motor (atraso, juros, saldo).
  if (q.metric === "debt_priority" && !q.filters.length && !q.group_by.length
    && ["value", "rank", "sum"].includes(q.operation)) {
    return { tool: "get_debt_status", capability: "debt_status", execution: "deterministic", args: { order: "payoff" } };
  }

  // "Por que o caixa fica negativo?", "quais lançamentos futuros pesam?": projeção de
  // caixa dia a dia, a mesma conta do alerta proativo.
  if (q.metric === "balance" && q.operation === "forecast" && !q.filters.length && !q.group_by.length) {
    return { tool: "explain_cash_projection", capability: "financial_snapshot", execution: "deterministic", args: {} };
  }

  if (q.filters.length || q.group_by.length || !["value", "sum"].includes(q.operation)) return null;
  if (q.metric === "balance") {
    return { tool: "get_financial_snapshot", capability: "financial_snapshot", execution: "deterministic", args: {} };
  }
  if (q.metric === "net_worth") {
    return { tool: "get_net_worth", capability: "financial_analysis", execution: "deterministic", args: {} };
  }
  if (q.metric === "debt_balance") {
    return { tool: "get_debt_status", capability: "debt_status", execution: "deterministic", args: {} };
  }
  if (q.metric === "goal_progress") {
    return { tool: "get_goals_overview", capability: "goals_overview", execution: "deterministic", args: {} };
  }
  if (q.metric === "future_installments") {
    return { tool: "get_future_installments", capability: "financial_analysis", execution: "deterministic", args: {} };
  }
  if (q.metric === "financial_health") {
    return { tool: "assess_financial_health", capability: "holistic_assessment", execution: "deterministic", args: {} };
  }
  if (q.metric === "benefit_balance") {
    return { tool: "get_benefit_status", capability: "financial_snapshot", execution: "deterministic", args: {} };
  }
  return null;
}

export type IRCapabilityResult = {
  capability: CapabilityDecision | null;
  unsupported_queries: string[];
  mapped_tools: string[];
};

export function capabilityFromFinancialIR(ir: FinancialQueryIR): IRCapabilityResult {
  if (ir.intent === "unsupported" || ir.queries.length !== 1) {
    return { capability: null, unsupported_queries: ir.queries.map((q) => q.id), mapped_tools: [] };
  }
  const q = ir.queries[0];
  const mapped = mapQuery(q, ir);
  if (!mapped) return { capability: null, unsupported_queries: [q.id], mapped_tools: [] };
  return {
    capability: {
      name: mapped.capability,
      execution: mapped.execution,
      allowed_tools: [mapped.tool],
      required_tool: mapped.tool,
      tool_args: mapped.args,
      context: { metrics: true },
      reason: `semantic_ir_v2:${ir.intent}:${q.metric}/${q.operation}/${q.group_by.join("+") || "none"}`,
    },
    unsupported_queries: [],
    mapped_tools: [mapped.tool],
  };
}

export function capabilityExistsForIR(ir: FinancialQueryIR): boolean {
  const result = capabilityFromFinancialIR(ir);
  return !!result.capability && result.unsupported_queries.length === 0;
}

export function isFalseCapabilityDenial(reply: string, ir: FinancialQueryIR | null): boolean {
  if (!ir || !capabilityExistsForIR(ir)) return false;
  return /\b(n[aã]o (?:tenho|possuo) (?:a )?(?:ferramenta|capacidade)|n[aã]o consigo (?:consultar|calcular|acessar)|n[aã]o (?:d[aá]|e poss[ií]vel) (?:para mim )?(?:calcular|consultar))\b/i
    .test(String(reply ?? ""));
}

// ---------------------------------------------------------------------------
// `nino_semantic_ir.v3` — mapeamento por query, usado pelo FinancialPlanValidator
// e pelo SemanticQueryExecutor. Continua sendo o ÚNICO lugar onde o IR conhece
// a implementação atual das ferramentas.
// ---------------------------------------------------------------------------
export type IRQueryMapping = Mapping;

export function mappingForQuery(
  q: FinancialQuery,
  ir: Pick<FinancialQueryIR, "period" | "comparison_period"> & { execution_options?: { generic_aggregate?: boolean } },
): IRQueryMapping | null {
  // Mais de uma categoria só existe na comparação; nos outros motores o recorte usaria só a primeira
  // e a resposta seria de outra pergunta. Sem mapeamento, vira recusa/autocorreção, nunca número errado.
  if (categoryValues(q).length > 1 && q.operation !== "compare") return null;
  // Dois agrupamentos só o executor genérico sabe fazer; os motores dedicados leriam só o primeiro.
  const dedicated = q.group_by.length > 1 ? null : mapQuery(q, ir as FinancialQueryIR);
  if (dedicated) return dedicated;
  // Executor genérico: só onde NÃO há motor dedicado e só com a opção ligada.
  return ir.execution_options?.generic_aggregate ? genericAggregateMapping(q, ir) : null;
}

export function mappingsFromIR(
  ir: FinancialQueryIR & { queries: FinancialQuery[] },
): Array<{ query_id: string; mapping: IRQueryMapping | null }> {
  return ir.queries.map((q) => ({ query_id: q.id, mapping: mappingForQuery(q, ir) }));
}

// ---------------------------------------------------------------------------
// Ontologia executável (`nino_ontology.v1`)
//
// Causa-raiz que esta seção fecha: o compilador não sabia o que é executável,
// gerava queries sem motor, o status virava `unsupported` e o Nino devolvia
// falha honesta mesmo tendo motor canônico para a pergunta. Agora o catálogo é
// DERIVADO deste arquivo (nunca escrito à mão em prompt) e a lacuna vira
// telemetria auditável em vez de print de conversa.
// ---------------------------------------------------------------------------

/** Assinatura determinística da query — chave de lacuna de ontologia. */
export function ontologySignature(q: FinancialQuery): string {
  const group = q.group_by.length ? q.group_by.join("+") : "none";
  const filters = q.filters.length
    ? [...q.filters].map((f) => f.field).sort().join("+")
    : "none";
  return `${q.metric}/${q.operation}/group:${group}/filters:${filters}`;
}

/** Combinações realmente mapeadas, para o prompt do compilador. */
export const EXECUTABLE_ONTOLOGY: string[] = [
  "expense_amount|income_amount + value|sum|rank|breakdown (group: category|card|account, filtros: category|card|account|payment_method)",
  "expense_amount + value|sum com filtro merchant e filtro opcional category (motor merchant_profile)",
  "expense_amount + rank|breakdown group merchant (filtro opcional: category; motor merchant_distribution)",
  "expense_amount + sum|trend group month com filtro category e/ou merchant (motor spending_timeseries_monthly)",
  "expense_amount + sum|trend group day|week|quarter com filtro opcional category e/ou merchant (série por grão)",
  "expense_amount|income_amount + compare (filtro opcional: category, group opcional category; baseline por período ou média dos N meses completos anteriores)",
  "expense_amount|income_amount + trend (sem filtro) ou trend group month (trajetória mês a mês)",
  "expense_amount + trend com filtro category|card (exige período de comparação)",
  "expense_amount + forecast (fechamento do mês)",
  "expense_amount + explain (exige período de comparação)",
  "balance | net_worth | debt_balance | goal_progress | future_installments + value|sum",
  "balance + breakdown group card|account (cadastro: 'quais cartões/contas eu tenho?')",
  "balance + forecast (projeção de caixa: saldo de hoje, entradas e compromissos dia a dia; 'por que o caixa fica negativo?')",
  "financial_health + value|sum|trend|compare|explain (veredito holístico: 'estou melhorando ou piorando?')",
  "future_installments + value|sum com filtro merchant (parcelas que faltam num estabelecimento)",
  "transaction_list + value|sum (lançamentos do período, filtros opcionais: category, merchant)",
  "card_invoice + value|sum (fatura do cartão de um mês, com cartão opcional)",
  "debt_priority + value|rank (qual dívida pagar primeiro: atraso, depois juros mais caros, depois menor saldo)",
  "spendable_amount + value|sum|forecast (quanto posso gastar / quanto sobra até o fim do mês: saldo + entradas previstas − contas e fatura do mês)",
  "benefit_balance + value|sum (Ticket Alimentação: saldo do benefício, quando acaba, quanto posso gastar por dia)",
];

export function executableOntologyText(): string {
  return EXECUTABLE_ONTOLOGY.map((line) => `- ${line}`).join("\n");
}

/** Sugestão canônica quando a combinação pedida não tem motor. */
export function ontologyHintFor(q: FinancialQuery): string | null {
  if (q.metric === "financial_health") return "financial_health + value";
  if (q.operation === "trend" && q.group_by.length && !["month", "day", "week", "quarter"].includes(q.group_by[0])) {
    return `${q.metric} + trend group month`;
  }
  if (q.operation === "compare" && !onlyFilters(q, ["category"])) return `${q.metric} + compare sem filtro`;
  if (q.group_by[0] === "weekday") return `${q.metric} + breakdown group category`;
  return null;
}


/** Mês inteiro já encerrado (1º ao último dia, antes do mês atual de São Paulo) → "AAAA-MM"; senão null. */
export function closedMonthOf(period: { from?: string | null; to?: string | null } | null | undefined, today: string = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" })): string | null {
  const from = String(period?.from ?? "");
  const to = String(period?.to ?? "");
  if (!/^\d{4}-\d{2}-01$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  const month = from.slice(0, 7);
  if (to.slice(0, 7) !== month) return null;
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  if (to !== last) return null;
  return month < today.slice(0, 7) ? month : null;
}
