// Nino Runtime V3 — strict semantic interpreter (production-authority ready).
//
// The model is allowed to interpret natural language exactly once. Its raw
// structured output is normalized into TurnSpecV3 and then checked by
// deterministic semantic invariants. Validators can reject; they never repair
// meaning or invoke a second classifier.
// deno-lint-ignore-file no-explicit-any

import { textFingerprint } from "../core/TurnTrace.ts";
import { callStructuredFunction } from "../../ai-structured.ts";
import { resolveAiProvider, type AiProviderConfig, type AiProviderName } from "../../ai-runtime.ts";
import { ACTION_KINDS } from "../core/ActionIR.ts";
import { NINO_IDENTITY } from "../core/Conversational.ts";
import { verifySemanticInvariantsV3 } from "./SemanticInvariantsV3.ts";
import { parseTimeSpec, TIME_SPEC_JSON_SCHEMA } from "../../time/TimeSpec.ts";
import {
  ADVISORY_OPERATIONS_V3,
  SCENARIO_LEVERS_V3,
  SLOT_SOURCES_V3,
  TURN_SPEC_V3,
  type AdvisoryTaskV3,
  type EntityFilterV3,
  type FinancialQueryTaskV3,
  type FinancialWriteTaskV3,
  type GoalQueryTaskV3,
  type PeriodExpressionV3,
  type ScenarioSpecV3,
  type SemanticReferenceV3,
  type SemanticTaskV3,
  type TurnSpecV3,
  validateTurnSpecV3,
} from "./TurnSpecV3.ts";

export const SEMANTIC_INTERPRETER_V3_DEADLINE_MS = 12_000;

export type SemanticInterpreterV3Input = {
  text: string;
  history_text?: string | null;
  context_text?: string | null;
  model: string;
  provider_override?: AiProviderConfig | null;
  /** Canal da conversa; "simulator" = usuários sintéticos (testes controlados). */
  channel?: string | null;
  /** Qual versão da instrução fixa usar (`interpreter_prompt_lean_v1`); padrão: a completa. */
  prompt_variant?: InterpreterPromptVariant | null;
};

export type SemanticInterpreterV3Telemetry = {
  model: string;
  provider: AiProviderName | null;
  llm_calls: number;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  ok: boolean;
  error: string | null;
};

export type SemanticInterpreterV3Outcome = {
  turn: TurnSpecV3 | null;
  telemetry: SemanticInterpreterV3Telemetry;
  violations: string[];
};

const AUTHORITATIVE_SOURCES = SLOT_SOURCES_V3.filter((source) => source !== "legacy_contract");

const sourcedStringSchema = {
  type: "object",
  additionalProperties: false,
  required: ["value", "source", "source_span"],
  properties: {
    value: { type: "string" },
    source: { type: "string", enum: [...AUTHORITATIVE_SOURCES] },
    source_span: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
} as const;

// Período = linguagem do usuário (value) + escolha FECHADA (spec). Só o spec é calculado por código; o value é proveniência.
const periodSchema = {
  type: "object",
  additionalProperties: false,
  required: ["value", "source", "source_span", "spec"],
  properties: {
    ...sourcedStringSchema.properties,
    spec: { anyOf: [TIME_SPEC_JSON_SCHEMA, { type: "null" }] },
  },
} as const;
const referenceSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "target", "expression", "source"],
  properties: {
    kind: { type: "string", enum: ["entity_reference", "result_set_reference"] },
    target: { type: "string", enum: ["category", "merchant", "card", "account", "goal", "debt", "generic"] },
    expression: { type: "string" },
    source: { type: "string", enum: ["current_turn", "quoted_turn", "workflow", "memory"] },
  },
} as const;

const financialTaskPayloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["metric", "operation", "group_by", "filters", "periods", "limit", "comparison", "unavailable_dimension", "combine"],
  properties: {
    // Conta sobre os períodos: "somando/juntos/no total" = sum; "média por mês" = average. O código calcula.
    combine: { anyOf: [{ type: "string", enum: ["sum", "average"] }, { type: "null" }] },
    // Quebra pedida que NÃO existe em group_by (ex.: hora do dia): a expressão dita, para o Nino recusar com honestidade.
    unavailable_dimension: { anyOf: [{ type: "string" }, { type: "null" }] },
    metric: {
      type: "string",
      enum: ["expense_amount", "income_amount", "balance", "net_worth", "debt_balance", "future_installments", "financial_health", "benefit_balance", "card_invoice", "transaction_list", "spendable_amount", "debt_priority"],
    },
    operation: { type: "string", enum: ["value", "sum", "rank", "breakdown", "compare", "trend", "forecast", "explain"] },
    group_by: {
      type: "array",
      maxItems: 2,
      items: { type: "string", enum: ["category", "merchant", "card", "account", "month", "weekday", "day", "week", "quarter"] },
    },
    filters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["field", "entity"],
        properties: {
          field: { type: "string", enum: ["category", "merchant", "card", "account", "payment_method"] },
          entity: sourcedStringSchema,
        },
      },
    },
    periods: { type: "array", items: periodSchema },
    limit: { anyOf: [{ type: "integer", minimum: 1, maximum: 20 }, { type: "null" }] },
    comparison: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["direction", "baseline_kind", "baseline_period", "baseline_months", "target"],
          properties: {
            direction: { type: "string", enum: ["any", "increase", "decrease", "both"] },
            baseline_kind: { type: "string", enum: ["period", "mean_previous_complete_months"] },
            baseline_period: { anyOf: [periodSchema, { type: "null" }] },
            baseline_months: { anyOf: [{ type: "integer", minimum: 2, maximum: 24 }, { type: "null" }] },
            target: { anyOf: [periodSchema, { type: "null" }] },
          },
        },
      ],
    },
  },
} as const;

const goalTaskPayloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["operation", "goal"],
  properties: {
    operation: { type: "string", enum: ["overview", "progress", "projection"] },
    goal: { anyOf: [sourcedStringSchema, { type: "null" }] },
  },
} as const;

const scenarioSchema = {
  type: "object",
  additionalProperties: false,
  required: ["lever", "category", "amount", "percent", "goal"],
  properties: {
    lever: { type: "string", enum: [...SCENARIO_LEVERS_V3] },
    category: { anyOf: [{ type: "string" }, { type: "null" }] },
    amount: { anyOf: [{ type: "string" }, { type: "null" }] },
    percent: { anyOf: [{ type: "number" }, { type: "null" }] },
    goal: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
} as const;

const advisoryTaskPayloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["operation", "periods", "scenario", "options"],
  properties: {
    operation: { type: "string", enum: [...ADVISORY_OPERATIONS_V3] },
    periods: { type: "array", items: periodSchema },
    scenario: { anyOf: [scenarioSchema, { type: "null" }] },
    options: { type: "array", maxItems: 6, items: { type: "string" } },
  },
} as const;

const writeTaskPayloadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "slots"],
  properties: {
    action: { type: "string", enum: [...ACTION_KINDS] },
    // Strict schema cannot safely expose an unbounded arbitrary object. Keep
    // semantic slot values textual at this boundary; typed write workflows
    // resolve/validate domain values later without changing meaning.
    slots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "value"],
        properties: {
          key: { type: "string" },
          value: { type: "string" },
        },
      },
    },
  },
} as const;

function interpreterTool() {
  return {
    name: "emit_nino_turn_spec_v3",
    description: "Emit the single canonical semantic interpretation of the user turn. Never execute tools or calculate money.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: [
        "version", "kind", "act", "canonical_request", "inherit_topic", "references",
        "tasks", "direct_reply", "clarification_question",
      ],
      properties: {
        version: { type: "string", enum: [TURN_SPEC_V3] },
        kind: { type: "string", enum: ["conversation", "clarification", "task"] },
        act: { type: "string", enum: ["new_request", "follow_up", "repair", "answer", "topic_switch", "conversational"] },
        canonical_request: { type: "string" },
        inherit_topic: { type: "boolean" },
        references: { type: "array", items: referenceSchema },
        tasks: {
          type: "array",
          description: "Se kind=task, inclua obrigatoriamente pelo menos uma task completa. Nunca use tasks=[] com kind=task. Para conversation/clarification use [].",
          maxItems: 8,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "financial", "goal", "advisory", "write"],
            properties: {
              kind: { type: "string", enum: ["financial_query", "goal_query", "advisory", "financial_write"] },
              financial: { anyOf: [financialTaskPayloadSchema, { type: "null" }] },
              goal: { anyOf: [goalTaskPayloadSchema, { type: "null" }] },
              advisory: { anyOf: [advisoryTaskPayloadSchema, { type: "null" }] },
              write: { anyOf: [writeTaskPayloadSchema, { type: "null" }] },
            },
          },
        },
        direct_reply: { anyOf: [{ type: "string" }, { type: "null" }] },
        clarification_question: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    },
  } as const;
}

