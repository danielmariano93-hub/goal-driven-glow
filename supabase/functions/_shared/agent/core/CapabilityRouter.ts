// CapabilityRouter — deterministic first-stage routing shared by App and
// WhatsApp. It narrows the 41-tool registry before any model is called and
// marks factual intents that must be answered from one canonical tool.
import type { ParsedIntent } from "../parser.ts";
import { parseBrAmountWithScale, shiftSaoPaulo, todaySaoPaulo } from "../parser.ts";
import type { SemanticQuery } from "../../intelligence/contracts.ts";
import type { ContextRequest } from "./FinancialContext360.ts";
import { classifyAdvisorIntent, installmentsFromText } from "./AdvisorConsult.ts";
import { allowsEntryDraft } from "./HypotheticalGuard.ts";
import {
  candidateFeelingTerm, parseEmotionCorrection, parseEmotionFromText, resolveEmotionTerm,
} from "../../intelligence/emotionParse.ts";
import { detectCategory } from "./ConversationMemory.ts";
import { parseAmountInWords } from "../amountWords.ts";
import { resolveReadIntent } from "./IntentResolver.ts";
import { fixWordTypos } from "../../text/wordTypos.ts";


export type CapabilityName =
  | "audio_status"
  | "weekday_pattern"
  | "weekday_literal"
  | "goals_overview"
  | "goal_strategy"
  | "before_spending"
  | "financial_snapshot"
  | "recent_transactions"
  | "split_expense"
  | "transaction_entry"
  | "transaction_management"
  | "visualization"
  | "merchant_distribution"
  | "financial_evolution"
  | "longitudinal_trajectory"
  | "wealth_opportunity"
  | "financial_plan"
  | "next_best_action"
  | "change_commitment"
  | "change_progress"
  | "change_pause"

  | "financial_performance"
  | "holistic_assessment"
  | "month_report"
  | "financial_comparison"
  | "financial_analysis"
  | "forecast_month_close"
  | "money_leaks"
  | "advisor_consult"
  | "debt_status"
  | "emotional_checkin"
  | "emotion_finance"
  | "behavior_evolution"
  | "habits_list"
  | "goal_month_result"

  | "insights"
  | "shared_goals"
  | "general";

export type CapabilityDecision = {
  name: CapabilityName;
  execution: "deterministic" | "llm_scoped";
  allowed_tools: readonly string[];
  required_tool: string | null;
  context: ContextRequest;
  tool_args?: Record<string, unknown>;
  clarification?: string;
  reason: string;
};

const GROUPS = {
  split: ["list_accounts", "list_categories", "list_credit_cards", "create_split_expense_draft", "list_split_receivables"],
  transactionEntry: [
    "list_accounts", "list_categories", "list_credit_cards", "create_transaction_draft",
    "create_transfer_draft", "pay_credit_card_bill_draft", "create_goal_draft",
    "add_goal_contribution_draft", "create_debt_draft",
  ],
  transactionManagement: [
    "search_transactions", "get_transaction", "list_accounts", "list_categories", "list_credit_cards",
    "draft_transaction_update", "draft_transaction_delete",
  ],
  visualization: [
    "generate_chart_artifact", "spending_timeseries_daily", "spending_average_daily_trend",
    "compare_periods", "get_weekday_spending_pattern", "list_category_spending_goals",
  ],
  analysis: [
    "analyze_spending", "compare_periods", "forecast_month_close", "explain_spending_change",
    "get_spending_highlights", "get_financial_snapshot", "get_weekday_spending_pattern",
    "explain_behavior_change", "analyze_merchants", "merchant_profile", "spending_aggregate",
    "analyze_financial_evolution", "detect_spending_anomalies",
    "analyze_longitudinal_trajectory", "analyze_wealth_opportunity", "build_financial_plan",
    "get_next_best_action", "get_change_commitment_status",
    "compare_financial_metric", "assess_financial_performance", "assess_financial_health",
    "get_net_worth", "list_investments", "get_future_installments", "get_commitments_agenda",
    "explain_cash_projection", "get_spendable_until_month_end", "list_financial_sources", "get_benefit_status", "get_card_invoice", "list_period_transactions",
    "get_goal_month_result", "list_habits",
  ],
  // Motores determinísticos que respondem "para onde meu dinheiro vai".
  leaks: [
    "analyze_merchants", "merchant_profile", "discover_recurring", "analyze_cost_structure",
    "find_savings_opportunities", "detect_spending_anomalies", "explain_behavior_change",
    "list_recurring_rules",
  ],
  advisor: [
    "plan_installment_decision", "find_savings_opportunities", "get_financial_snapshot",
    "forecast_month_close", "analyze_cost_structure", "get_debt_status", "run_before_spending",
    "get_future_installments", "get_commitments_agenda", "get_net_worth", "explain_cash_projection",
  ],
  debts: ["get_debt_status", "list_recent_transactions", "get_financial_snapshot"],
  sharedGoals: [
    "list_shared_goals", "get_shared_goal_progress", "simulate_shared_goal_pace",
    "create_shared_goal_draft", "add_shared_goal_contribution_draft", "explain_shared_goal_ranking",
  ],
  // `nino_efficiency.v1` — progressive tool disclosure.
  // Medição real: a capability `general` com 16 ferramentas expostas gastava
  // 18.972 tokens de entrada em média (máx. 30.711) e 7,9 s por turno — o pior
  // par custo/latência do sistema. O primeiro passo agora vê só o núcleo; o
  // escopo ampliado entra apenas quando o núcleo não conclui.
  general: [
    "get_financial_snapshot", "list_recent_transactions", "search_transactions",
  ],
  generalExtended: [
    "get_financial_snapshot", "list_recent_transactions", "search_transactions", "get_goals_overview",
    "get_daily_insights", "run_before_spending", "get_weekday_spending_pattern", "analyze_spending",
    "get_debt_status", "analyze_merchants", "find_savings_opportunities",
    "get_net_worth", "list_investments", "get_future_installments",
    "list_recurring_rules", "get_commitments_agenda", "explain_cash_projection", "get_spendable_until_month_end", "list_financial_sources", "get_benefit_status", "get_card_invoice", "list_period_transactions",
    "get_goal_month_result", "list_habits",
  ],
  // Núcleo de análise: cobre comparação, tendência, fechamento e explicação.
  analysisCore: [
    "analyze_spending", "compare_periods", "forecast_month_close",
    "explain_spending_change", "get_financial_snapshot",
  ],
} as const;

/**
 * Escopo ampliado por capability. Usado UMA vez, quando o passo com o núcleo
 * não conclui — nunca no primeiro passo.
 */
const EXPANDED_SCOPES: Partial<Record<CapabilityName, readonly string[]>> = {
  general: GROUPS.generalExtended,
  financial_analysis: GROUPS.analysis,
};

