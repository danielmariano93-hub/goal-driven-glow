// GroundingEngine (`nino_grounding_engine.v2`)
//
// Deterministic binding of conversational references to structured working
// memory. It never changes intent; it only proves what a reference points to.

import type { CanonicalConversationTurnContract } from "./ConversationTurnContract.ts";
import type { ConversationMemory } from "./ConversationMemory.ts";
import {
  resolveStructuredReference,
  type GroundedReference,
} from "./ConversationReferenceStore.ts";
import { isOwnedGoalsExpression } from "./OwnedGoalsExpression.ts";

export type GroundedTurn = {
  turn: CanonicalConversationTurnContract;
  reference: GroundedReference;
  ok: boolean;
  clarification: string | null;
};

function clarificationFor(turn: CanonicalConversationTurnContract): string {
  const expression = turn.reference?.expression?.trim();
  const target = turn.reference?.target;
  if (target === "debt") return expression
    ? `Quando você diz “${expression}”, qual dívida você quer dizer?`
    : "Qual dívida você quer usar?";
  if (target === "goal") return expression
    ? `Quando você diz “${expression}”, qual meta você quer dizer?`
    : "Qual meta você quer usar?";
  if (target === "category") return expression
    ? `Quando você diz “${expression}”, qual categoria você quer dizer?`
    : "Qual categoria você quer usar?";
  if (expression) {
    return `Quando você diz “${expression}”, não ficou claro para mim a que você está se referindo. Pode me dizer qual é?`;
  }
  return "Não ficou claro para mim a que você está se referindo. Pode me dizer qual é?";
}

function preferredEntity(turn: CanonicalConversationTurnContract, memory: ConversationMemory | null): string | null {
  const target = turn.reference?.target;
  if (target === "category") return turn.focus.category ?? memory?.active_category ?? null;
  if (target === "merchant") return turn.focus.merchant ?? memory?.active_merchant ?? null;
  if (target === "goal") return turn.focus.goal ?? null;
  return null;
}

const WRITE_REFERENCE_SLOT: Readonly<Record<string, string>> = {
  category: "category",
  merchant: "merchant",
  card: "card",
  account: "account",
  goal: "goal",
  debt: "debt",
};

/**
 * A reference already proven by the store can fill an ABSENT write slot. It
 * never overwrites a value explicitly interpreted from the current turn.
 *
 * The current V2 executor still keeps the canonical contract object obtained
 * before grounding. We therefore bind the missing slot on that same object at
 * this deterministic boundary; this is intentionally narrow and disappears
 * when the executor consumes GroundedTurn directly.
 */
function bindGroundedWriteReference(
  turn: CanonicalConversationTurnContract,
  grounded: GroundedReference,
): CanonicalConversationTurnContract {
  if (turn.mode !== "write" || !turn.action) return turn;
  if (grounded.status !== "resolved" || grounded.entity_labels.length !== 1 || !grounded.target) return turn;
  const slot = WRITE_REFERENCE_SLOT[grounded.target];
  if (!slot) return turn;
  const current = turn.action.slots?.[slot];
  if (current != null && String(current).trim()) return turn;
  turn.action.slots[slot] = grounded.entity_labels[0];
  return turn;
}

// Pronomes e demonstrativos: só estes dependem da conversa. Um NOME ("celular", "parcela do
// celular") se resolve pelo nome, contra os itens da pessoa, mesmo quando o intérprete o
// marcou como referência.
const ANAPHORA_RX = /\b(?:ess[ae]s?|dess[ae]s?|ness[ae]s?|est[ae]s?|dest[ae]s?|aquel[ae]s?|daquel[ae]s?|naquel[ae]s?|el[ae]s?|del[ae]s?|nel[ae]s?|isso|disso|isto|disto|mesm[ao]s?|anterior|ultim[ao])\b/;
const NAME_FILLER_RX = /\b(?:a|o|as|os|da|do|das|dos|de|na|no|em|minha|meu|parcela|parcelas|divida|dividas|pagamento|conta|meta|categoria)\b/g;

function plain(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
}

/** Nome do item numa referência de escrita, ou null se a expressão é um pronome/demonstrativo. */
export function namedEntityFromExpression(expression: unknown): string | null {
  const text = plain(expression);
  if (!text || ANAPHORA_RX.test(text)) return null;
  const name = text.replace(NAME_FILLER_RX, " ").replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  return name.length >= 3 ? name : null;
}