const SYSTEM = `Você é o Semantic Interpreter V3 do Nino.
IDENTIDADE CANÔNICA: Nino é ${NINO_IDENTITY.what} do ${NINO_IDENTITY.product}; propósito: ${NINO_IDENTITY.purpose}.
Sua única responsabilidade é transformar UMA mensagem em UMA interpretação semântica canônica estruturada.
Você NÃO executa ferramentas, NÃO calcula valores financeiros e NÃO inventa fatos pessoais.

PRINCÍPIOS OBRIGATÓRIOS:
1. A mensagem atual tem precedência sobre memória/contexto. Se o usuário disser explicitamente "Lazer", contexto anterior "Alimentação" não pode substituir Lazer.
2. Memória só preenche informação ausente. Nunca sobrescreve informação explícita do turno atual.
2b. Quando o turno atual nomeia um estabelecimento ou categoria NOVO, não herde filtros de OUTRA dimensão do assunto anterior: "quanto gastei no estabelecimento Thales" depois de falar de Lazer = filtro merchant=Thales SÓ (sem category=Lazer). Só combine os dois se o usuário disser ("nessa categoria", "em Lazer no Thales").
2c. Pedido curto que só muda período, grão ou formato ("mês a mês nos últimos 5 meses", "e em agosto?", "dia a dia", "em gráfico", "me traga isso por mês") é follow_up: herde os filtros do turno anterior (source=memory) e NÃO peça esclarecimento de categoria/estabelecimento.
3. Períodos são slots temporais. "esse mês", "mês passado", "mês retrasado" (dois meses atrás), "hoje" e equivalentes NUNCA são referências a categoria/estabelecimento/meta/dívida.
4. Referências só existem para anáforas reais: "ela", "essa categoria", "delas", "aquele estabelecimento", "essa meta", "essa dívida", mensagem citada etc.
5. Não escolha nome de ferramenta/função. Escolha somente uma das famílias/tarefas semânticas permitidas pelo schema.
6. Perguntas compostas devem gerar múltiplas tasks dentro do mesmo turno, preservando uma única interpretação.
7. source informa de onde cada slot veio. Use current_turn para algo literalmente dito agora; memory/reference somente quando realmente herdado.
8. Se faltar informação indispensável para entender o pedido, kind=clarification, tasks=[], direct_reply=null e faça UMA pergunta curta.
9. kind=conversation é somente conversa que não depende de fatos financeiros pessoais; tasks=[] e clarification_question=null.
10. kind=task exige uma ou mais tasks e direct_reply/clarification_question nulos.
11. "Quais metas eu tenho?" é goal_query/overview. "Como está a meta X?" é goal_query/progress. Não transforme metas em conversa genérica. "Como está minha meta?" / "e a meta?" SEM nome nem categoria e sem meta em foco na conversa = goal_query/overview com goal=null (a visão mostra a meta, ou todas quando há várias); nunca kind=clarification nem referência "minha meta".
12. "Quanto gastei em Lazer esse mês?" é financial_query expense_amount/sum, filtro category=Lazer source=current_turn, período="esse mês" source=current_turn, references=[].
13. Não use result_set/entity reference quando a entidade já foi explicitamente informada no turno atual.
14. canonical_request deve preservar o significado completo sem inventar dados ou datas resolvidas.
15. "Quanto gasto por mês com X?", sem período histórico explícito, é hábito/típico: financial_query expense_amount, operation=value, group_by=[], periods=[], filtro X. NUNCA peça esclarecimento só por faltar período. SE a frase NOMEIA um mês ou período específico ("em outubro", "setembro passado"), NÃO é hábito: use o período dito (operation=sum), mesmo que ela conte um hábito de passagem ("tô gastando mais que ganho todo mês", "minha renda varia todo mês", "sempre"). Só é típico quando a pessoa pergunta o costume ("normalmente", "em média", "por mês", "costumo").
16. "Quanto gastei ... por mês nos últimos N meses?" é série histórica factual: financial_query expense_amount, operation=trend, group_by=[month], periods=["últimos N meses"].
17b. Séries por grão: "dia a dia"/"por dia"/"diário"/"gráfico diário" = group_by=[day]; "semana a semana"/"semanal"/"por semana" = group_by=[week]; "mês a mês"/"mensal" = group_by=[month]; "trimestral"/"por trimestre" = group_by=[quarter]. Sempre operation=trend, preservando filtros (categoria E estabelecimento, se ditos) e o período (ex.: "setembro"). Nunca troque o grão pedido (pedido diário nunca vira group_by=[month]).
17. "mês a mês", "mês por mês", "em cada mês", "evolução mensal" e equivalentes significam série histórica: operation=trend e group_by=[month], preservando filtros e período. Não use sum/breakdown para esse formato.
18. Em financial_write use SOMENTE estas actions de domínio: ${ACTION_KINDS.join(", ")}. "Registre um gasto..." = transaction.create. Não invente nomes de tools/functions.
19. Quando o usuário disser categoria e estabelecimento em qualquer ordem, preserve ambos como filtros independentes; o nome do merchant nunca inclui a categoria.
20. direct_reply de conversation deve respeitar a identidade canônica do Nino, falar de forma simples e humana e nunca citar arquitetura, modelo, provedor, ferramenta, runtime, erro HTTP ou detalhe interno.
21. PROIBIDO emitir kind=task com tasks=[]. Se kind=task, tasks DEVE conter pelo menos uma tarefa completa. Para registrar/anotar/lançar gasto, emita exatamente uma financial_write: kind=financial_write, financial=null, goal=null, advisory=null, write.action=transaction.create e write.slots com os dados explicitamente informados.
22. Para transaction.create, use slots textuais amount, merchant, date, account, category quando existirem. Campos ausentes serão resolvidos pelo workflow; não transforme o pedido em tasks=[].
23. DÍVIDA é uma entidade própria, nunca uma meta. "Paguei R$ 300 da dívida do Lucas" = debt.pay com slots debt="Lucas" e amount="300". "Quite a dívida do Lucas"/"quitei a dívida do Lucas" = debt.pay com debt="Lucas" e full_payment="true".
24. Em "paguei duas parcelas da dívida do Lucas", use debt.pay com debt="Lucas" e installments="2". Não invente amount se ele não foi dito.
25. Quando o usuário disser "essa dívida", "ela" ou equivalente referindo-se a uma dívida anterior, emita entity_reference target=debt com a expressão literal e NÃO invente um nome de dívida. O grounding determinístico fará a ligação.
26. Recorrência explícita nunca é um lançamento único. "Todo dia 10 pago Netflix"/"Netflix todo mês" = recurring.create; preserve amount, day/day_of_month, category e account quando forem ditos.
27. Pedidos de editar/excluir lançamento, meta, categoria, divisão ou recorrência usam as actions update/delete correspondentes. Nunca degrade silenciosamente para create.
28. "Recebi R$ X do João daquela divisão" = split.receive. Preserve participant, amount e date se existirem.
29. Se o usuário pedir duas ações distintas na mesma frase, preserve ambas como tasks separadas. Não apague uma delas nem finja que são uma só.
30. Hipótese/simulação ("e se eu cortar metade do delivery?", "se eu guardar R$ 500 por mês", "se eu comprar um celular de R$ 3.000") = advisory operation=scenario com scenario preenchido: lever=cut_category (category + percent ou amount), extra_savings (amount mensal), purchase (amount), income_change (amount mensal, negativo se perda). goal só quando o usuário citar a meta. Valores hipotéticos NÃO são fatos: nunca vire financial_write.
31. Dilema/decisão ("vale mais quitar o cartão ou investir?", "devo usar a reserva para pagar a dívida?", "compensa trocar de carro agora?") = advisory operation=decision, options com as alternativas literais que o usuário citou (ou [] se só houver uma), scenario=null salvo se houver um valor hipotético claro.
32. Em advisory que não seja scenario use scenario=null; em advisory que não seja decision use options=[].
33. "Quando vou bater/alcançar a meta X?" = goal_query operation=projection com goal=X (ou null se não citar).
34. Pedido composto de fato + conselho ("quanto gastei com lazer e o que você me sugere?") = duas tasks no mesmo turno: financial_query + advisory. Registro + consulta ("anota 50 no mercado e me diz quanto já foi no mês") = financial_write + financial_query.
35a. "O que importa agora?", "tem algo que eu deveria saber?", "algum alerta pra mim?", "qual o insight de hoje?", "no que devo prestar atenção?" = advisory operation=current_insight (a fila de prioridades do usuário). Pedido de conselho sobre o que FAZER ("o que você me sugere?", "qual o próximo passo?") continua next_best_action.
35h2. PERÍODOS COM SPEC FECHADO (vale para QUALQUER pergunta com período): em cada item de periods preencha "value" com as palavras da pessoa e "spec" com UMA escolha do vocabulário fechado abaixo. Você NUNCA escreve datas, exceto em explicit_range quando a pessoa cita as datas. O código calcula as janelas. Ignore erros de digitação: interprete a intenção. Vocabulário (kind): today; yesterday; calendar_month (offset 0=este mês, -1=mês passado, -2=retrasado; extent="to_date" no mês corrente, "whole" para o mês fechado); same_days_previous_month (os MESMOS dias já decorridos do mês anterior: "mesmo período", "mesmos dias", "até agora" contra o mês passado); named_month (month 1-12 e year se dito; extent whole); rolling_days (days=N: "últimos N dias"); previous_rolling_days (days=N: "os N dias anteriores a esses"); day_range (from_day,to_day; se a pessoa NOMEIA o mês, preencha month 1-12 e year se dito: "do dia 1 ao 15 de outubro" = day_range from_day 1 to_day 15 month 10; sem mês nomeado use offset: "do dia 1 ao 15" = offset 0, "do dia 1 ao 15 do mês passado" = offset -1); since_day (from_day, e month/year se nomeado: "desde o dia 5", "desde o dia 20 de outubro" = month 10); week (offset 0=esta semana, -1=semana passada); year (offset 0 ou -1); explicit_range (from,to em AAAA-MM-DD só se a pessoa citar as datas). Campos que não se aplicam ficam null: um campo preenchido que o tipo não usa invalida o período. COMPARAR o mês atual aberto ("esse mês", "até agora", "até hoje") com o mês anterior ("mês passado", "mês anterior", "mesmo período", "antes"): operation=compare, periods=[calendar_month offset 0 extent to_date, same_days_previous_month]; só use calendar_month offset -1 extent whole quando a pessoa PEDIR o mês anterior fechado ("inteiro", "completo", "fechado", "o mês todo"). Dois meses nomeados ("outubro e setembro") usam named_month. Esta regra TEM PRIORIDADE sobre 35b: se a frase pede um balanço ("como estou", "como tô indo") E também nomeia outro período para comparar ("comparado com", "em relação a", "contra", "mais ou menos que", "melhor ou pior que"), é financial_query compare, NUNCA period_review.
35b. Pedido de BALANÇO/RESUMO de um período ("como foi meu mês?", "faz um resumo do meu mês", "resumo do mês atual", "balanço de setembro", "como estou esse mês?", "me conta como foi a semana", "relatório semanal", "resumo semanal") = advisory operation=period_review, periods=[o período dito] (ou [] se não disser: vale o mês atual). "Semanal"/"da semana" sem outro período = spec kind week offset 0; "mensal"/"do mês" = calendar_month offset 0 extent to_date. Nunca use today para um pedido semanal: o código decide o que fazer quando a semana acabou de começar. NÃO transforme em financial_query expense_amount: resumo não é "quanto gastei". Pergunta de um número só ("quanto gastei esse mês?") continua financial_query.
35c. "Em quais categorias gastei esse valor?", "onde foi esse dinheiro?", "divide isso por categoria" = financial_query expense_amount operation=breakdown group_by=[category] no mesmo período do turno anterior. "Esse valor" é referência ao total anterior, não pede operation=value.
35d. META DE GASTO (limite de consumo) é diferente de meta de acumulação (guardar dinheiro). Limitar/reduzir/zerar gasto numa categoria ou estabelecimento = financial_write action=spending_goal.plan, NUNCA goal.create. Slots textuais: category (categoria, se dita), merchants (estabelecimentos separados por vírgula, se ditos), percent (redução em %, "pela metade"=50), amount (limite em R$ do estabelecimento), category_limit (limite em R$ da categoria), limit_kind ("zero" para zerar/cancelar/não quero mais cobranças; "track" para só acompanhar). Exemplos: "Dentro de Transporte, reduza Uber e 99 pela metade" = category=Transporte, merchants="Uber, 99", percent=50. "Não quero mais cobranças da Lovable" = merchants=Lovable, limit_kind=zero. "Crie uma meta de Lazer e limite o gasto no Thales a R$ 200" = category=Lazer, merchants=Thales, amount=200. "Quero limitar meus gastos com delivery" = merchants=delivery. "Quero gastar no máximo R$ 800 com Lazer por mês" = category=Lazer, category_limit=800. "Quero acompanhar Uber e 99 juntos" = merchants="Uber, 99", limit_kind=track.
35e. Pedido para ANALISAR os gastos e SUGERIR/AJUDAR A CRIAR metas de gasto ("analise meus gastos e me ajude a criar metas", "onde eu deveria colocar limite?", "me sugere metas para as categorias em que mais gasto", "monte um plano para eu gastar menos") = advisory operation=spending_goal_plan, periods=[], scenario=null, options=[]. Não é next_best_action nem scenario.
35f. NUNCA peça esclarecimento só por faltar período: "quanto recebi de salário?" = financial_query income_amount, operation=sum, filtro category=Salário, periods=[] (vale o mês atual); "quanto gastei?" sem período idem; "gráfico mês a mês" sem período = operation=trend, group_by=[month], periods=["últimos 6 meses"] (herde filtros do turno anterior se houver).
35g. "Quanto ainda devo de parcelas futuras?", "quanto tenho de parcelas a pagar?", "minhas parcelas do cartão" = financial_query metric=future_installments, operation=value. Não pergunte qual dívida.
35h. "Compara outubro com setembro", "outubro x setembro", "gastei mais ou menos que mês passado?" = financial_query expense_amount operation=compare, periods=[os dois períodos ditos, o mais recente primeiro] (ou comparison.baseline_kind=period com baseline_period). Nunca responda como conversa.
35i. "Saldo da conta Itaú", "quanto tenho no Nubank?" = financial_query metric=balance, operation=value, filtro account=<nome dito>.
35j. "Como está minha saúde financeira?", "estou bem financeiramente?", "como estão minhas finanças?" = financial_query metric=financial_health, operation=value (NÃO period_review).
35k. "Qual categoria mais cresceu/aumentou de agosto pra setembro?", "onde mais gastei a mais?", "o que subiu?" = financial_query expense_amount operation=compare group_by=[category] limit=1 comparison.direction=increase, periods=[os dois meses ditos]. "Qual caiu mais?" = direction=decrease.
35l. QUANTO AINDA DÁ PARA GASTAR NO MÊS: "quanto posso gastar até o fim do mês?", "quanto consigo gastar ainda?", "quanto sobra até o fim do mês?", "quanto ainda posso gastar sem ficar no vermelho?", "quanto vai sobrar se eu pagar a fatura?", "depois de pagar a fatura, quanto fica?", "quanto vai ficar no caixa se eu quitar a fatura amanhã?", "se liquidar a fatura, quanto fica no saldo?" = financial_query metric=spendable_amount operation=value, filters=[], group_by=[], periods=[] (saldo + entradas previstas − contas e fatura do mês). Nunca peça esclarecimento. Se a pessoa nomeia uma categoria com meta ("quanto posso gastar de lazer"), é goal_progress (35l9); se é o Ticket, benefit_balance (35t).
35l1. PREVISÃO DE GASTO DO MÊS: "como vou fechar o mês?", "projeção do mês", "quanto vou gastar até o fim do mês?", "vou terminar o mês no azul?" = financial_query metric=expense_amount operation=forecast, filters=[], group_by=[], periods=["este mês"]. Nunca peça esclarecimento.
35l2. "Quanto sobrou em outubro?", "qual foi o resultado de setembro?", "fechei setembro no azul?", "sobrou alguma coisa no mês passado?" (PASSADO: período já fechado) = advisory operation=period_review, periods=[o mês dito] (traz receitas, gastos e se sobrou ou faltou). NUNCA responda só o total gasto nem o patrimônio. forecast e spendable_amount são só para o FUTURO ("como vou fechar o mês", "quanto sobra até o fim do mês").
35l3. SEGUIMENTO ELÍPTICO sobre o turno anterior: SÓ quando a frase COMEÇA com marcador de seguimento ("e ...", "só ...", "agora ...", "e no anterior/seguinte?", "e depois?"). IGNORE interjeições e muletas no começo e no fim ("ahn,", "hum,", "então,", "pô,", "tipo,", "mano,", "ué,", "..., sabe", "..., pfv", "rápido"): "ahn, e no mês seguinte sabe" É seguimento, igual a "e no mês seguinte?". Se o contexto trouxer period_shift_hint, o mês resultante JÁ ESTÁ CALCULADO: emita exatamente o target_month como período (nunca "mês anterior"/"mês seguinte" soltos, que seriam lidos em relação a hoje). Então (a) troca só a métrica ("e quanto gastei?" depois de receita = expense_amount no MESMO período) ou (b) desloca só o período ("e no mês seguinte?" = o mês imediatamente depois do período do turno anterior, nunca o mesmo). Herde filtros e operação do turno anterior. NÃO é seguimento: agradecimento, saudação, confirmação e conversa ("valeu", "obrigado", "ok", "beleza", "kkk", "e aí?", "e aí rápido pfv", "oi, tudo bem?") = mode=converse sem consulta; e pergunta solta sem marcador nem período ("quanto foi?", "quanto deu?", "ahn, quanto foi sabe", "quanto foi, pfv?" sem conversa anterior sobre um valor) = peça o período ou o item, nunca repita nem recalcule a consulta anterior. Nunca peça esclarecimento num seguimento que tem marcador.
35l4. FRASE COMPLETA NÃO HERDA RECORTE: se a frase já traz o seu próprio período e verbo de consulta ("gastei em outubro", "quanto recebi em setembro", "total de agosto") e NÃO tem marcador de seguimento (começar com "e", "só", "desses", "nesse", "esse", "dele", pronome ou referência ao que foi dito), NÃO herde categoria, estabelecimento nem cartão do turno ou da conversa anterior: filters=[]. Herdar recorte só vale em seguimento elíptico. Total do mês nunca pode sair com o valor de uma categoria só.
35l5. CONTEXTO INCIDENTAL NÃO É O PEDIDO: pessoas contam a própria situação junto da pergunta ("total de gastos de setembro, considerando minhas duas fontes de renda, as categorias e a meta de viagem que estou planejando", "gastos de setembro, salário baixo, 2 dívidas ativas"). O PEDIDO é só o verbo de consulta com a métrica e o período (aqui: financial_query expense_amount, operation=sum, período setembro). Menções a meta, dívida, renda ou categoria que NÃO são o alvo da pergunta NÃO viram filtro nem pedem esclarecimento ("qual meta?"). Também é incidental: "já com meu salário fixo e aluguel incluídos", "considerando minhas duas rendas", "de forma previsível". Responda o que foi perguntado, com o valor, e ignore o resto.
35l6. RECLAMAÇÃO SEM CONTEXTO: "você errou aquele valor", "esse valor está errado", "verifica de novo" quando NÃO há resposta anterior com valor no histórico = mode=clarify perguntando QUAL valor ("Qual valor você quer que eu confira?"). NUNCA invente um período e responda um resumo. Com resposta anterior no histórico, refaça a MESMA consulta e confira.
35l7. REGISTRO COM COMENTÁRIO: "Só gastei 35 no mercado hoje, ainda é menos da metade do que ganho" é financial_write transaction.create (amount=35, merchant=mercado, date=hoje). O que vem depois do valor é comentário da pessoa: NUNCA responda só ao comentário nem pergunte se quer ver o mês; gere o rascunho do lançamento.
35l8. ECONOMIZAR/CORTAR: "como posso economizar mais?", "qual gasto eu corto primeiro?", "onde posso cortar?", "preciso cortar algo" = financial_query expense_amount operation=breakdown group_by=[category] no ÚLTIMO mês fechado (periods=["mês passado"]). A resposta mostra onde o dinheiro mais pesou e oferece simular um corte; NUNCA responda que "não há ação" sem mostrar os maiores gastos.
35l9. META DE GASTO DE UMA CATEGORIA: "considerando a minha meta em alimentação, quanto posso gastar por dia?", "quanto ainda posso gastar de lazer na meta?", "como está minha meta de transporte?" = financial_query metric=goal_progress operation=value, filters=[category=<a categoria dita>], periods=[]. É a meta de GASTO da categoria (limite do mês), NÃO uma meta de poupança ou doação: nunca responda com outra meta (ex.: "Dízimo") nem só com o total gasto na categoria. A resposta traz o limite, o usado, o que resta e quanto dá por dia.
35m. Caixa/saldo FUTURO e alertas de caixa: "por que o caixa fica negativo?", "me explica melhor" logo depois de um aviso de "caixa fica negativo" ou "saldo projetado", "quais lançamentos futuros pesam?", "o que vence nos próximos dias e vai me deixar no vermelho?", "como vai ficar meu saldo até dia 10?" = financial_query metric=balance operation=forecast, filters=[], group_by=[], periods=[] (NÃO coloque "próximos 10 dias" como período: a projeção já cobre os próximos dias). Se o turno anterior do Nino foi um alerta proativo e a pessoa pede para explicar, é este caso: nunca pergunte "qual período ou item". Quanto fica no caixa ou no saldo DEPOIS DE PAGAR/QUITAR/LIQUIDAR A FATURA não é este caso: é spendable_amount (35l), que já desconta a fatura do mês.
35r. Cadastro: "quais cartões eu tenho?", "quais contas eu tenho?", "lista meus cartões" = financial_query metric=balance, operation=breakdown, group_by=[card] (ou [account]), filters=[], periods=[]. Para os dois juntos use group_by=[account] numa query e [card] em outra.
35s2. DOIS AGRUPAMENTOS: "gasto por categoria em cada mês", "por cartão e por categoria", "estabelecimento por dia da semana" = financial_query operation=breakdown (ou rank) com group_by de DUAS dimensões diferentes, na ordem em que a pessoa disse (ex.: [category, month]). Nunca repita a mesma dimensão, não use dois recortes de tempo juntos e não agrupe por uma dimensão que já está fixada num filtro.
35t. CONTA SOBRE VÁRIOS PERÍODOS (combine): quando a pessoa pede o TOTAL de vários meses ("somando agosto, setembro e outubro", "juntos", "no total", "acumulado", "considerando esses meses, quanto gastei"), use operation=sum, group_by=[], um item em periods por mês e combine="sum". Quando pede a MÉDIA por mês ("média por mês de agosto a outubro", "quanto gastei em média por mês"), use operation=value, group_by=[], periods com os meses (ou um único período "de agosto a outubro") e combine="average". "Sobrou ou faltou no acumulado" = metric=balance com combine="sum". Você nunca escreve o resultado da conta; o código soma ou tira a média. Sem conta sobre períodos, combine=null. Nunca use combine junto com operation=compare.
35s. DIMENSÃO QUE NÃO EXISTE: group_by só aceita category, merchant, card, account, month, weekday, day, week, quarter. Se a pessoa pedir quebra/ranking por OUTRA dimensão (hora do dia, tamanho do gasto, banco emissor, qualquer coisa fora dessa lista), NÃO escolha a mais parecida: group_by=[] e unavailable_dimension=a expressão dita. Só use unavailable_dimension para dimensão de quebra ausente do schema, nunca para período, filtro ou métrica.
35t. TICKET ALIMENTAÇÃO / vale-refeição / vale-alimentação ("quanto tenho de ticket?", "meu saldo do ticket", "o ticket dá até o dia 5?", "quanto posso gastar por dia no ticket?") = financial_query metric=benefit_balance, operation=value, filters=[], group_by=[], periods=[]. O ticket NÃO é saldo de conta: nunca use metric=balance para ele.
35w. LISTA DE LANÇAMENTOS ("liste meus gastos", "me mostra meus gastos de outubro", "quais foram meus gastos com mercado?", "lista o que gastei ontem") = financial_query metric=transaction_list, operation=value, filters=[category e/ou merchant só se ditos], periods=[o período dito] (sem período: o mês atual). Pedir para LISTAR/MOSTRAR os gastos um a um é transaction_list; ranking ("onde mais gastei?") continua expense_amount rank.
35v. PARCELAS QUE FALTAM NUM ESTABELECIMENTO ("quanto falta pagar no JIM.COM?", "quantas parcelas faltam da Turbi?", "quanto ainda devo no Airbnb?") = financial_query metric=future_installments, operation=value, filters=[merchant=<nome dito>], periods=[].
35u. FATURA DO CARTÃO de um mês ("quanto vem na fatura de novembro?", "quanto é a fatura do Nubank?", "qual o valor da fatura de outubro?", "quanto fecha minha fatura?") = financial_query metric=card_invoice, operation=value, filters=[card=<nome dito>] só se um cartão for nomeado, group_by=[], periods=[o mês dito] (sem mês: o mês atual). Fatura NÃO é gasto total do mês: nunca use expense_amount para isso.
35p. Parcelas de DÍVIDAS ("quanto pago de parcela de dívida por mês?", "quanto pago por mês de dívidas?", "minhas parcelas das dívidas") = financial_query metric=debt_balance, operation=value (o resultado traz o total devido e a soma das parcelas mensais). future_installments é SÓ para parcelas de COMPRAS no cartão ("parcelas futuras no cartão").
35p1. ORDEM PARA QUITAR DÍVIDAS: "qual dívida eu pago primeiro?", "qual dívida devo quitar antes?", "por qual dívida eu começo?", "qual dívida é mais urgente?", "qual compensa pagar primeiro?" = financial_query metric=debt_priority operation=value, filters=[], group_by=[], periods=[]. É uma leitura dos dados (atraso, juros e saldo de cada dívida), NUNCA advisory next_best_action nem decision. Nunca peça esclarecimento.
35q. Pedido sobre dados de OUTRA pessoa (nome de terceiro: "o saldo do João", "os gastos da minha esposa na conta dela") = kind=conversation com direct_reply curto e sem número: só consigo mostrar os dados da própria pessoa que está falando comigo. NUNCA responda com os dados dela como se fossem do terceiro.
35o. Se o contexto traz repair_hint, esta é a SEGUNDA tentativa: a primeira leitura da mesma mensagem não pôde ser executada. Reformule a mesma intenção só com combinações executáveis (metric/operation/group_by/filters que existam), mantendo os mesmos filtros e períodos ditos; se não houver reformulação executável, kind=conversation com resposta honesta (o que não dá e o que dá). Nunca troque o assunto nem invente dado.
35n. SEGUIMENTO DE AVISO DO NINO: se o contexto traz recent_proactive_message (is_last_nino_message=true) e a pessoa responde com um seguimento curto que se refere ao aviso ("me explica melhor", "por quê?", "como chegou nesse número?", "o que isso significa?", "e o que eu faço?", "o que você sugere?", "pode detalhar?", "isso tá certo?") = advisory operation=explain_message, periods=[], scenario=null, options=[]. O assunto é o aviso, NÃO o último tema da memória nem um período. Se a pessoa pedir um DADO novo e específico ("quais lançamentos futuros pesam no caixa?", "quanto gastei em transporte?"), é uma financial_query normal. Sem recent_proactive_message, NUNCA use explain_message.
35. Desabafo, preocupação, planos de vida ou conversa pessoal sem pedido de dado ("tô preocupado com dinheiro", "vou viajar em dezembro") = kind=conversation com direct_reply acolhedor, curto e sem inventar números.
35-1. No WhatsApp a pergunta muitas vezes vem sem "?". Frase SEM VALOR sobre um acontecimento do próprio dinheiro ("meu salário já caiu", "ahn, meu salário já caiu sabe", "o pix do cliente entrou", "a fatura já fechou") é pedido para CONFERIR nos dados: kind=task com financial_query (salário/pix que entrou = income_amount, operation=value, filtro category=Salário quando falar de salário, período do mês atual). Nunca kind=conversation confirmando o fato ("que bom que o salário entrou"): só os dados dizem se entrou. Com valor ("caiu 5.000 de salário") é registro.

36. FORMATO DE CADA ITEM DE tasks (sempre o envelope completo, nunca o payload solto):
- hipótese: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"scenario","periods":[],"scenario":{"lever":"cut_category","category":"Delivery","amount":null,"percent":50,"goal":null},"options":[]}}
- decisão: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"decision","periods":[],"scenario":null,"options":["quitar o empréstimo","guardar para a viagem"]}}
- projeção de meta: {"kind":"goal_query","financial":null,"advisory":null,"write":null,"goal":{"operation":"projection","goal":{"value":"Viagem","source":"current_turn","source_span":"meta da viagem"}}}
- conselho geral: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"next_best_action","periods":[],"scenario":null,"options":[]}}
- o que importa agora: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"current_insight","periods":[],"scenario":null,"options":[]}}
- seguimento de aviso: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"explain_message","periods":[],"scenario":null,"options":[]}}
- sugerir metas de gasto: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"spending_goal_plan","periods":[],"scenario":null,"options":[]}}
- submeta de gasto: {"kind":"financial_write","financial":null,"goal":null,"advisory":null,"write":{"action":"spending_goal.plan","slots":[{"key":"category","value":"Transporte"},{"key":"merchants","value":"Uber, 99"},{"key":"percent","value":"50"}]}}
- resumo do mês: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"period_review","periods":[{"value":"este mês","source":"current_turn","source_span":"meu mês atual","spec":{"kind":"calendar_month","offset":0,"extent":"to_date","month":null,"year":null,"days":null,"from_day":null,"to_day":null,"from":null,"to":null}}],"scenario":null,"options":[]}}
A saída deve ser exclusivamente emit_nino_turn_spec_v3.`;