export function expandedToolsFor(name: CapabilityName): readonly string[] | null {
  return EXPANDED_SCOPES[name] ?? null;
}

function normalize(text: string): string {
  return String(text ?? "").toLowerCase().normalize("NFD")
    .replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
}

/**
 * Categoria citada na pergunta (ou herdada via "(assunto: X)" da memória).
 * Sem categoria reconhecida, a distribuição roda no período inteiro.
 */
function categoryArgsFromText(text: string): Record<string, unknown> {
  const name = detectCategory(String(text ?? ""));
  return name ? { category_name: name } : {};
}


function extractAmount(text: string): number | null {
  const AMOUNT_BODY = /(\d+(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/;
  const money = text.match(new RegExp(`r\\$\\s*${AMOUNT_BODY.source}`, "i"));
  if (money?.[1]) {
    return parseBrAmountWithScale(money[1], text.slice((money.index ?? 0) + money[0].length));
  }
  const t = normalize(text);
  const afterVerb = t.match(
    new RegExp(`(?:gastar|comprar|compra|gasto|simular|simulacao|custa|valor(?: de)?|fixo de|aproximadamente)\\s+(?:de\\s+)?${AMOUNT_BODY.source}`),
  );
  if (afterVerb?.[1]) {
    return parseBrAmountWithScale(afterVerb[1], t.slice((afterVerb.index ?? 0) + afterVerb[0].length));
  }
  // "3 mil por mês" sem verbo âncora: o multiplicador já garante a magnitude.
  const scaled = t.match(new RegExp(`${AMOUNT_BODY.source}\\s*(?:reais?\\s+)?(?:mil|milh(?:o|õ)es|milh(?:a|ã)o|mi|k)\\b`));
  if (scaled?.[1]) {
    return parseBrAmountWithScale(scaled[1], t.slice((scaled.index ?? 0) + scaled[1].length));
  }
  // Resposta isolada a uma pergunta de valor (a retomada da capability valida
  // o contexto antes de usar este número; aqui ele não vira lançamento sozinho).
  const standalone = t.match(/^\s*(?:r\$\s*)?(\d+(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*$/);
  if (standalone?.[1]) return parseBrAmountWithScale(standalone[1], "");
  return null;
}


function validISODate(value: string): string | undefined {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? value
    : undefined;
}

function extractPlannedDate(text: string): string | undefined {
  const t = normalize(text);
  const today = todaySaoPaulo();
  if (/\bdepois de amanha\b/.test(t)) return shiftSaoPaulo(today, 2);
  if (/\bamanha\b/.test(t)) return shiftSaoPaulo(today, 1);
  if (/\bhoje\b/.test(t)) return today;
  const inDays = Number(t.match(/\b(?:daqui a|em)\s+(\d{1,3})\s+dias?\b/)?.[1] ?? 0);
  if (inDays > 0 && inDays <= 365) return shiftSaoPaulo(today, inDays);
  const iso = t.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1];
  if (iso) return validISODate(iso);
  const br = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}))?\b/);
  if (br) {
    const year = br[3] ?? today.slice(0, 4);
    return validISODate(`${year}-${br[2].padStart(2, "0")}-${br[1].padStart(2, "0")}`);
  }
  const dayOnly = Number(t.match(/\b(?:no\s+)?dia\s+(\d{1,2})\b/)?.[1] ?? 0);
  if (!dayOnly) return undefined;
  const [currentYear, currentMonth, currentDay] = today.split("-").map(Number);
  const base = new Date(Date.UTC(currentYear, currentMonth - 1 + (dayOnly < currentDay ? 1 : 0), 1));
  return validISODate(`${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, "0")}-${String(dayOnly).padStart(2, "0")}`);
}

function beforeSpendingArgs(text: string): Record<string, unknown> | undefined {
  const amount = extractAmount(text);
  const plannedDate = extractPlannedDate(text);
  if (!amount && !plannedDate) return undefined;
  const t = normalize(text);
  const explicitCategory = t.match(/\bcategoria\s+([a-z0-9 _-]{2,40}?)(?=\s+(?:no|na|dia|hoje|amanha|pelo|com|cartao|credito|parcel|$)|$)/)?.[1]?.trim();
  const naturalCategory = t.match(/\b(?:em|para)\s+([a-z][a-z _-]{1,30}?)(?=\s+(?:hoje|amanha|dia|no|na|pelo|com|cartao|credito|parcel|pix|dinheiro|$)|$)/)?.[1]?.trim();
  const category = explicitCategory ?? (naturalCategory && !["um", "uma", "conta", "cartao", "credito", "hoje", "amanha", "depois de amanha"].includes(naturalCategory) ? naturalCategory : undefined);
  const cardMatch = t.match(/\b(?:cartao|credito)\s+(?:do|da|de)?\s*([a-z0-9 _-]{2,30}?)(?=\s+(?:em|dia|hoje|amanha|parcel|$)|$)/)?.[1]?.trim();
  const installments = Number(t.match(/\b(\d{1,2})\s*x\b/)?.[1] ?? 1);
  return {
    ...(amount ? { amount } : {}),
    ...(category ? { category } : {}),
    ...(plannedDate ? { planned_date: plannedDate } : {}),
    ...(/\b(cartao|credito|parcelad)/.test(t)
      ? { method: "card" }
      : /\b(pix|dinheiro|debito|conta|a vista)\b/.test(t)
        ? { method: "cash" }
        : {}),
    ...(cardMatch ? { card: cardMatch } : {}),
    ...(installments > 1 ? { installments } : {}),
  };
}

function weekdayClarification(text: string): string | null {
  const t = normalize(text);
  const direct = /\b(quanto|qual valor|total|soma)\b.*\b(segunda|terca|quarta|quinta|sexta|sabado|domingo)\b|\b(gastei|gasto)\b.*\b(segunda|terca|quarta|quinta|sexta|sabado|domingo)\b/.test(t);
  if (!direct) return null;
  if (/\b(ultima|passada|mais recente|dia \d{1,2})\b/.test(t)) return null;
  return "Você quer o total da última ocorrência desse dia ou o acumulado desse dia nas últimas semanas?";
}

function lastNamedWeekday(text: string): string | null {
  const t = normalize(text);
  if (!/\b(ultima|passada|mais recente)\b/.test(t)) return null;
  const indexes: Record<string, number> = {
    domingo: 0, segunda: 1, terca: 2, quarta: 3,
    quinta: 4, sexta: 5, sabado: 6,
  };
  const name = Object.keys(indexes).find((weekday) => new RegExp(`\\b${weekday}(?:-feira)?\\b`).test(t));
  if (!name) return null;
  const today = todaySaoPaulo();
  const currentDow = new Date(`${today}T12:00:00Z`).getUTCDay();
  let daysBack = (currentDow - indexes[name] + 7) % 7;
  if (daysBack === 0) daysBack = 7;
  return shiftSaoPaulo(today, -daysBack);
}

