// DialogueState (`nino_dialogue_state.v1`)
//
// Estado estruturado da conversa, resolvido ANTES do roteamento. O contexto deixa
// de ser frase e vira dado:
//   - active_goal: a meta de que a conversa está tratando (com id quando existe);
//   - pending_offer: a oferta do Nino como AÇÃO pronta para rodar (tipo + meta);
//   - pending_question: o pedido incompleto que o Nino perguntou (falta a meta);
//   - last_intent: a última intenção atendida (para "e para alimentação?").
//
// Um "sim" roda a oferta; uma palavra que é nome de meta preenche a pergunta;
// "essa meta" aponta para a meta ativa; "e para X?" troca a meta mantendo a
// intenção. Sem meta conhecida, o Nino PERGUNTA qual meta, nunca escolhe uma
// sozinho (incidente de 15/12/2026: "Faça isso" → "qual meta?" → "Alimentação"
// → resposta sobre Dízimo).
//
// Fica dentro da memória da conversa que já existe (sem tabela nova). Verdade
// financeira nunca é guardada aqui: só nomes e ids de metas da própria pessoa.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { isAffirmativeAnswer } from "./ContinuationContract.ts";
import { foldGoalName, goalNameMatches } from "./GoalNameMatch.ts";
import { isGoalNextStepOffer } from "./GoalReference.ts";
import type { ConversationTurnContract } from "./ConversationTurnContract.ts";

export const DIALOGUE_STATE_VERSION = "nino_dialogue_state.v1" as const;
/** Oferta e pergunta valem por 30 minutos: depois disso, "sim" solto não reabre nada. */
export const DIALOGUE_PENDING_TTL_MS = 30 * 60 * 1000;
/** A meta ativa vale por 60 minutos sem ser citada de novo. */
export const DIALOGUE_ACTIVE_TTL_MS = 60 * 60 * 1000;

export type DialogueGoal = {
  id: string | null;
  name: string;
  kind: "savings" | "spending" | null;
};

export type DialogueActionKind = "goal_next_step";

export type DialogueAction = {
  kind: DialogueActionKind;
  goal: DialogueGoal | null;
};

export type DialogueState = {
  version: typeof DIALOGUE_STATE_VERSION;
  active_goal: (DialogueGoal & { at: string }) | null;
  pending_offer: { action: DialogueAction; offered_at: string } | null;
  pending_question: { action: DialogueAction; slot: "goal"; options: string[]; asked_at: string } | null;
  last_intent: { kind: DialogueActionKind; goal: string | null; at: string } | null;
  updated_at: string;
};

export type DialogueResolution =
  | { type: "none"; reason: string }
  | {
    type: "execute";
    action: DialogueAction & { goal: DialogueGoal };
    source: "offer_accepted" | "slot_filled" | "goal_switch" | "goal_reference" | "goal_named";
  }
  | { type: "ask_goal"; action: DialogueAction; options: string[]; source: "offer_accepted" | "goal_reference" }
  | { type: "decline"; reason: "offer_declined" };

export function emptyDialogueState(now: Date = new Date()): DialogueState {
  return {
    version: DIALOGUE_STATE_VERSION,
    active_goal: null,
    pending_offer: null,
    pending_question: null,
    last_intent: null,
    updated_at: now.toISOString(),
  };
}

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function isGoal(value: unknown): value is DialogueGoal {
  const goal = value as DialogueGoal | null;
  return !!goal && typeof goal === "object" && clean(goal.name).length > 0;
}

function isAction(value: unknown): value is DialogueAction {
  const action = value as DialogueAction | null;
  return !!action && action.kind === "goal_next_step" && (action.goal === null || isGoal(action.goal));
}

function fresh(at: unknown, ttl: number, now: Date): boolean {
  const ms = Date.parse(String(at ?? ""));
  return Number.isFinite(ms) && now.getTime() - ms >= 0 && now.getTime() - ms <= ttl;
}