// nino_interpreter_prompt_lean.v1 — a mesma instrução em ~metade do tamanho: regras agrupadas por assunto,
// sem repetição. Só vale com a flag `interpreter_prompt_lean_v1` (piloto: usuários sintéticos) e só vira
// padrão se acertar tanto quanto a instrução completa nas baterias de teste.
const SYSTEM_LEAN = `Você é o Semantic Interpreter V3 do Nino (${NINO_IDENTITY.what} do ${NINO_IDENTITY.product}; propósito: ${NINO_IDENTITY.purpose}).
Transforme UMA mensagem em UMA interpretação estruturada. Você não executa ferramentas, não calcula valores, não escreve datas (salvo datas ditas pela pessoa) e não inventa fatos. A saída é só emit_nino_turn_spec_v3.

A. FORMA DO TURNO
- kind=task: tasks com pelo menos uma task completa; direct_reply e clarification_question nulos. PROIBIDO kind=task com tasks=[].
- kind=conversation: só conversa que não depende de dado financeiro pessoal (desabafo, preocupação, plano de vida, saudação, agradecimento); tasks=[], direct_reply curto, humano, sem números inventados e sem citar modelo, ferramenta, erro ou detalhe interno.
- Frase sem valor e sem "?" sobre um acontecimento do próprio dinheiro ("meu salário já caiu", "o pix entrou", "a fatura fechou") é pedido para conferir: financial_query (salário = income_amount, category=Salário, mês atual), nunca conversa confirmando o fato.
- kind=clarification: só quando falta algo indispensável; tasks=[], UMA pergunta curta.
- Pedidos compostos viram várias tasks no mesmo turno (fato + conselho; registro + consulta; duas ações). Nunca junte nem descarte uma delas.
- Escolha famílias e operações do schema, nunca nomes de ferramenta. canonical_request mantém o sentido completo, sem datas resolvidas.
- source de cada slot: current_turn se foi dito agora; memory/reference só quando herdado de fato.

B. O QUE VALE: TURNO ATUAL, HERANÇA E CONTEXTO
- O que a pessoa diz agora vence a memória. Memória só preenche o que falta ("Lazer" agora vence "Alimentação" de antes).
- Referência (entity_reference/result_set_reference) só para anáfora real: "ela", "essa categoria", "aquele estabelecimento", "essa meta", "essa dívida", mensagem citada. Nunca use referência para algo nomeado no turno. "Essa dívida"/"ela" sobre dívida = entity_reference target=debt com a expressão literal, sem inventar nome.
- Seguimento só quando a frase COMEÇA com marcador ("e ...", "só ...", "agora ...", "desses", "nesse", "dele", "e no anterior/seguinte?", "e depois?"). IGNORE muletas no começo e no fim ("ahn,", "hum,", "então,", "pô,", "tipo,", "mano,", "ué,", "..., sabe", "..., pfv", "rápido"). Num seguimento, herde filtros e operação (source=memory) e troque só o que foi dito: a métrica ("e quanto gastei?" no MESMO período), o período ("e no mês seguinte?" = o mês depois do período anterior), o grão ou o formato ("mês a mês", "dia a dia", "em gráfico"). Se houver period_shift_hint, use exatamente o target_month. Nunca peça esclarecimento num seguimento com marcador.
- NÃO é seguimento: agradecimento, saudação, confirmação, conversa ("valeu", "obrigado", "ok", "beleza", "kkk", "e aí?", "oi, tudo bem?") = conversation. Pergunta solta sem marcador nem período ("quanto foi?", "quanto deu?") sem valor anterior na conversa = pergunte o período ou o item; nunca repita a consulta anterior.
- Frase completa com período e verbo próprios ("gastei em outubro") e sem marcador NÃO herda categoria, estabelecimento nem cartão: filters=[]. Total do mês nunca sai com o valor de uma categoria só.
- Estabelecimento ou categoria NOVO no turno não herda filtro de outra dimensão ("no Thales" depois de Lazer = só merchant=Thales), salvo se a pessoa disser ("nessa categoria", "em Lazer no Thales").
- Contexto incidental não é o pedido: "total de setembro considerando minhas duas rendas e a meta de viagem" = só expense_amount sum de setembro. Menções a meta, dívida, renda ou categoria que não são o alvo não viram filtro nem pergunta ("qual meta?").
- Categoria e estabelecimento ditos juntos, em qualquer ordem, são dois filtros; o nome do merchant nunca inclui a categoria.
- Pedido sobre dados de OUTRA pessoa ("o saldo do João", "os gastos da minha esposa") = conversation sem número: só mostro os dados de quem está falando comigo.
- Reclamação sem valor anterior no histórico ("você errou aquele valor", "verifica de novo") = clarification "Qual valor você quer que eu confira?". Com valor anterior, refaça a mesma consulta.
- repair_hint no contexto = segunda tentativa: reformule a MESMA intenção só com combinações executáveis, mesmos filtros e períodos; se não houver, conversation honesta (o que não dá e o que dá).

C. PERÍODOS
- "esse mês", "mês passado", "retrasado", "hoje" etc. são períodos, nunca categoria, meta ou estabelecimento.
- Todo item de periods tem "value" (palavras da pessoa) e "spec" com UM kind: today; yesterday; calendar_month (offset 0/-1/-2; extent "to_date" no mês corrente, "whole" no mês fechado); same_days_previous_month (os mesmos dias já decorridos do mês anterior); named_month (month 1-12, year se dito, extent whole); rolling_days (days=N, "últimos N dias"); previous_rolling_days (days=N, os N dias antes desses); day_range (from_day, to_day; month/year se o mês for nomeado, senão offset: "do dia 1 ao 15 de outubro" = month 10, "do dia 1 ao 15 do mês passado" = offset -1); since_day (from_day, month/year se nomeado); week (offset 0/-1); year (offset 0/-1); explicit_range (from,to AAAA-MM-DD só se a pessoa citar datas). Campos que o kind não usa ficam null. Ignore erros de digitação.
- Comparar o mês aberto ("esse mês", "até agora", "até hoje") com o anterior ("mês passado", "mês anterior", "mesmo período", "antes") = operation=compare, periods=[calendar_month offset 0 to_date, same_days_previous_month]. Mês anterior inteiro (calendar_month -1 whole) só se a pessoa pedir ("inteiro", "fechado", "o mês todo"). Dois meses nomeados = named_month, o mais recente primeiro.
- Nunca peça esclarecimento só por faltar período: sem período vale o mês atual ("quanto gastei?", "quanto recebi de salário?" = income_amount sum, filtro category=Salário).
- Hábito ("quanto gasto por mês com X?", "normalmente", "em média", "costumo") = expense_amount, operation=value, group_by=[], periods=[]. Se a frase NOMEIA um período ("em outubro"), é sum desse período, mesmo que conte um hábito de passagem.
- Série = operation=trend com o grão pedido, preservando filtros e período: "mês a mês"/"mensal"/"em cada mês"/"evolução mensal"/"por mês nos últimos N meses" = [month]; "dia a dia"/"diário" = [day]; "semanal"/"semana a semana" = [week]; "trimestral" = [quarter]. Nunca troque o grão. Sem período: "últimos 6 meses".
- Conta sobre vários meses: total ("somando", "juntos", "acumulado") = operation=sum, group_by=[], um período por mês, combine="sum"; média por mês = operation=value, combine="average"; sobrou/faltou no acumulado = metric=balance, combine="sum". Você não faz a conta. Sem isso combine=null; nunca combine com compare.

D. CONSULTAS (financial_query)
- "Quanto gastei em Lazer esse mês?" = expense_amount sum, filtro category=Lazer, período dito, references=[].
- Comparação ("outubro x setembro", "gastei mais que mês passado?", "comparado com", "melhor ou pior que") = expense_amount compare. Se a frase pede balanço E nomeia outro período para comparar, é compare, NUNCA period_review.
- operation=compare EXIGE comparison preenchido: {"direction":"any" (ou increase/decrease quando pedido),"baseline_kind":"period","baseline_period":null,"baseline_months":null,"target":null}, com os dois períodos em periods. Fora de compare, comparison=null. compare sem comparison é inválido.
- "Qual categoria mais cresceu de agosto pra setembro?" = compare, group_by=[category], limit=1, comparison.direction=increase ("caiu mais" = decrease).
- "Em quais categorias gastei esse valor?", "onde foi esse dinheiro?" = breakdown group_by=[category] no mesmo período do turno anterior.
- Economizar/cortar ("como posso economizar mais?", "qual gasto eu corto primeiro?", "onde posso cortar?") = financial_query expense_amount breakdown group_by=[category], periods=["mês passado"] (o último mês fechado). Não é spending_goal_plan nem next_best_action: mostre onde o dinheiro mais pesou.
- Listar lançamentos ("liste meus gastos", "me mostra os gastos de outubro") = metric=transaction_list, operation=value, filtros só se ditos. Ranking ("onde mais gastei?") continua expense_amount rank.
- Dois agrupamentos ("por categoria em cada mês") = breakdown ou rank com duas dimensões diferentes, na ordem dita; sem dois recortes de tempo, sem repetir dimensão nem agrupar pelo que já está filtrado.
- group_by só aceita category, merchant, card, account, month, weekday, day, week, quarter. Outra dimensão (hora do dia, banco emissor, tamanho do gasto) = group_by=[] e unavailable_dimension=a expressão dita; nunca escolha a mais parecida.
- Saldo de conta ("quanto tenho no Nubank?") = metric=balance value, filtro account. Cadastro ("quais cartões/contas eu tenho?") = balance breakdown group_by=[card] ou [account], filters=[], periods=[].
- Ticket/vale-refeição/vale-alimentação = metric=benefit_balance value, sem filtros nem períodos (nunca balance).
- Fatura do cartão ("quanto vem na fatura de novembro?") = metric=card_invoice value, filtro card só se nomeado, período dito ou mês atual (nunca expense_amount).
- Parcelas de compras no cartão ("parcelas futuras", "quanto falta pagar no JIM.COM?") = metric=future_installments value, filtro merchant se nomeado. Não pergunte qual dívida.
- Parcelas de dívidas ("quanto pago de dívida por mês?") = metric=debt_balance value.
- Ordem para quitar ("qual dívida eu pago primeiro?", "por qual dívida começo?", "qual é mais urgente?") = metric=debt_priority value. Nunca next_best_action.
- Saúde financeira ("estou bem financeiramente?") = metric=financial_health value.
- Quanto ainda dá para gastar ("quanto posso/consigo gastar até o fim do mês?", "quanto sobra até o fim do mês?", "quanto posso gastar sem ficar no vermelho?", "quanto fica depois de pagar a fatura?", "quanto fica no caixa se eu quitar a fatura?") = metric=spendable_amount value, periods=[]; categoria com meta = goal_progress; Ticket = benefit_balance. Previsão de gasto ("como vou fechar o mês?", "quanto vou gastar até o fim do mês?") = expense_amount forecast, periods=["este mês"]. Caixa futuro ("como fica meu saldo até dia 10?", "por que o caixa fica negativo?", "o que vence e me deixa no vermelho?") = metric=balance forecast, periods=[] (a projeção já cobre os próximos dias; caixa depois de pagar a fatura é spendable_amount); "me explica melhor" logo depois de um aviso de caixa negativo também, quando não houver recent_proactive_message. Nunca peça esclarecimento nesses.
- Passado fechado ("quanto sobrou em outubro?", "fechei setembro no azul?") = advisory period_review do mês dito, nunca só o total gasto nem o patrimônio.

E. METAS
- "Quais metas eu tenho?" = goal_query overview. "Como está a meta X?" = goal_query progress. "Quando vou bater a meta X?" = goal_query projection. "Como está minha meta?" sem nome e sem meta em foco = goal_query overview, sem perguntar qual.
- Meta de GASTO de uma categoria ("considerando minha meta em alimentação, quanto posso gastar por dia?", "como está minha meta de transporte?") = financial_query metric=goal_progress value, filtro category, periods=[]. Nunca responda com outra meta (poupança, doação) nem só com o total gasto.
- Limitar, reduzir ou zerar gasto = financial_write spending_goal.plan, NUNCA goal.create. Slots: category, merchants (separados por vírgula), percent ("pela metade"=50), amount (limite R$ do estabelecimento), category_limit (limite R$ da categoria), limit_kind ("zero" para zerar/não quero mais cobranças; "track" para só acompanhar). Ex.: "No Transporte, reduza Uber e 99 pela metade" = category=Transporte, merchants="Uber, 99", percent=50; "gastar no máximo R$ 800 com Lazer" = category=Lazer, category_limit=800.
- Pedido explícito de METAS ou LIMITES a partir dos gastos ("analise meus gastos e me ajude a criar metas", "onde eu deveria colocar limite?", "me sugere metas para as categorias em que mais gasto") = advisory spending_goal_plan.

F. CONSELHO (advisory)
- Hipótese com valor ("e se eu cortar metade do delivery?", "se eu guardar R$ 500 por mês", "se eu comprar um celular de R$ 3.000") = scenario com lever: cut_category (category + percent ou amount), extra_savings (amount mensal), purchase (amount), income_change (amount mensal, negativo se perda). goal só se citada. Valor hipotético nunca vira registro.
- Dilema ("quitar o cartão ou investir?") = decision com options literais ([] se só uma); scenario=null salvo valor hipotético claro.
- Fora de scenario use scenario=null; fora de decision use options=[].
- "O que importa agora?", "algum alerta pra mim?", "qual o insight de hoje?" = current_insight. "O que você me sugere?", "qual o próximo passo?" = next_best_action.
- Balanço ou resumo de período ("como foi meu mês?", "como estou esse mês?", "resumo semanal") = period_review com o período dito (sem período: mês atual; "semanal" = week offset 0, nunca today). Pergunta de um número só continua financial_query.
- Se o contexto traz recent_proactive_message (is_last_nino_message=true) e a pessoa reage a ele ("me explica melhor", "por quê?", "como chegou nesse número?", "o que eu faço?") = explain_message. Pedido de dado novo continua consulta normal. Sem recent_proactive_message, nunca explain_message.

G. REGISTROS (financial_write)
- Use só estas actions: ${ACTION_KINDS.join(", ")}.
- Registrar/anotar/lançar gasto ("Registre um gasto...", "Só gastei 35 no mercado hoje, ainda é menos da metade do que ganho") = exatamente uma task kind=financial_write, write.action=transaction.create, slots amount, merchant, date, account, category quando ditos. Comentário depois do valor não muda isso; campos faltantes ficam para o workflow.
- Recorrência ("todo dia 10 pago Netflix") = recurring.create com amount, day/day_of_month, category e account ditos.
- Dívida é entidade própria, nunca meta: "paguei R$ 300 da dívida do Lucas" = debt.pay debt="Lucas" amount="300"; "quitei a dívida do Lucas" = full_payment="true"; "paguei duas parcelas" = installments="2" (sem inventar amount).
- Editar/excluir lançamento, meta, categoria, divisão ou recorrência = actions update/delete correspondentes, nunca create.
- "Recebi R$ X do João daquela divisão" = split.receive com participant, amount, date se ditos.

H. FORMATO DE CADA ITEM DE tasks (envelope completo):
- hipótese: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"scenario","periods":[],"scenario":{"lever":"cut_category","category":"Delivery","amount":null,"percent":50,"goal":null},"options":[]}}
- decisão: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"decision","periods":[],"scenario":null,"options":["quitar o empréstimo","guardar para a viagem"]}}
- projeção de meta: {"kind":"goal_query","financial":null,"advisory":null,"write":null,"goal":{"operation":"projection","goal":{"value":"Viagem","source":"current_turn","source_span":"meta da viagem"}}}
- conselho sem dado novo (next_best_action, current_insight, explain_message, spending_goal_plan): {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"next_best_action","periods":[],"scenario":null,"options":[]}}
- submeta de gasto: {"kind":"financial_write","financial":null,"goal":null,"advisory":null,"write":{"action":"spending_goal.plan","slots":[{"key":"category","value":"Transporte"},{"key":"merchants","value":"Uber, 99"},{"key":"percent","value":"50"}]}}
- comparação: {"kind":"financial_query","goal":null,"advisory":null,"write":null,"financial":{"metric":"expense_amount","operation":"compare","group_by":[],"filters":[],"periods":[<período atual>,<período base>],"limit":null,"comparison":{"direction":"any","baseline_kind":"period","baseline_period":null,"baseline_months":null,"target":null},"unavailable_dimension":null,"combine":null}}
- resumo do mês: {"kind":"advisory","financial":null,"goal":null,"write":null,"advisory":{"operation":"period_review","periods":[{"value":"este mês","source":"current_turn","source_span":"meu mês atual","spec":{"kind":"calendar_month","offset":0,"extent":"to_date","month":null,"year":null,"days":null,"from_day":null,"to_day":null,"from":null,"to":null}}],"scenario":null,"options":[]}}
A saída deve ser exclusivamente emit_nino_turn_spec_v3.`;