/** Intenção explícita de registrar algo no ledger. */
export function hasEntryIntent(text: string): boolean {
  const q = normalize(text);
  // Perguntas ("quanto gastei?") são análise, não registro.
  if (/\b(quanto|qual|quais|onde|quando|como|por que|porque|me mostra|resumo)\b/.test(q) || /\?\s*$/.test(text.trim())) return false;
  // Hipótese/simulação ("se eu tivesse 3 mil por mês") nunca é registro.
  if (!allowsEntryDraft(text)) return false;
  if (/\b(registr\w*|lanc\w*|lança\w*|anot\w*|adicion\w*|gastei|paguei|comprei|recebi|ganhei|torrei)\b/.test(normalize(text))) return true;
  return isAmountFirstEntry(text);
}

/**
 * Lançamento sem verbo, o jeito mais comum de escrever no WhatsApp: a frase COMEÇA pelo valor e diz onde foi
 * ("20 conto no iFood", "vinte reais de uber ontem", "R$ 35 de farmácia"). Curta, sem pergunta e sem hipótese.
 */
export function isAmountFirstEntry(text: string): boolean {
  const q = normalize(text).replace(/[.!]+$/, "").trim();
  if (!q || q.split(/\s+/).length > 9) return false;
  const where = "(?:no|na|nos|nas|em|de|do|da|pro|pra|para|com)\\s+[a-z0-9]";
  const digits = new RegExp(`^(?:r\\$\\s*)?\\d{1,3}(?:\\.\\d{3})*(?:,\\d{1,2})?(?:\\s*(?:reais|real|conto|contos|pila|pilas))?\\s+${where}`);
  if (digits.test(q)) return true;
  const words = new RegExp(`^((?:[a-z]+\\s+){1,5}?)(?:reais|real)\\s+${where}`).exec(q);
  return !!words && parseAmountInWords(words[1] + "reais") != null;
}


/**
 * Pergunta sobre a evolução dos HÁBITOS/comportamento financeiro ("como estão
 * meus hábitos?", "meus hábitos melhoraram?", "como evoluiu meu comportamento
 * financeiro?"). Exige o objeto (hábitos/comportamento) E um pedido de leitura
 * de estado/evolução, para não capturar pedidos de criar hábito ou registrar.
 */
/**
 * "Quais hábitos eu tenho?", "quais são meus hábitos?", "hábitos cadastrados": LISTA do cadastro de hábitos.
 * Antes não havia leitura e o modelo listou 2 de 5 hábitos pelo histórico (02/12/2026). Pedido de criar fica de fora.
 */
export function isHabitListQuestion(normalized: string): boolean {
  // "me lista os hábios": a palavra-chave com uma letra errada continua sendo "hábitos".
  const t = fixWordTypos(normalized, ["habito", "habitos"]);
  if (!/\bhabitos?\b/.test(t)) return false;
  if (/\b(cria\w*|criar|cadastra(r)?\b|cadastre|registr\w+|anot\w+|quero (ter|criar|comecar)|comecar (um|o) habito|apag\w+|exclu\w+|remov\w+)\b/.test(t)) return false;
  return /\b(quais|quantos|lista\w*|mostr\w*|ver)\b[^?]{0,30}\bhabitos?\b/.test(t)
    || /\bhabitos?\b[^?]{0,25}\b(cadastrad\w*|que (eu )?tenho|ativos?)\b/.test(t);
}

const MONTHS_PT = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/**
 * "Quanto economizei em novembro com as metas?", "como fecharam minhas metas de gasto no mês passado?": resultado das
 * metas num mês JÁ FECHADO → "AAAA-MM"; senão null. Antes a frase ia para gasto do mês ou "entrou − saiu" e o número
 * de economia das metas nunca aparecia (simulação de 02/12/2026, 1 acerto em 4). Mês atual/criação/plano ficam de fora.
 */
export function goalClosedMonthFromText(
  normalized: string,
  today: string = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }),
): string | null {
  const t = normalized;
  if (!/\bmetas?\b/.test(t)) return null;
  if (/\b(cria\w*|criar|cadastr\w+|defin\w+|quero (ter|criar|uma)|nova meta|como (faco|chego|consigo)|plano|estrategia|apag\w+|exclu\w+|remov\w+|ajust\w+|preciso|devo|tenho que|vou|quero|posso|da pra|consigo|tentando|tento|tentar)\b/.test(t)) return null;
  // "me diz o total gasto em novembro, tô tentando fechar a meta": a pergunta é o TOTAL GASTO; a meta é contexto
  // (bateria de 15/12/2026, Q16). Só vira fechamento de metas quando a economia/resultado das metas é o pedido.
  const asksSpendingTotal = /\b(total (gasto|dos gastos|de gastos|que gastei)|quanto (eu )?gastei|meus gastos|gastos? totais?)\b/.test(t);
  // Radical de "economia/economizei" tolerante a erro de digitação ("economziei", "econmizei"; U03).
  const economyStem = /\becon?o?m[a-z]*\b/;
  if (asksSpendingTotal && !economyStem.test(t)) return null;
  if (!economyStem.test(t) && !/\b(fech\w+|bati|batemos|cumpri\w*|resultado|como (foram|ficaram|foi|ficou|terminaram|terminou)|sobrou|atingi\w*|consegui\w*|estourei|passei)\b/.test(t)) return null;
  const [y, m] = today.slice(0, 7).split("-").map(Number);
  const iso = (yy: number, mm: number) => `${yy}-${String(mm).padStart(2, "0")}`;
  if (/\b(mes passado|mes anterior|ultimo mes)\b/.test(t)) return m === 1 ? iso(y - 1, 12) : iso(y, m - 1);
  const idx = MONTHS_PT.findIndex((name) => new RegExp(`\\b${name}\\b`).test(t));
  if (idx < 0) return null;
  const month = idx + 1;
  if (month === m) return null; // mês corrente ainda não fechou
  return month < m ? iso(y, month) : iso(y - 1, month);
}

export function isBehaviorEvolutionQuestion(normalized: string): boolean {
  const t = normalized;
  const subject = /\b(meus? habitos?|habitos? (financeiros?|com (o )?dinheiro)|meu comportamento( financeiro| com (o )?dinheiro)?|comportamento financeiro|minha relacao com (o )?dinheiro)\b/.test(t);
  if (!subject) return false;
  if (/\b(cria\w*|criar|registr\w+|anot\w+|lanc\w+|quero (ter|criar|comecar)|comecar (um|o) habito)\b/.test(t)) return false;
  return /\b(como (estao|esta|anda|andam|vai|vao|ficou|ficaram|foi|foram|evolu\w+|mud\w+)|melhor\w*|pior\w*|evolu\w+|mudou|mudaram|progred\w+|progresso|avanc\w+|regred\w+)\b/.test(t);
}