function namedWriteReference(turn: CanonicalConversationTurnContract): GroundedTurn | null {
  if (turn.mode !== "write" || !turn.action || !turn.reference) return null;
  const target = turn.reference.target;
  const slot = target ? WRITE_REFERENCE_SLOT[target] : undefined;
  if (!slot) return null;
  const current = turn.action.slots?.[slot];
  if (current != null && String(current).trim()) return null;
  const name = namedEntityFromExpression(turn.reference.expression);
  if (!name) return null;
  turn.action.slots[slot] = name;
  return {
    turn,
    // Sem rótulo de conjunto: quem resolve o nome é a ferramenta de escrita, que pergunta
    // se houver mais de um item com esse nome e diz quando não encontra nenhum.
    reference: { status: "resolved", reference_id: null, target, entity_labels: [], reason: "named_entity_lookup" },
    ok: true,
    clarification: null,
  };
}


/**
 * Leitura de metas com referência genérica ("como está minha meta?"). "Minha meta" não aponta para nada da
 * conversa: aponta para as metas da pessoa. Então:
 *  - se o próprio pedido já nomeia a meta (o intérprete leu "meta de Lazer" pelo histórico), lê essa meta;
 *  - senão, mostra a visão das metas (uma só aparece sozinha; várias, todas).
 * Nunca pergunta "qual meta?". Rodadas de 28 e 30/12/2026: a pergunta voltava "Quando você diz “minha meta”,
 * qual meta você quer dizer?", inclusive com a meta de Lazer já no pedido.
 */
function ownedGoalReference(turn: CanonicalConversationTurnContract): GroundedTurn | null {
  if (turn.mode !== "read" || turn.reference?.target !== "goal") return null;
  if (!isOwnedGoalsExpression(turn.reference.expression)) return null;
  const queries = turn.financial_read?.queries ?? [];
  if (!queries.length || !queries.every((q) => q.metric === "goal_progress")) return null;
  const isOwned = (value: unknown) => isOwnedGoalsExpression(value);
  const focusGoal = String(turn.focus.goal ?? "").trim();
  const namedFilters = queries.flatMap((q) => q.filters).filter((f) => !(f.field === "category" && isOwned(f.value)));
  const named = (focusGoal && !isOwned(focusGoal)) || namedFilters.length > 0;
  const cleanQueries = queries.map((q) => ({ ...q, filters: q.filters.filter((f) => !(f.field === "category" && isOwned(f.value))) }));
  return {
    turn: {
      ...turn,
      reference: null,
      focus: { ...turn.focus, goal: named ? turn.focus.goal : null },
      resolution: { ...turn.resolution, reference: "not_applicable" },
      financial_read: turn.financial_read ? { ...turn.financial_read, queries: cleanQueries } : null,
    },
    reference: {
      status: "resolved", reference_id: null, target: "goal", entity_labels: [],
      reason: named ? "owned_goal_named_in_turn" : "owned_goals_overview",
    },
    ok: true,
    clarification: null,
  };
}

// "volta ao que eu perguntei antes", "a pergunta anterior", "aquilo que perguntei": aponta para uma PERGUNTA, não para
// um item de resultado guardado.
const PREVIOUS_QUESTION_RX = /\b(?:pergunt\w*|pedi|falei)\b.*\b(?:antes|anterior|primeiro)\b|\b(?:pergunta|consulta)\s+anterior\b/;

/**
 * "Volta ao que eu perguntei antes": o intérprete já refez a pergunta anterior por inteiro (métrica, categoria,
 * período no próprio pedido) e ainda marcou "o que eu perguntei antes" como referência genérica. Essa referência
 * não aponta para um item guardado, então a checagem perguntava "a que você está se referindo?" (rodada de
 * 31/12/2026). Leitura com a pergunta já refeita segue sem a referência.
 */
// "me dá esse número", "repete esse valor": aponta para o NÚMERO da resposta anterior, que o intérprete já refez
// como a mesma consulta.
const PREVIOUS_NUMBER_RX = /\b(?:ess[ea]|est[ea]|aquel[ea]|o|a)\s+(?:numero|valor|total|resultado|quantia)\b/;