/** Lê o estado guardado, descartando o que venceu ou veio fora do formato. */
export function normalizeDialogueState(value: unknown, now: Date = new Date()): DialogueState {
  const raw = (value ?? {}) as Partial<DialogueState>;
  if (raw.version !== DIALOGUE_STATE_VERSION) return emptyDialogueState(now);
  const active = raw.active_goal && isGoal(raw.active_goal) && fresh(raw.active_goal.at, DIALOGUE_ACTIVE_TTL_MS, now)
    ? raw.active_goal
    : null;
  const offer = raw.pending_offer && isAction(raw.pending_offer.action)
      && fresh(raw.pending_offer.offered_at, DIALOGUE_PENDING_TTL_MS, now)
    ? raw.pending_offer
    : null;
  const question = raw.pending_question && isAction(raw.pending_question.action)
      && raw.pending_question.slot === "goal"
      && fresh(raw.pending_question.asked_at, DIALOGUE_PENDING_TTL_MS, now)
    ? { ...raw.pending_question, options: (raw.pending_question.options ?? []).map(clean).filter(Boolean).slice(0, 8) }
    : null;
  const last = raw.last_intent && raw.last_intent.kind === "goal_next_step"
      && fresh(raw.last_intent.at, DIALOGUE_ACTIVE_TTL_MS, now)
    ? raw.last_intent
    : null;
  return {
    version: DIALOGUE_STATE_VERSION,
    active_goal: active,
    pending_offer: offer,
    pending_question: question,
    last_intent: last,
    updated_at: String(raw.updated_at ?? now.toISOString()),
  };
}