export function classifyCapability(
  text: string,
  parsed: ParsedIntent,
  semantic: SemanticQuery | null,
): CapabilityDecision {
  const t = normalize(text);

  // Estado operacional do canal: não delegar ao modelo, porque histórico de
  // falhas antigas não representa a capacidade atual. Se esta mensagem chegou
  // após uma nota transcrita, a própria entrada no pipeline é a prova.
  if (/\b(?:consegue|conseguindo|pode|podendo|da pra|ouve|ouvir|escuta|escutar|entende|entender|compreende|compreender)\b[^?]{0,45}\b(?:audio|voz|mensagem de voz|nota de voz)\b|\b(?:audio|voz|mensagem de voz|nota de voz)\b[^?]{0,45}\b(?:funciona|consegue|ouve|ouvir|escuta|escutar|entende|entender)\b/.test(t)) {
    return {
      name: "audio_status", execution: "deterministic", allowed_tools: [], required_tool: null,
      context: {}, clarification: "Sim — já estou ouvindo e transcrevendo seus áudios normalmente 🎧 Pode mandar o próximo.",
      reason: "runtime_audio_capability_status",
    };
  }

  // Lista de hábitos: direto do cadastro (nunca do histórico da conversa).
  if (isHabitListQuestion(t)) {
    return {
      name: "habits_list", execution: "deterministic",
      allowed_tools: ["list_habits"], required_tool: "list_habits",
      context: {}, reason: "canonical_habits_list",
    };
  }

  // Evolução dos hábitos: mesmo veredito determinístico da página Emocional.
  // Vem antes de desempenho/evolução financeira, que medem dinheiro, não hábito.
  if (isBehaviorEvolutionQuestion(t)) {
    return {
      name: "behavior_evolution", execution: "deterministic",
      allowed_tools: ["get_behavior_evolution"], required_tool: "get_behavior_evolution",
      context: {}, reason: "canonical_behavior_evolution",
    };
  }

  if (semantic?.intent === "weekday_pattern") {
    return {
      name: "weekday_pattern", execution: "deterministic",
      allowed_tools: ["get_weekday_spending_pattern"], required_tool: "get_weekday_spending_pattern",
      context: {}, tool_args: {
        interpretation: semantic.interpretation,
        weeks: semantic.period.value,
      }, reason: "semantic_weekday_pattern",
    };
  }

  const directWeekday = weekdayClarification(text);
  const literalDate = lastNamedWeekday(text);
  if (directWeekday || literalDate) {
    return {
      name: "weekday_literal", execution: "deterministic",
      allowed_tools: ["get_spending_for_date"], required_tool: literalDate ? "get_spending_for_date" : null,
      context: {}, tool_args: literalDate ? { date: literalDate } : undefined,
      clarification: directWeekday ?? undefined,
      reason: directWeekday ? "weekday_scope_ambiguous" : "weekday_literal_date",
    };
  }

  if (/\b(dividir|divisao|racha|ratear|role)\b/.test(t)) {
    return {
      name: "split_expense", execution: "llm_scoped", allowed_tools: GROUPS.split,
      required_tool: null, context: { accounts: true, cards: true }, reason: "guided_split_expense",
    };
  }

  // Resultado das metas num mês fechado: direto do fechamento (economia, cumpridas, por categoria).
  const goalMonth = goalClosedMonthFromText(t);
  if (goalMonth) {
    return {
      name: "goal_month_result", execution: "deterministic",
      allowed_tools: ["get_goal_month_result"], required_tool: "get_goal_month_result",
      context: {}, tool_args: { month: goalMonth }, reason: "canonical_goal_month_result",
    };
  }

  // ESTRATÉGIA DE META — pedido de direção ("como chego", "o que faço para",
  // "me ajuda a bater a meta") vai para o motor de plano, não para conversa.
  if (/\bmetas?\b/.test(t)
    && /\b(como (?:faco|fazer|chego|chegar|consigo|conseguir|atinjo|atingir|bater|alcanco|alcancar)|o que (?:faco|fazer|preciso|devo)|plano|estrategia|dicas?|me ajuda|ajuda a|caminho|passos?|quanto (?:preciso|devo|tenho que) (?:guardar|separar|economizar))\b/.test(t)) {
    return {
      name: "goal_strategy", execution: "deterministic", allowed_tools: ["get_goal_strategy", "get_goals_overview"],
      required_tool: "get_goal_strategy", context: {}, reason: "canonical_goal_strategy",
    };
  }

  // "como está minhas metas" (concordância informal, 15/12/2026) caía no modelo livre, que leu
  // "100% de atingimento" no meio do mês. Verbo no singular só vale com "metas" no plural.
  if (/\b(?:quais|liste|mostre|mostrar|mostra|resuma|resumir|como (?:estao|vao|andam))\b.{0,40}\bmetas?\b|\bcomo (?:esta|anda|vai)\b.{0,25}\bmetas\b|\bmetas?\b.{0,35}\b(?:cadastradas|minhas|progresso|atingimento|andamento)\b/.test(t)) {
    return {
      name: "goals_overview", execution: "deterministic", allowed_tools: ["get_goals_overview"],
      required_tool: "get_goals_overview", context: {}, reason: "canonical_goals_overview",
    };
  }


  // CONSULTORIA — o Nino como consultor, não só assistente. Decisão de
  // afordabilidade/parcelamento e plano de redução vêm de motor determinístico.
  const advisorIntent = classifyAdvisorIntent(text);
  if (advisorIntent) {
    const amount = extractAmount(text);
    const installments = installmentsFromText(text);
    if (advisorIntent === "affordability" && amount) {
      return {
        name: "advisor_consult", execution: "deterministic", allowed_tools: GROUPS.advisor,
        required_tool: "plan_installment_decision",
        context: { metrics: true, categoryGoals: true, accounts: true, cards: true },
        tool_args: { amount, installments: installments ?? 1 },
        reason: "advisor_installment_decision",
      };
    }
    if (advisorIntent === "affordability") {
      return {
        name: "advisor_consult", execution: "deterministic", allowed_tools: GROUPS.advisor,
        required_tool: null, context: { metrics: true },
        clarification: "Qual valor você está pensando e em quantas vezes? Com isso eu te digo se cabe no seu mês.",
        reason: "advisor_missing_amount",
      };
    }
    // Redução e trade-off: economia real primeiro; se houver valor citado, a
    // decisão parcelada entra na mesma resposta.
    return {
      name: "advisor_consult", execution: "llm_scoped", allowed_tools: GROUPS.advisor,
      required_tool: "find_savings_opportunities",
      context: { metrics: true, categoryGoals: true },
      tool_args: amount ? { days: 90 } : { days: 90 },
      reason: advisorIntent === "tradeoff" ? "advisor_tradeoff" : "advisor_reduction_plan",
    };
  }

  if (/\b(posso gastar|antes de gastar|antes de comprar|se eu .{0,18}(?:gastar|comprar|fizer? (?:um )?gasto)|caso eu .{0,18}(?:gaste|compre)|simul(?:ar|e|acao).*(?:gasto|compra)|impacto.*(?:compra|gasto))\b/.test(t)) {
    const args = beforeSpendingArgs(text);
    const clarification = !args?.amount
      ? args?.planned_date
        ? "Qual valor você quer simular?"
        : "Qual valor você quer simular e em qual data pretende gastar?"
      : !args.planned_date
        ? "Em qual data você pretende fazer esse gasto? Pode dizer hoje, amanhã, dia 15 ou uma data completa."
        : undefined;
    return {
      name: "before_spending", execution: "deterministic",
      allowed_tools: ["run_before_spending", "list_categories", "list_credit_cards", "list_accounts"],
      required_tool: clarification ? null : "run_before_spending",
      context: { metrics: true, categoryGoals: true, accounts: true, cards: true },
      tool_args: args, clarification,
      reason: !args ? "simulation_missing_amount" : clarification ? "simulation_missing_date" : "canonical_spending_simulation",
    };
  }

  // Distribuição de categoria por estabelecimento é determinística: total real
  // da categoria + share por estabelecimento calculados no motor.
  // Cobre também "em quais locais/lugares gastei", "onde gastei nessa categoria"
  // e referências anafóricas ("naquela categoria", "nessa categoria").
  if (/\b(distribuicao|distribuido|composicao|quebra|detalhamento|abertura)\b.{0,40}\b(categoria|gasto|gastos|alimentacao|transporte|mercado|lazer|saude|assinatura)/.test(t)
    || /\b(quais|que|quantos)\s+(?:sao\s+)?(?:os\s+|as\s+)?(estabelecimentos?|locais|lugares|comercios?|lojas?|restaurantes?|apps?|aplicativos?|servicos?)\b/.test(t)
    || /\b(estabelecimentos?|locais|lugares|comercios?)\b.{0,30}\b(gast|consum|us)\w*/.test(t)
    || /\bonde\s+(?:mais\s+)?(?:eu\s+)?(?:mais\s+)?gast\w+/.test(t)
    || /\bgast\w+\s+(?:mais\s+)?onde\b/.test(t)
    || /\b(nessa|naquela|dessa|daquela|nesta|desta|na mesma)\s+categoria\b/.test(t)) {
    return {
      name: "merchant_distribution", execution: "deterministic",
      allowed_tools: ["merchant_distribution", "analyze_merchants", "list_categories"],
      required_tool: "merchant_distribution", context: {},
      tool_args: categoryArgsFromText(text), reason: "canonical_merchant_distribution",
    };
  }


  // Gráfico só quando o usuário pede visual explicitamente. "Evolução" e
  // "tendência" sozinhas são ANÁLISE TEXTUAL (`nino_brain.v2`).
  if (/\b(grafico|graficos|visualizacao|chart|em linha|em linhas|em barras|em pizza|em donut)\b/.test(t)) {
    return {
      name: "visualization", execution: "llm_scoped", allowed_tools: GROUPS.visualization,
      required_tool: "generate_chart_artifact", context: {}, reason: "artifact_requested",
    };
  }

  // "Passar relatório do mês" é PEDIDO DE LEITURA, nunca lançamento.
  // Guardrail: perguntas dimensionadas ("quais categorias/estabelecimentos/cartões
  // eu mais gastei") NUNCA podem ser degradadas para snapshot do mês atual. Esse
  // foi o incidente real de 17/09/2026.
  const dimensionedSpendRead =
    /\b(categorias?|estabelecimentos?|lojas?|comercios?|cartoes?|contas?)\b.{0,70}\b(mais|maiores?|ranking|top|gast\w*|pes\w*)\b/.test(t)
    || /\b(quais?|onde|qual)\b.{0,40}\b(categorias?|estabelecimentos?|lojas?|comercios?|cartoes?|contas?)\b/.test(t);
  if (!dimensionedSpendRead && /\b(relatorio|relatorios|resumo (do|de|desse|deste) (mes|periodo|ano|semana)|fechamento do mes|balanco do mes|extrato do mes|me (passa|manda|mostra) (o )?(resumo|relatorio)|como (foi|esta) (o )?(mes|agosto|setembro|outubro|novembro|dezembro|janeiro|fevereiro|marco|abril|maio|junho|julho))\b/.test(t)) {
    return {
      name: "month_report", execution: "deterministic",
      allowed_tools: ["get_financial_snapshot", "analyze_spending", "compare_financial_metric"],
      required_tool: "get_financial_snapshot", context: { metrics: true },
      reason: "canonical_month_report",
    };
  }

  // Avaliação GLOBAL ("estou melhorando ou piorando?", "como está minha vida
  // financeira?") não pode sair de um único destaque: vai para a avaliação
  // holística, que compõe caixa, tendência, sobra, dívidas, patrimônio e
  // cobertura dos dados (`holistic_assessment.v1`).
  if (/\b(estou melhorando ou piorando|melhorando ou piorando|minha (vida|saude) financeira|saude financeira|diagnostico (geral|financeiro)|avaliacao geral|panorama geral|balanco geral|no geral (eu )?estou|visao geral (da|das) (minha|minhas) financas|como (estao|esta) (as )?minhas financas)\b/.test(t)) {
    return {
      name: "holistic_assessment", execution: "deterministic",
      allowed_tools: ["assess_financial_health", "assess_financial_performance", "get_financial_snapshot"],
      required_tool: "assess_financial_health", context: { metrics: true },
      reason: "canonical_holistic_assessment",
    };
  }

  // "Como estou?" / "melhorei?" é RESPOSTA EXECUTIVA: precisa separar melhora
  // real de efeito calendário. Vem antes de evolução/comparação.
  if (/\b(como (eu )?estou|como (eu )?vou|estou melhorando|melhorei|estou indo bem|minha performance|performance financeira|meu desempenho|desempenho financeiro|como (foi|esta|anda) (o )?meu (mes|desempenho)|resumo do meu desempenho|estou pior|piorei|estou evoluindo financeiramente)\b/.test(t)) {
    return {
      name: "financial_performance", execution: "deterministic",
      allowed_tools: ["assess_financial_performance", "compare_financial_metric", "get_financial_snapshot"],
      required_tool: "assess_financial_performance", context: { metrics: true },
      reason: "canonical_financial_performance",
    };
  }


  // Comparação explícita entre períodos passa pelo motor canônico, que deixa o
  // recorte visível (mês corrente x mesmo trecho do mês anterior, etc.).
  if (/\b(comparad[oa]|comparando|comparacao|versus|\bvs\b|(mais|menos) que (o )?(mes|semana|ano) passad[oa]|(que|do) mes passado|(que|da) semana passada|mesmo periodo)\b/.test(t)) {
    return {
      name: "financial_comparison", execution: "deterministic",
      allowed_tools: ["compare_financial_metric", "assess_financial_performance", "analyze_spending"],
      required_tool: "compare_financial_metric", context: { metrics: true },
      reason: "canonical_financial_comparison",
    };
  }

  // "O que eu faço agora?" deixa de ser opinião aberta do modelo. O Nino
  // calcula uma próxima ação única, explicável e coerente com o estágio real.
  if (
    /\b(qual (e )?o meu proximo passo financeiro|o que (eu )?devo fazer agora (com|pelo|pro) (meu )?dinheiro|por onde (eu )?comeco (financeiramente|a organizar minha vida financeira)|como (eu )?comeco a construir patrimonio|qual (e )?a melhor coisa que (eu )?posso fazer agora (financeiramente|com meu dinheiro)|o que mais mudaria minha vida financeira agora)\b/.test(t)
    || /\bproxima melhor acao\b.*\b(financeir|dinheiro|patrimonio|meta)\w*/.test(t)
  ) {
    return {
      name: "next_best_action", execution: "deterministic",
      allowed_tools: ["get_next_best_action"],
      required_tool: "get_next_best_action", context: { metrics: true },
      reason: "canonical_behavior_wealth_next_best_action",
    };
  }

  // Compromisso: assumir, acompanhar e pausar têm rota determinística própria.
  if (/\b(quero seguir esse proximo passo|vou seguir essa recomendacao|quero assumir esse compromisso|acompanhe esse plano|vamos acompanhar esse proximo passo)\b/.test(t)) {
    return {
      name: "change_commitment", execution: "deterministic",
      allowed_tools: ["commit_latest_change_action"],
      required_tool: "commit_latest_change_action", context: { metrics: true },
      reason: "canonical_change_commitment",
    };
  }

  if (/\b(como estou indo com o que combinamos|como esta meu compromisso|meu compromisso com o nino|estou avancando no que combinamos|acompanha meu progresso)\b/.test(t)) {
    return {
      name: "change_progress", execution: "deterministic",
      allowed_tools: ["get_change_commitment_status"],
      required_tool: "get_change_commitment_status", context: { metrics: true },
      reason: "canonical_change_progress",
    };
  }

  if (/\b(pausa esse acompanhamento|pare de acompanhar esse compromisso|nao quero mais acompanhar esse plano)\b/.test(t)) {
    return {
      name: "change_pause", execution: "deterministic",
      allowed_tools: ["pause_change_commitment"],
      required_tool: "pause_change_commitment", context: {},
      reason: "canonical_change_pause",
    };
  }


  // Trajetória de vários meses e patrimônio contrafactual têm motor próprio:
  // não podem cair na evolução de 30/90/180 dias nem em estimativa da LLM.
  if (/\b(poderia ter (guardado|acumulado|investido)|quanto (eu )?perdi gastando|quanto consigo (guardar|poupar)|patrimonio (possivel|potencial)|se eu tivesse (guardado|economizado))\b/.test(t)) {
    return {
      name: "wealth_opportunity", execution: "deterministic",
      allowed_tools: ["analyze_wealth_opportunity", "analyze_longitudinal_trajectory", "get_net_worth"],
      required_tool: "analyze_wealth_opportunity", context: { metrics: true },
      reason: "canonical_wealth_opportunity",
    };
  }

  // "monte um plano para eu chegar a X" tem fluxo composto determinístico.
  if (/\b(monte?|montar|faz|fazer|cria[r]?|elabora[r]?) (um )?plano\b|\bplano (para|pra) (eu )?(chegar|juntar|alcancar|ter)\b|\bcomo (eu )?(chego|fa[cç]o para chegar|junto) (a|em|nos?) r?\$?\s?\d/.test(t)) {
    return {
      name: "financial_plan", execution: "deterministic",
      allowed_tools: ["build_financial_plan", "analyze_wealth_opportunity", "analyze_longitudinal_trajectory", "get_goal_strategy"],
      required_tool: "build_financial_plan", context: { metrics: true },
      reason: "canonical_financial_plan",
    };
  }

  if (/\b(ultimos? (6|8|9|10|11|12|18|24) meses|desde (janeiro|o come[cç]o|o inicio) do ano|ao longo (do ano|dos meses)|minha trajetoria|historico longo|virada|quando (eu )?comecei a (piorar|melhorar))\b/.test(t)) {
    return {
      name: "longitudinal_trajectory", execution: "deterministic",
      allowed_tools: ["analyze_longitudinal_trajectory", "analyze_financial_evolution", "compare_financial_metric"],
      required_tool: "analyze_longitudinal_trajectory", context: { metrics: true },
      reason: "canonical_longitudinal_trajectory",
    };
  }

  if (/\b(evolucao|evoluindo|tendencia|dia a dia|por dia|diariamente|ritmo dos? gastos?|estou reduzindo|andando de lado)\b/.test(t)) {
    return {
      name: "financial_evolution", execution: "deterministic",
      allowed_tools: ["analyze_financial_evolution", "explain_behavior_change", "spending_average_daily_trend", "compare_periods"],
      required_tool: "analyze_financial_evolution", context: { metrics: true },
      reason: "canonical_financial_evolution_textual",
    };
  }


  if (/\b(metas? conjunta|objetivo conjunto|ranking.*meta|contribuidores|participantes.*meta)\b/.test(t)) {
    return {
      name: "shared_goals", execution: "llm_scoped", allowed_tools: GROUPS.sharedGoals,
      required_tool: null, context: {}, reason: "shared_goals_domain",
    };
  }

  if (/\b(editar|alterar|corrigir|excluir|apagar|deletar)\b.*\b(lancamento|transacao|gasto|receita|despesa)\b/.test(t)) {
    return {
      name: "transaction_management", execution: "llm_scoped", allowed_tools: GROUPS.transactionManagement,
      required_tool: "search_transactions", context: { accounts: true, cards: true }, reason: "transaction_crud",
    };
  }

  // `nino_language.v1` — correção natural do sentimento registrado:
  // "não foi atento, foi ansioso", "não era triste, era cansado".
  // Vem antes de tudo porque cita duas emoções e antes caía como pergunta nova,
  // repetindo o mesmo erro que a pessoa estava corrigindo.
  // GUARDA: "não foi X, foi Y" é padrão puramente sintático. "não foi mercado,
  // foi farmácia" é correção de LANÇAMENTO, não de humor. Só roteia para
  // check-in quando há evidência emocional real: um dos termos é emoção
  // conhecida (catálogo/sinônimo) ou a frase fala explicitamente de sentimento.
  const rawText = String(text ?? "");
  const emotionalFraming = /\b(me sent|sentindo|senti|sentimento|humor|emocional|emocao|animo|estado de espirito|check ?in)\b/.test(t);
  const rawCorrection = parseEmotionCorrection(rawText);
  const correctionIsEmotional = !!rawCorrection && (
    !!rawCorrection.option
    || !!resolveEmotionTerm(rawCorrection.fromTerm)
    || emotionalFraming
  );
  const emotionCorrection = correctionIsEmotional ? rawCorrection : null;
  const insistedCustom = /\b(e (?:apatia|saudade)|do meu jeito|registra (?:assim|do meu jeito)|e (?:isso|essa palavra) mesmo|pode registrar assim)\b/.test(t);
  if (emotionCorrection || (insistedCustom && candidateFeelingTerm(rawText))) {
    return {
      name: "emotional_checkin", execution: "deterministic",
      allowed_tools: ["log_emotional_checkin", "get_emotional_checkins"],
      required_tool: "log_emotional_checkin",
      tool_args: {
        emotion: emotionCorrection?.toTerm ?? candidateFeelingTerm(String(text ?? "")) ?? undefined,
        correction: true,
        register_custom: true,
      },
      context: {}, reason: "canonical_emotional_correction",
    };
  }

  // Emoção × gasto: pergunta de padrão, não de registro. Vem antes do check-in
  // porque "quando eu fico ansioso eu gasto mais?" também cita sentimento.
  const emotionWord = /\b(ansios\w+|ansiedade|estress\w+|cansad\w+|triste|tristeza|feliz|felicidade|animad\w+|tranquil\w+|calm\w+|impulsiv\w+|frustrad\w+|culpad\w+|culpa|preocupad\w+|emocao|emocoes|emocional|humor|sentimento|sentindo)\b/.test(t);
  const spendWord = /\b(gast\w+|compr\w+|despesa|despesas|consumo|dinheiro|cartao|fatura|orcamento)\b/.test(t);
  const patternWord = /\b(padrao|padroes|relacao|relaciona\w*|influenc\w+|associa\w+|correlac\w+|tem a ver|liga\w+ com|acontece|costum\w+|antes de|depois de|quando)\b/.test(t);
  if (
    (emotionWord && spendWord && patternWord)
    || /\b(o que (?:costuma )?acontece\w* antes de (?:eu )?gastar)\b/.test(t)
    || /\b(emocao|emocoes|humor|sentimento)\b.*\b(gast\w+|dinheiro)\b.*\b(padrao|influenc\w+|relacao|associa\w+)\b/.test(t)
  ) {
    return {
      name: "emotion_finance", execution: "deterministic",
      allowed_tools: ["get_emotion_finance_patterns", "get_emotional_checkins"],
      required_tool: "get_emotion_finance_patterns", context: {},
      reason: "canonical_emotion_finance",
    };
  }

  // Check-in emocional: "hoje fui ansioso", "registra que estou tranquilo".

  // Não captura frases financeiras ("preocupado com a fatura"), que seguem
  // para as rotas de dívida/caixa.
  const financialWord = /\b(divida|fatura|cartao|saldo|meta|gasto|gastei|comprei|receita|salario|parcela|conta)\b/.test(t);
  const emotionalAsk = /\b(check ?in|checkin|humor|emocao|emocional|sentimento|me sinto|me senti|sentindo|estou|to|hoje fui|fui)\b/.test(t)
    && !financialWord;
  // Resposta curta ao lembrete de humor ("cansado", "atento", "😌", "nota 4")
  // também é check-in: sem isso ela caía numa rota financeira.
  const shortAnswer = String(text ?? "").trim().split(/\s+/).length <= 4 && !financialWord;
  const emotionInText = parseEmotionFromText(String(text ?? "")) ?? parseEmotionFromText(t);
  if ((emotionalAsk && emotionInText)
    || (shortAnswer && emotionInText)
    || /\b(registr\w+|anot\w+|marc\w+)\b.*\b(humor|emocao|emocional|sentimento|check ?in)\b/.test(t)) {
    return {
      name: "emotional_checkin", execution: "deterministic",
      allowed_tools: ["log_emotional_checkin", "get_emotional_checkins"],
      required_tool: "log_emotional_checkin", context: {},
      reason: "canonical_emotional_checkin",
    };
  }


  if (/\b(como (?:eu )?estive|meu humor|meus sentimentos|historico emocional|registros emocionais)\b/.test(t)) {
    return {
      name: "emotional_checkin", execution: "deterministic",
      allowed_tools: ["get_emotional_checkins", "log_emotional_checkin"],
      required_tool: "get_emotional_checkins", context: {},
      reason: "canonical_emotional_history",
    };
  }

  if (/\b(divida|dividas|parcela|parcelas|emprestimo|financiamento|consignado|atrasad|em atraso|vencid|vencimento)\b/.test(t)) {
    return {
      name: "debt_status", execution: "deterministic", allowed_tools: GROUPS.debts,
      required_tool: "get_debt_status", context: {}, reason: "canonical_debt_status",
    };
  }

  if (/\b(escapando|escapa|vazando|vazamento|sangrando|assinatura|assinaturas|recorrente|recorrencias|economizar|economia|cortar gasto|fixo|fixos|variavel|variaveis|custo de vida|anomalia|fora do normal|fora do padrao|estabelecimento|onde gasto|com quem gasto)\b/.test(t)) {
    return {
      name: "money_leaks", execution: "llm_scoped", allowed_tools: GROUPS.leaks,
      required_tool: null, context: { metrics: true }, reason: "deterministic_engines_money_leaks",
    };
  }

  // Previsão/fechamento do mês tem UMA tool canônica. Sem rota obrigatória o
  // modelo improvisava e, quando a tool falhava, virava desculpa genérica.
  if (/\b(previsao|previsoes|prever|projecao|projetar|vou fechar|fecho o mes|fechar o mes|fechamento do mes|fim do mes|final do mes|termina o mes|quanto vou gastar (?:no|neste|esse|este) mes)\b/.test(t)) {
    return {
      name: "forecast_month_close", execution: "deterministic",
      allowed_tools: ["forecast_month_close", "get_financial_snapshot"],
      required_tool: "forecast_month_close", context: { metrics: true },
      reason: "canonical_month_close_forecast",
    };
  }

  if (/\b(compare|comparar|comparacao|previsao|projecao|fechamento|por que|porque|mudou|aumentou|diminuiu|onde gasto mais)\b/.test(t)) {
    return {
      name: "financial_analysis", execution: "llm_scoped", allowed_tools: GROUPS.analysisCore,
      required_tool: null, context: { metrics: true }, reason: "financial_analysis_scoped",
    };
  }


  if (/\b(insight|dica|orientacao|sugestao|o que a ia acha|o que o nino acha)\b/.test(t)) {
    return {
      name: "insights", execution: "llm_scoped",
      allowed_tools: ["get_daily_insights", "get_spending_highlights", "get_financial_snapshot"],
      required_tool: "get_daily_insights", context: { metrics: true }, reason: "current_insights",
    };
  }

  if (parsed.kind === "query" && parsed.topic === "recent") {
    return {
      name: "recent_transactions", execution: "deterministic", allowed_tools: ["list_recent_transactions"],
      required_tool: "list_recent_transactions", context: {}, tool_args: { limit: 5 }, reason: "recent_transactions",
    };
  }

  if (parsed.kind === "query" && parsed.topic === "summary" || /\b(como estou|quanto sobra|disponivel hoje|ritmo|fechamento do mes)\b/.test(t)) {
    return {
      name: "financial_snapshot", execution: "deterministic", allowed_tools: ["get_financial_snapshot"],
      required_tool: "get_financial_snapshot", context: {}, reason: "canonical_financial_snapshot",
    };
  }

  if (["transaction", "transfer", "goal_contribution", "goal"].includes(parsed.kind) && allowsEntryDraft(text)) {
    return {
      name: "transaction_entry", execution: "llm_scoped", allowed_tools: GROUPS.transactionEntry,
      // Registro com valor identificado NÃO pode terminar em prosa: ou sai um
      // rascunho real (salvo na base) ou uma pergunta pelo dado que falta.
      required_tool: parsed.kind === "transaction" ? "create_transaction_draft" : null,
      context: { accounts: true, cards: true }, reason: `parsed_${parsed.kind}`,
    };
  }


  // Pedido explícito de registro sem valor legível: mantém o turno na rota de
  // lançamento (para perguntar o que falta) em vez de cair no assistente geral.
  if (hasEntryIntent(text)) {
    return {
      name: "transaction_entry", execution: "llm_scoped", allowed_tools: GROUPS.transactionEntry,
      required_tool: null, context: { accounts: true, cards: true }, reason: "entry_intent_incomplete",
    };
  }

  // `nino_intent.v1` — antes de entregar o turno ao assistente geral, tenta
  // resolver a intenção de LEITURA por significado (não por frase enumerada).
  // Resolvido = motor canônico responde sem modelo; não resolvido = cobertura
  // faltando, registrada na telemetria de rota.
  const read = resolveReadIntent(text);
  if (read) {
    return {
      name: read.name, execution: "deterministic", allowed_tools: read.allowed_tools,
      required_tool: read.required_tool, context: { summary: true, metrics: true },
      reason: `intent_resolved_${read.name}_${read.score}`,
    };
  }

  return {
    name: "general", execution: "llm_scoped", allowed_tools: GROUPS.general,
    required_tool: null, context: { summary: true, metrics: true },
    reason: "general_unresolved_intent",
  };

}