function restatedPreviousQuestion(turn: CanonicalConversationTurnContract): GroundedTurn | null {
  if (turn.mode !== "read" || turn.reference?.target !== "generic") return null;
  const queries = turn.financial_read?.queries ?? [];
  if (!queries.length) return null;
  const expression = plain(turn.reference.expression);
  const question = PREVIOUS_QUESTION_RX.test(expression);
  // "Esse número" só dispensa a referência quando a consulta refeita não depende de recorte herdado (sem filtros
  // nem quebra): é a mesma conta, e não há item guardado a amarrar (rodada de 02/01/2026, "me dá esse número
  // rapidinho" pedia esclarecimento logo depois do "quanto ainda consigo gastar").
  const number = !question && PREVIOUS_NUMBER_RX.test(expression)
    && queries.every((q) => !(q.filters ?? []).length && !(q.group_by ?? []).length);
  if (!question && !number) return null;
  return {
    turn: { ...turn, reference: null, resolution: { ...turn.resolution, reference: "not_applicable" } },
    reference: { status: "resolved", reference_id: null, target: "generic", entity_labels: [], reason: "previous_question_restated" },
    ok: true,
    clarification: null,
  };
}

export function groundTurnContract(
  turn: CanonicalConversationTurnContract,
  memory: ConversationMemory | null,
  now: Date = new Date(),
): GroundedTurn {
  if (turn.reference && (turn.reference.kind === "quoted_turn" || turn.reference.kind === "active_topic")) {
    return {
      turn,
      reference: {
        status: "resolved", reference_id: null, target: turn.reference.target,
        entity_labels: [], reason: turn.reference.kind,
      },
      ok: true,
      clarification: null,
    };
  }
  const grounded = resolveStructuredReference(
    turn.reference,
    memory?.references ?? [],
    now,
    {
      topic_id: memory?.active_topic_id ?? null,
      preferred_entity: preferredEntity(turn, memory),
    },
  );
  if (!turn.reference) {
    return { turn, reference: grounded, ok: true, clarification: null };
  }
  if (grounded.status !== "resolved") {
    const named = namedWriteReference(turn);
    if (named) return named;
    const owned = ownedGoalReference(turn);
    if (owned) return owned;
    const restated = restatedPreviousQuestion(turn);
    if (restated) return restated;
    return {
      turn,
      reference: grounded,
      ok: false,
      clarification: clarificationFor(turn),
    };
  }
  if (turn.mode === "write" && grounded.entity_labels.length !== 1) {
    return {
      turn,
      reference: { ...grounded, status: "ambiguous", reason: "write_reference_requires_single_entity" },
      ok: false,
      clarification: clarificationFor(turn),
    };
  }
  return {
    turn: bindGroundedWriteReference(turn, grounded),
    reference: grounded,
    ok: true,
    clarification: null,
  };
}

/**
 * Applies an already-grounded reference to engine arguments. This is binding,
 * not interpretation. Unsupported tool/scope combinations are left untouched
 * and will be rejected later by ContractFulfillmentGate if the scope was
 * required but not declared by execution.
 */
export function applyGroundedReferenceScope(
  tool: string,
  args: Record<string, unknown>,
  grounded: GroundedReference | null | undefined,
): Record<string, unknown> {
  if (!grounded || grounded.status !== "resolved" || !grounded.entity_labels.length) return args;
  // An explicit current-turn category always outranks an inherited reference:
  // intersecting "Delivery" with a remembered "Lazer" scope yields an empty,
  // wrong answer ("não encontrei gastos").
  const explicitCategory = String((args as Record<string, unknown>)?.category ?? "").trim();
  if (
    grounded.target === "category"
    && !explicitCategory
    && ["compare_periods", "compare_to_monthly_average", "analyze_spending"].includes(tool)
  ) {
    return { ...args, category_scope: [...grounded.entity_labels] };
  }
  if (grounded.target === "debt" && tool === "get_debt_status" && grounded.entity_labels.length === 1) {
    return { ...args, debt_name: grounded.entity_labels[0] };
  }
  if (grounded.target === "debt" && tool === "get_debt_status" && grounded.entity_labels.length > 1) {
    return { ...args, debt_names: [...grounded.entity_labels] };
  }
  return args;
}

/** Extracts the scope an engine declares it actually applied. */
export function executedReferenceScope(result: unknown): {
  target: string;
  entity_labels: string[];
} | null {
  const r = (result ?? {}) as Record<string, unknown>;
  const scope = r.applied_reference_scope as Record<string, unknown> | null | undefined;
  if (!scope || !Array.isArray(scope.entity_labels)) return null;
  const labels = scope.entity_labels.map((v) => String(v).trim()).filter(Boolean);
  if (!labels.length) return null;
  return { target: String(scope.target ?? "generic"), entity_labels: labels };
}