function tokens(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Metas da pessoa cujo nome aparece no texto (casamento pelo nome inteiro da meta). */
export function goalsNamedIn(text: string, catalog: DialogueGoal[]): DialogueGoal[] {
  const folded = ` ${foldGoalName(text)} `;
  if (!folded.trim()) return [];
  const hits = catalog.filter((goal) => {
    const name = foldGoalName(goal.name);
    return !!name && folded.includes(` ${name} `);
  });
  // "Alimentação fora" e "Alimentação": fica o nome mais longo que casou.
  return hits.filter((goal) =>
    !hits.some((other) => other !== goal && foldGoalName(other.name).length > foldGoalName(goal.name).length
      && foldGoalName(other.name).includes(foldGoalName(goal.name)))
  );
}

/** Resposta curta que é o nome de uma meta ("Alimentação", "a de lazer", "meta de mercado"). */
export function goalAnswer(text: string, catalog: DialogueGoal[], options: string[] = []): DialogueGoal | null {
  const words = tokens(text);
  if (!words.length || words.length > 6) return null;
  const named = goalsNamedIn(text, catalog);
  if (named.length === 1) return named[0];
  if (named.length > 1) return null;
  // Variação curta do nome ("alimentacao" sem acento já cai acima; aqui "aliment").
  const loose = catalog.filter((goal) => goalNameMatches(goal.name, text));
  const restricted = options.length
    ? loose.filter((goal) => options.some((option) => goalNameMatches(option, goal.name)))
    : loose;
  return restricted.length === 1 ? restricted[0] : null;
}

const NEGATIVE_RX = /^(?:n[aã]o|nao|agora n[aã]o|depois|deixa|deixa pra l[aá]|n[aã]o precisa|n[aã]o quero|nem)(?:[\s,.!]|$)/i;

const NEXT_STEP_RX = /\b(?:proximo passo|o que (?:eu )?(?:faco|devo fazer)|como (?:eu )?(?:chego|bato|alcanco|atinjo)|estrategia|plano)\b/;
const GOAL_REFERENCE_RX = /\b(?:ess[ae]|dess[ae]|ness[ae]|a|da|na)\s+meta\b|\bdela\b|\bnela\b|\b(?:pra|para|pela|com)\s+ela\b/;
const GOAL_WORD_RX = /\bmetas?\b/;
const PLAIN_NEXT_STEP_RX = /\b(?:proximo passo|o que (?:eu )?(?:faco|devo fazer))\b/;

/**
 * O pedido (já normalizado pelo intérprete, sem erros de digitação) é de próximo passo, e não
 * uma escolha entre opções. Usado quando o intérprete classifica "próximo passo da meta X" como decisão.
 */
export function asksPlainNextStep(text: string): boolean {
  return PLAIN_NEXT_STEP_RX.test(tokens(text).join(" "));
}
const ACCEPT_WORD_RX = /\b(?:sim|quero|pode(?: ser| fazer)?|bora|claro|manda|faz|faca|fechou|beleza)\b/;
const SWITCH_RX = /^e\s+(?:(?:para|pra|pro|a|o|da|do|na|no|com)\s+)?/;

/**
 * Decide, só com o estado e as metas da pessoa, se a mensagem completa algo
 * aberto. Devolve "none" sempre que não for claro: aí o entendimento normal segue.
 */
export function resolveDialogueTurn(args: {
  text: string;
  state: DialogueState;
  catalog: DialogueGoal[];
  hasPendingWrite: boolean;
}): DialogueResolution {
  const text = clean(args.text);
  if (!text) return { type: "none", reason: "empty" };
  // Lançamento ou edição esperando "sim": essa confirmação tem precedência.
  if (args.hasPendingWrite) return { type: "none", reason: "pending_write_precedence" };
  const { state, catalog } = args;
  const words = tokens(text);
  const folded = words.join(" ");

  // 1. Pergunta do Nino esperando a meta: uma palavra que é meta preenche o campo.
  if (state.pending_question) {
    const goal = goalAnswer(text, catalog, state.pending_question.options);
    if (goal) {
      return { type: "execute", action: { ...state.pending_question.action, goal }, source: "slot_filled" };
    }
  }

  // 2. Oferta do Nino: "sim"/"faça isso" roda a ação guardada.
  if (state.pending_offer) {
    if (NEGATIVE_RX.test(text) && words.length <= 4) return { type: "decline", reason: "offer_declined" };
    if (isAffirmativeAnswer(text)) {
      const goal = state.pending_offer.action.goal ?? (state.active_goal ? stripAt(state.active_goal) : null);
      if (goal) return { type: "execute", action: { ...state.pending_offer.action, goal }, source: "offer_accepted" };
      return askOrSingle(state.pending_offer.action, catalog, "offer_accepted");
    }
  }

  // 2b. Oferta de próximo passo aberta e a pessoa pede o próximo passo sem citar outra
  // meta ("me dá um próximo passo pra ela"): é a mesma oferta, com outras palavras.
  if (
    state.pending_offer
    && state.pending_offer.action.kind === "goal_next_step"
    && NEXT_STEP_RX.test(folded)
    && goalsNamedIn(text, catalog).length === 0
  ) {
    const goal = state.pending_offer.action.goal ?? (state.active_goal ? stripAt(state.active_goal) : null);
    if (goal) return { type: "execute", action: { ...state.pending_offer.action, goal }, source: "offer_accepted" };
  }

  // 2c. Oferta de próximo passo aberta e um "sim" longo que diz UMA meta ("Oi, tudo bem? quero sim,
  // pra meta de mercado, se puder me explicar direitinho"): rodada de 16/12 (M06, prolixo) mandou
  // essa mensagem ao entendimento livre, que falhou. O "sim" escolhe a meta citada.
  if (
    state.pending_offer
    && state.pending_offer.action.kind === "goal_next_step"
    && ACCEPT_WORD_RX.test(folded)
    && !/\bnao\b/.test(folded)
  ) {
    const named = goalsNamedIn(text, catalog);
    if (named.length === 1) {
      return { type: "execute", action: { ...state.pending_offer.action, goal: named[0] }, source: "offer_accepted" };
    }
  }

  // 3. "E para alimentação?" logo depois de um próximo passo: mesma intenção, outra meta.
  if (state.last_intent && SWITCH_RX.test(folded) && words.length <= 7) {
    const named = goalsNamedIn(text, catalog);
    if (named.length === 1 && foldGoalName(named[0].name) !== foldGoalName(state.last_intent.goal ?? "")) {
      return { type: "execute", action: { kind: state.last_intent.kind, goal: named[0] }, source: "goal_switch" };
    }
  }

  // 4. "Qual o próximo passo dessa meta?": a referência aponta para a meta ativa.
  if (NEXT_STEP_RX.test(folded) && GOAL_REFERENCE_RX.test(folded) && goalsNamedIn(text, catalog).length === 0) {
    const action: DialogueAction = { kind: "goal_next_step", goal: null };
    if (state.active_goal) {
      return { type: "execute", action: { ...action, goal: stripAt(state.active_goal) }, source: "goal_reference" };
    }
    return askOrSingle(action, catalog, "goal_reference");
  }

  // 5. "Qual o próximo passo pra meta de lazer?": pedido de próximo passo que diz o nome
  // de UMA meta da pessoa. Não depende do entendimento livre, que às vezes não reconhece o
  // pedido em mensagens informais.
  if (NEXT_STEP_RX.test(folded) && GOAL_WORD_RX.test(folded)) {
    const named = goalsNamedIn(text, catalog);
    if (named.length === 1) {
      return { type: "execute", action: { kind: "goal_next_step", goal: named[0] }, source: "goal_named" };
    }
  }

  return { type: "none", reason: "no_open_item" };
}

/**
 * Meta de que o turno tratou quando o entendimento não marcou meta: a categoria do
 * turno quando ela é o teto de gasto de uma meta da pessoa ("como tá a meta de lazer"
 * lido como gasto em Lazer), ou a única meta que a mensagem cita junto da palavra "meta".
 */
export function turnGoalFallback(args: {
  focus_category?: string | null;
  text?: string | null;
  catalog: DialogueGoal[];
}): DialogueGoal | null {
  const category = foldGoalName(clean(args.focus_category));
  if (category) {
    const hits = args.catalog.filter((goal) => goal.kind === "spending" && foldGoalName(goal.name) === category);
    if (hits.length === 1) return hits[0];
  }
  const text = clean(args.text);
  if (text && GOAL_WORD_RX.test(tokens(text).join(" "))) {
    const named = goalsNamedIn(text, args.catalog);
    if (named.length === 1) return named[0];
  }
  return null;
}

function stripAt(goal: DialogueGoal & { at?: string }): DialogueGoal {
  return { id: goal.id ?? null, name: goal.name, kind: goal.kind ?? null };
}

function askOrSingle(
  action: DialogueAction,
  catalog: DialogueGoal[],
  source: "offer_accepted" | "goal_reference",
): DialogueResolution {
  if (catalog.length === 1) return { type: "execute", action: { ...action, goal: catalog[0] }, source };
  if (catalog.length === 0) return { type: "none", reason: "no_goals" };
  return { type: "ask_goal", action, options: catalog.map((goal) => goal.name).slice(0, 8), source };
}

/** Pergunta fixa de qual meta, com as metas reais da pessoa. */
export function askGoalQuestion(options: string[]): string {
  const list = options.slice(0, 8).map((name) => `• ${name}`).join("\n");
  return ["Para qual meta você quer o próximo passo?", "", list, "", "Responda com o nome da meta."].join("\n");
}

/** Oferta escrita a partir da ação: sempre diz qual meta. */
export function goalNextStepOfferText(goal: string): string {
  return `Se quiser, eu calculo o próximo passo para a meta de ${clean(goal)}.`;
}

/** A meta do catálogo que corresponde a um nome vindo de ferramenta ou contrato. */
export function catalogGoal(name: string | null | undefined, catalog: DialogueGoal[]): DialogueGoal | null {
  const wanted = clean(name);
  if (!wanted) return null;
  const exact = catalog.filter((goal) => foldGoalName(goal.name) === foldGoalName(wanted));
  if (exact.length === 1) return exact[0];
  const loose = catalog.filter((goal) => goalNameMatches(goal.name, wanted));
  if (loose.length === 1) return loose[0];
  return { id: null, name: wanted, kind: null };
}

/**
 * Uma "referência" a meta que traz o NOME de uma meta da pessoa ("a meta de
 * mercado") não aponta para trás: é a meta pedida. Vira foco explícito e deixa
 * de passar pela busca na memória da conversa, que não a encontraria e faria o
 * Nino perguntar "qual meta?" sobre uma meta que a pessoa acabou de dizer.
 * Só quando o nome casa com UMA meta; "essa meta" e nomes ambíguos seguem como estão.
 */
export function namedGoalReferenceContract(
  contract: ConversationTurnContract,
  catalog: DialogueGoal[],
): ConversationTurnContract | null {
  const reference = contract.reference;
  if (!reference || reference.target !== "goal") return null;
  if (reference.kind !== "previous_entity" && reference.kind !== "previous_result_set") return null;
  const named = goalsNamedIn(reference.expression ?? "", catalog);
  if (named.length !== 1) return null;
  return {
    ...contract,
    reference: null,
    focus: { ...contract.focus, goal: named[0].name },
    resolution: { ...contract.resolution, reference: "not_applicable", entity: "resolved" },
  };
}

/**
 * O pedido normalizado diz "meta" e o intérprete montou uma leitura de GASTO da categoria
 * que é também o nome de UMA meta da pessoa ("Como está a meta de gastos da categoria Mercado?"
 * com gasto de Mercado). A leitura vira a da meta, com o mesmo filtro de categoria (rodada de
 * 16/12, M05: "como tá a meta de lazer" → "e a de mercado" respondeu o gasto de Mercado).
 * Só com uma leitura simples (valor ou soma, sem agrupamento) e um filtro só de categoria.
 */
export function goalReadFromMetaMention(
  contract: ConversationTurnContract,
  catalog: DialogueGoal[],
): ConversationTurnContract | null {
  if (contract.mode !== "read" || contract.domain !== "financial_read") return null;
  if (!GOAL_WORD_RX.test(tokens(String(contract.canonical_request ?? "")).join(" "))) return null;
  const queries = contract.financial_read?.queries ?? [];
  if (queries.length !== 1) return null;
  const q = queries[0];
  if (q.metric !== "expense_amount" || !["value", "sum"].includes(q.operation) || (q.group_by ?? []).length) return null;
  const filters = q.filters ?? [];
  if (filters.length !== 1 || filters[0].field !== "category" || filters[0].op !== "eq") return null;
  const category = String(filters[0].value ?? "");
  const named = goalsNamedIn(category, catalog);
  if (named.length !== 1 || named[0].kind === "savings") return null;
  if (goalsNamedIn(String(contract.canonical_request ?? ""), catalog).length !== 1) return null;
  return {
    ...contract,
    focus: { ...contract.focus, goal: named[0].name },
    financial_read: {
      ...contract.financial_read!,
      queries: [{ ...q, metric: "goal_progress" }],
    },
  };
}

const ASKED_GOAL_RX = /\b(?:qual|quais|que)\s+(?:a\s+)?(?:meta|categoria)\b|\bpara qual meta\b|\bde qual meta\b/;

/**
 * Próximo estado, depois da resposta do turno. Escrito pelo mesmo lugar que
 * grava a memória da conversa.
 */
export function nextDialogueState(args: {
  prev: DialogueState;
  now: Date;
  resolution: DialogueResolution | null;
  /** Meta única de que o turno tratou (contrato ou ferramentas de meta). */
  turn_goal: DialogueGoal | null;
  /** O turno respondeu um próximo passo de meta (ferramenta de estratégia ou next_best_action com meta). */
  served_next_step_goal: string | null;
  /** Oferta de próximo passo de meta presente na resposta (meta null quando a frase não diz qual). */
  offer: { goal: string | null } | null;
  reply: string;
  reply_kind: string | null | undefined;
  catalog: DialogueGoal[];
  incidental: boolean;
  topic_switch: boolean;
}): DialogueState {
  const at = args.now.toISOString();
  const prev = args.prev;
  const resolution = args.resolution;

  let active = prev.active_goal;
  if (args.topic_switch && !args.turn_goal) active = null;
  if (args.turn_goal) active = { ...args.turn_goal, at };

  let lastIntent = args.incidental ? prev.last_intent : null;
  if (args.served_next_step_goal) {
    lastIntent = { kind: "goal_next_step", goal: clean(args.served_next_step_goal), at };
  }

  let pendingOffer: DialogueState["pending_offer"] = null;
  if (args.offer) {
    const offeredGoal = args.offer.goal ? catalogGoal(args.offer.goal, args.catalog) : null;
    pendingOffer = { action: { kind: "goal_next_step", goal: offeredGoal }, offered_at: at };
  } else if (args.incidental && !resolution) {
    pendingOffer = prev.pending_offer;
  }

  let pendingQuestion: DialogueState["pending_question"] = null;
  if (resolution?.type === "ask_goal") {
    pendingQuestion = { action: resolution.action, slot: "goal", options: resolution.options, asked_at: at };
  } else if (
    args.reply_kind === "question"
    && ASKED_GOAL_RX.test(tokens(args.reply).join(" "))
    && (prev.pending_offer || prev.last_intent || NEXT_STEP_RX.test(tokens(args.reply).join(" ")))
  ) {
    // O Nino perguntou "qual meta?" no meio de um pedido de próximo passo: a pergunta
    // vira um pedido incompleto, e a resposta de uma palavra completa esse pedido.
    pendingQuestion = {
      action: { kind: "goal_next_step", goal: null },
      slot: "goal",
      options: args.catalog.map((goal) => goal.name).slice(0, 8),
      asked_at: at,
    };
  }

  return {
    version: DIALOGUE_STATE_VERSION,
    active_goal: active,
    pending_offer: pendingOffer,
    pending_question: pendingQuestion,
    last_intent: lastIntent,
    updated_at: at,
  };
}

/** Resumo curto e sem valores para o registro do turno (modo sombra e piloto). */
export function dialogueTrace(state: DialogueState, resolution: DialogueResolution | null): Record<string, unknown> {
  return {
    version: DIALOGUE_STATE_VERSION,
    resolution: resolution
      ? {
        type: resolution.type,
        source: "source" in resolution ? resolution.source : null,
        reason: "reason" in resolution ? resolution.reason : null,
        goal: resolution.type === "execute" ? resolution.action.goal.name : null,
      }
      : null,
    active_goal: state.active_goal?.name ?? null,
    pending_offer: state.pending_offer ? (state.pending_offer.action.goal?.name ?? "sem_meta") : null,
    pending_question: state.pending_question ? "goal" : null,
    last_intent: state.last_intent?.kind ?? null,
  };
}

/** Metas ativas da pessoa (poupança e teto de gasto por categoria), só nome e id. */
export async function loadGoalCatalog(sb: SupabaseClient, userId: string): Promise<DialogueGoal[]> {
  const [goalsRes, spendingRes, categoriesRes] = await Promise.all([
    sb.from("goals").select("id,name,status").eq("user_id", userId).eq("status", "active"),
    sb.from("category_spending_goals").select("id,category_id,status").eq("user_id", userId).eq("status", "active"),
    sb.from("categories").select("id,name").or(`user_id.eq.${userId},user_id.is.null`),
  ]);
  const categoryName = new Map<string, string>(
    ((categoriesRes?.data ?? []) as Array<{ id: string; name: string }>).map((row) => [String(row.id), clean(row.name)]),
  );
  const out: DialogueGoal[] = [];
  for (const row of (goalsRes?.data ?? []) as Array<{ id: string; name: string }>) {
    if (clean(row.name)) out.push({ id: String(row.id), name: clean(row.name), kind: "savings" });
  }
  for (const row of (spendingRes?.data ?? []) as Array<{ id: string; category_id: string }>) {
    const name = categoryName.get(String(row.category_id));
    if (name && !out.some((goal) => foldGoalName(goal.name) === foldGoalName(name))) {
      out.push({ id: String(row.id), name, kind: "spending" });
    }
  }
  return out;
}

type ServedCall = { tool_name?: string; args?: unknown; result?: unknown; ok?: boolean };

/**
 * A meta cujo próximo passo o turno de fato respondeu (uma só). Lista de
 * estratégias para várias metas não conta: não há "meta da conversa" ali.
 */
export function servedNextStepGoal(calls: ServedCall[] | null | undefined): string | null {
  for (const call of [...(calls ?? [])].reverse()) {
    if (call?.ok === false) continue;
    const name = String(call?.tool_name ?? "").toLowerCase();
    const result = (call?.result ?? null) as Record<string, unknown> | null;
    if (!result) continue;
    if (name === "get_next_best_action" && clean(result.focused_goal)) return clean(result.focused_goal);
    if (name !== "get_goal_strategy" && name !== "get_next_best_action") continue;
    if (result.goal_not_found) continue;
    const category = result.category_goal as Record<string, unknown> | undefined;
    if (result.kind === "category_spending_goal" && clean(category?.name)) return clean(category?.name);
    const plans = Array.isArray(result.plans) ? result.plans as Array<Record<string, unknown>> : [];
    if (name === "get_goal_strategy" && plans.length === 1 && clean(plans[0]?.goalName)) return clean(plans[0].goalName);
  }
  return null;
}

/** Meta citada na própria frase de oferta de próximo passo ("...para a meta de Lazer"). */
function isNextStepWording(sentence: string): boolean {
  return /\bproximo passo\b/.test(tokens(sentence).join(" "));
}

export function offerGoalFromReply(reply: string, catalog: DialogueGoal[]): { goal: string | null } | null {
  const sentences = String(reply ?? "").split(/\n+|(?<=[.!?])\s+/);
  for (const sentence of sentences.reverse()) {
    const named = goalsNamedIn(sentence, catalog);
    // A redação final às vezes oferece o próximo passo pelo nome da meta, sem a palavra "meta"
    // ("Quer que eu crie um próximo passo para avançar na reserva de emergência?"): rodada de
    // 16/12 (M06, telegráfico) perdeu essa oferta e o "quero sim pra meta de mercado" virou registro.
    const offerByName = named.length === 1 && /\?\s*$/.test(sentence.trim()) && isNextStepWording(sentence);
    // ...e às vezes oferece sem dizer "meta" nem o nome ("Quer que eu transforme esse progresso em um
    // próximo passo objetivo?"): rodada de 17/12 (K03) perdeu essa oferta e o "pode fazer" escolheu
    // o Dízimo sozinho. Vale como oferta sem meta: o "sim" pergunta qual meta.
    const offerUnnamed = /\?\s*$/.test(sentence.trim()) && isNextStepWording(sentence)
      && /\b(?:quer que eu|posso|se quiser|gostaria que eu)\b/.test(tokens(sentence).join(" "));
    if (!isGoalNextStepOffer(sentence) && !offerByName && !offerUnnamed) continue;
    return { goal: named.length === 1 ? named[0].name : null };
  }
  return null;
}