/**
 * Retoma apenas uma simulação determinística que ficou aguardando um slot.
 * Não concatena conversa geral: a mensagem atual precisa parecer uma resposta
 * de data/meio de pagamento, e o turno imediatamente anterior precisa ter sido
 * uma simulação incompleta. Assim "amanhã" completa o cálculo sem entregar o
 * controle do contexto à LLM nem ressuscitar assuntos antigos.
 */
export function resumeDeterministicCapability(
  text: string,
  parsed: ParsedIntent,
  previousUserText?: string | null,
): CapabilityDecision | null {
  if (!previousUserText) return null;
  const slot = normalize(text);

  // LANÇAMENTO — resposta curta de slot ("Alimentação", "no crédito", "ontem")
  // depois de um pedido de registro retoma o MESMO lançamento com ferramenta
  // obrigatória, para o rascunho ser salvo de verdade.
  if (hasEntryIntent(previousUserText) && slot.split(" ").length <= 5 && !/\?$/.test(slot)) {
    const previousEntry = classifyCapability(previousUserText, parsed, null);
    if (previousEntry.name === "transaction_entry") {
      return {
        ...previousEntry,
        required_tool: "create_transaction_draft",
        reason: "transaction_entry_slot_resumed",
      };
    }
  }

  const looksLikeSlot = /\b(hoje|amanha|depois de amanha|dia\s+\d{1,2}|\d{1,2}\/\d{1,2}|20\d{2}-\d{2}-\d{2}|pix|dinheiro|debito|conta|cartao|credito|\d{1,2}\s*x)\b/.test(slot)
    || /^\s*(?:r\$\s*)?\d[\d.]*?(?:,\d{1,2})?\s*$/i.test(text);
  if (!looksLikeSlot) return null;
  const previous = classifyCapability(previousUserText, parsed, null);

  // CONSULTORIA — "e se fosse em 12x?" reaproveita valor e intenção do turno
  // anterior em vez de reabrir a coleta.
  if (previous.name === "advisor_consult") {
    const combined = classifyCapability(`${previousUserText} ${text}`, parsed, null);
    if (combined.name === "advisor_consult" && !combined.clarification && combined.required_tool) {
      const installments = installmentsFromText(text)
        ?? (combined.tool_args as any)?.installments
        ?? (previous.tool_args as any)?.installments;
      const amount = (combined.tool_args as any)?.amount ?? (previous.tool_args as any)?.amount;
      return {
        ...combined,
        tool_args: amount
          ? { ...(combined.tool_args ?? {}), amount, installments: installments ?? 1 }
          : combined.tool_args,
        reason: "advisor_consult_resumed",
      };
    }
    return null;
  }

  if (previous.name !== "before_spending" || !previous.clarification) return null;
  const currentArgs = beforeSpendingArgs(text) ?? {};
  const mergedArgs = { ...(previous.tool_args ?? {}), ...currentArgs } as Record<string, unknown>;
  if (!mergedArgs.amount || !mergedArgs.planned_date) return null;
  return {
    ...previous,
    required_tool: "run_before_spending",
    tool_args: mergedArgs,
    clarification: undefined,
    reason: "canonical_spending_simulation_resumed",
  };
}

export function capabilityPrompt(decision: CapabilityDecision): string {
  return [
    `[CAPACIDADE DO TURNO: ${decision.name}]`,
    `Motivo do roteamento: ${decision.reason}.`,
    `Ferramentas permitidas: ${decision.allowed_tools.join(", ") || "nenhuma"}.`,
    decision.required_tool
      ? `A resposta factual deve usar obrigatoriamente ${decision.required_tool}; não responda com memória ou estimativa própria.`
      : "Use apenas as ferramentas permitidas e nunca invente dados ausentes.",
  ].join("\n");
}