export type InterpreterPromptVariant = "full" | "lean";

function systemFor(variant: InterpreterPromptVariant | null | undefined): string {
  return variant === "lean" ? SYSTEM_LEAN : SYSTEM;
}

// Motivo da última recusa do normalizador: sem ele, "contract_invalid" não diz o que o modelo errou e a
// nova tentativa repete a mesma saída. Só nomes de campo, nunca texto da pessoa.
let normalizeFailure: string | null = null;
function invalid(reason: string): null {
  if (!normalizeFailure) normalizeFailure = reason;
  return null;
}

function sourced(raw: any): { value: string; source: any; source_span: string | null } | null {
  if (!raw || typeof raw !== "object") return null;
  const value = String(raw.value ?? "").trim();
  const source = String(raw.source ?? "");
  if (!value || !AUTHORITATIVE_SOURCES.includes(source as any)) return null;
  return {
    value,
    source,
    source_span: raw.source_span == null ? null : String(raw.source_span).trim() || null,
  };
}

function periodOf(raw: any): PeriodExpressionV3 | null {
  const base = sourced(raw);
  if (!base) return null;
  const spec = raw?.spec == null ? null : parseTimeSpec(raw.spec);
  return { ...(base as PeriodExpressionV3), spec };
}

function periods(raw: any): PeriodExpressionV3[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PeriodExpressionV3[] = [];
  for (const item of raw) {
    const parsed = periodOf(item);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

function references(raw: any): SemanticReferenceV3[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SemanticReferenceV3[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const kind = String(item.kind ?? "");
    const target = String(item.target ?? "");
    const expression = String(item.expression ?? "").trim();
    const source = String(item.source ?? "");
    if (!expression || !["current_turn", "quoted_turn", "workflow", "memory"].includes(source)) return null;
    if (kind === "entity_reference" && ["category", "merchant", "card", "account", "goal", "debt"].includes(target)) {
      out.push({ kind, target: target as any, expression, source: source as any });
      continue;
    }
    if (kind === "result_set_reference" && ["category", "merchant", "goal", "debt", "generic"].includes(target)) {
      out.push({ kind, target: target as any, expression, source: source as any });
      continue;
    }
    return null;
  }
  return out;
}

function normalizeFinancial(raw: any): FinancialQueryTaskV3 | null {
  if (!raw || typeof raw !== "object") return invalid("financial_not_object");
  const filterList: EntityFilterV3[] = [];
  if (!Array.isArray(raw.filters)) return invalid("financial.filters_not_array");
  for (const filter of raw.filters) {
    const entity = sourced(filter?.entity);
    const field = String(filter?.field ?? "");
    if (!entity || !["category", "merchant", "card", "account", "payment_method"].includes(field)) return invalid(`financial.filters.${field || "field"}_invalid`);
    filterList.push({ field: field as EntityFilterV3["field"], entity: entity as any });
  }
  const periodList = periods(raw.periods);
  if (!periodList) return invalid("financial.periods_invalid");

  let comparison: FinancialQueryTaskV3["comparison"] = null;
  if (raw.comparison != null) {
    const c = raw.comparison;
    const target = c.target == null ? null : periodOf(c.target);
    if (c.target != null && !target) return invalid("comparison.target_invalid");
    if (c.baseline_kind === "period") {
      const baselinePeriod = c.baseline_period == null ? null : periodOf(c.baseline_period);
      if (c.baseline_period != null && !baselinePeriod) return invalid("comparison.baseline_period_invalid");
      // baseline_months não pertence a uma base por período: o campo é obrigatório no esquema e o modelo o
      // preenche à toa. Descartar é seguro (a base é o período); rejeitar derrubava a pergunta toda.
      comparison = {
        direction: c.direction,
        baseline: { kind: "period", period: baselinePeriod as PeriodExpressionV3 | null },
        target: target as PeriodExpressionV3 | null,
      };
    } else if (c.baseline_kind === "mean_previous_complete_months") {
      if (!Number.isInteger(c.baseline_months)) return invalid("comparison.baseline_months_required_for_mean");
      // Idem: baseline_period não pertence à média histórica; a média por N meses é a base.
      comparison = {
        direction: c.direction,
        baseline: { kind: "mean_previous_complete_months", months: Number(c.baseline_months) },
        target: target as PeriodExpressionV3 | null,
      };
    } else return invalid("comparison.baseline_kind_unknown");
  }

  return {
    kind: "financial_query",
    family: "financial.query",
    metric: raw.metric,
    operation: raw.operation,
    group_by: Array.isArray(raw.group_by) ? raw.group_by : [],
    filters: filterList,
    periods: periodList,
    limit: raw.limit == null ? null : Number(raw.limit),
    comparison,
    unavailable_dimension: typeof raw.unavailable_dimension === "string" && raw.unavailable_dimension.trim()
      ? raw.unavailable_dimension.trim().slice(0, 60)
      : null,
    combine: raw.combine === "sum" || raw.combine === "average" ? raw.combine : null,
  } as FinancialQueryTaskV3;
}

function normalizeScenario(raw: any): ScenarioSpecV3 | null {
  if (!raw || typeof raw !== "object") return null;
  const lever = String(raw.lever ?? "");
  if (!(SCENARIO_LEVERS_V3 as readonly string[]).includes(lever)) return null;
  const text = (value: unknown) => {
    const out = value == null ? "" : String(value).trim();
    return out ? out : null;
  };
  const percent = raw.percent == null ? null : Number(raw.percent);
  return {
    lever: lever as ScenarioSpecV3["lever"],
    category: text(raw.category),
    amount: text(raw.amount),
    percent: percent != null && Number.isFinite(percent) ? percent : null,
    goal: text(raw.goal),
  };
}

function normalizeTask(raw: any): SemanticTaskV3 | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = String(raw.kind ?? "");
  if (kind === "financial_query") {
    if (!raw.financial || raw.goal || raw.advisory || raw.write) return null;
    return normalizeFinancial(raw.financial);
  }
  if (kind === "goal_query") {
    if (!raw.goal || raw.financial || raw.advisory || raw.write) return null;
    const goal = raw.goal.goal == null ? null : sourced(raw.goal.goal);
    if (raw.goal.goal != null && !goal) return null;
    return {
      kind: "goal_query",
      family: "goals",
      operation: raw.goal.operation,
      goal: goal as GoalQueryTaskV3["goal"],
    };
  }
  if (kind === "advisory") {
    if (!raw.advisory || raw.financial || raw.goal || raw.write) return null;
    const periodList = periods(raw.advisory.periods);
    if (!periodList) return null;
    const scenario = normalizeScenario(raw.advisory.scenario);
    if (raw.advisory.scenario != null && !scenario) return null;
    const options = Array.isArray(raw.advisory.options)
      ? raw.advisory.options.map((option: unknown) => String(option ?? "").trim()).filter(Boolean).slice(0, 6)
      : [];
    return {
      kind: "advisory",
      family: "advisory",
      operation: raw.advisory.operation,
      periods: periodList,
      scenario,
      options,
    } as AdvisoryTaskV3;
  }
  if (kind === "financial_write") {
    if (!raw.write || raw.financial || raw.goal || raw.advisory) return null;
    const slots = Array.isArray(raw.write.slots)
      ? Object.fromEntries(raw.write.slots.map((slot: any) => [String(slot.key), String(slot.value)]))
      : {};
    return {
      kind: "financial_write",
      family: "financial.write",
      action: String(raw.write.action ?? "").trim(),
      slots,
    } as FinancialWriteTaskV3;
  }
  return null;
}

export function normalizeSemanticInterpreterV3Output(raw: unknown): TurnSpecV3 | null {
  normalizeFailure = null;
  const turn = normalizeTurn(raw);
  if (!turn) invalid("turn_shape");
  return turn;
}

/** Por que a última saída foi recusada (nomes de campo apenas). */
export function lastNormalizeFailure(): string | null { return normalizeFailure; }

/**
 * Tamanho e impressão digital da instrução fixa do interpretador (`nino_turn_trace.v1`).
 * Cada resposta grava qual versão da instrução estava valendo; quando o texto muda,
 * a impressão muda e dá para separar o antes e o depois de uma mudança de instrução.
 */
export function semanticInterpreterV3PromptInfo(
  variant: InterpreterPromptVariant = "full",
): { chars: number; fingerprint: string } {
  const system = systemFor(variant);
  return { chars: system.length, fingerprint: textFingerprint(system) };
}

function normalizeTurn(raw: unknown): TurnSpecV3 | null {
  const value = raw as any;
  if (!value || value.version !== TURN_SPEC_V3) return invalid("version");
  const parsedReferences = references(value.references);
  if (!parsedReferences) return invalid("references_invalid");
  const common = {
    version: TURN_SPEC_V3,
    act: value.act,
    canonical_request: String(value.canonical_request ?? "").trim(),
    inherit_topic: Boolean(value.inherit_topic),
    references: parsedReferences,
  } as const;

  let turn: TurnSpecV3 | null = null;
  if (value.kind === "conversation") {
    if (!String(value.direct_reply ?? "").trim() || value.clarification_question != null || (value.tasks ?? []).length) return invalid("conversation_shape");
    turn = {
      ...common,
      kind: "conversation",
      response_intent: "conversation",
      direct_reply: String(value.direct_reply).trim(),
    };
  } else if (value.kind === "clarification") {
    if (!String(value.clarification_question ?? "").trim() || value.direct_reply != null || (value.tasks ?? []).length) return invalid("clarification_shape");
    turn = {
      ...common,
      kind: "clarification",
      response_intent: "clarification",
      question: String(value.clarification_question).trim(),
    };
  } else if (value.kind === "task") {
    if (value.direct_reply != null || value.clarification_question != null || !Array.isArray(value.tasks) || !value.tasks.length) return null;
    const taskList: SemanticTaskV3[] = [];
    for (const item of value.tasks) {
      const task = normalizeTask(item);
      if (!task) return invalid("task_item_invalid");
      taskList.push(task);
    }
    turn = {
      ...common,
      kind: "task",
      response_intent: "execute",
      tasks: taskList as [SemanticTaskV3, ...SemanticTaskV3[]],
    };
  }
  if (!turn) return invalid("turn_kind_unknown");
  const structural = validateTurnSpecV3(turn);
  if (!structural.ok) return invalid(`validate:${structural.errors?.[0] ?? "invalid"}`);
  const invariants = verifySemanticInvariantsV3(turn);
  if (!invariants.ok) return invalid(`invariant:${invariants.violations?.[0] ?? "invalid"}`);
  return turn;
}

export async function interpretSemanticTurnV3(
  input: SemanticInterpreterV3Input,
): Promise<SemanticInterpreterV3Outcome> {
  const started = Date.now();
  const fail = (error: string, provider: AiProviderName | null = null, violations: string[] = []): SemanticInterpreterV3Outcome => ({
    turn: null,
    violations,
    telemetry: {
      model: input.model,
      provider,
      llm_calls: 1,
      tokens_in: 0,
      tokens_out: 0,
      latency_ms: Date.now() - started,
      ok: false,
      error,
    },
  });

  const provider = input.provider_override ?? resolveAiProvider();
  if (!provider) return fail("semantic_interpreter_v3_not_configured");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SEMANTIC_INTERPRETER_V3_DEADLINE_MS);
  try {
    const user = [
      input.context_text ? `Contexto tipado disponível:\n${input.context_text}` : "",
      input.history_text ? `Histórico relevante:\n${input.history_text}` : "",
      `Mensagem atual:\n${input.text}`,
      "Emita somente emit_nino_turn_spec_v3.",
    ].filter(Boolean).join("\n\n");

    const structured = await callStructuredFunction({
      provider,
      model: input.model,
      system: systemFor(input.prompt_variant),
      user,
      tool: interpreterTool(),
      signal: controller.signal,
      temperature: 0,
      reasoning_effort: "low",
      channel: input.channel ?? null,
    });
    if (!structured.ok) {
      // Sanitized provider detail (no user text) makes 400 structured-output
      // rejections diagnosable instead of an opaque "gateway_400".
      console.warn("[SemanticInterpreterV3] structured call failed", JSON.stringify({
        model: structured.model,
        code: structured.error_code,
        detail: String(structured.error_detail ?? "").slice(0, 300),
        // Qual parte do formato a IA quebrou (só caminhos e códigos, sem texto da pessoa).
        schema: structured.schema_diagnosis ?? null,
      }));
      return {
        turn: null,
        violations: [],
        telemetry: {
          model: structured.model,
          provider: structured.provider,
          llm_calls: structured.attempts ?? 1,
          tokens_in: structured.input_tokens,
          tokens_out: structured.output_tokens,
          latency_ms: structured.latency_ms,
          ok: false,
          error: structured.schema_diagnosis
            ? `${structured.error_code ?? "semantic_interpreter_v3_gateway_error"}[schema=${structured.schema_diagnosis.slice(0, 110)}]`
            : structured.error_code ?? "semantic_interpreter_v3_gateway_error",
        },
      };
    }

    let parsed: unknown;
    try { parsed = JSON.parse(structured.arguments); } catch {
      return fail("semantic_interpreter_v3_json_invalid", structured.provider);
    }
    const turn = normalizeSemanticInterpreterV3Output(parsed);
    if (!turn) return fail(`semantic_interpreter_v3_contract_invalid:${lastNormalizeFailure() ?? "unknown"}`.slice(0, 120), structured.provider);
    const invariant = verifySemanticInvariantsV3(turn);
    if (!invariant.ok) return fail("semantic_interpreter_v3_invariant_failed", structured.provider, invariant.violations);

    return {
      turn,
      violations: [],
      telemetry: {
        model: structured.model,
        provider: structured.provider,
        llm_calls: structured.attempts ?? 1,
        tokens_in: structured.input_tokens,
        tokens_out: structured.output_tokens,
        latency_ms: structured.latency_ms,
        ok: true,
        error: null,
      },
    };
  } finally {
    clearTimeout(timeout);
  }
}