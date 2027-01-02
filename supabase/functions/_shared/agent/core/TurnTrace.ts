// TurnTrace (`nino_turn_trace.v1`)
//
// Rastreio de cada resposta: o que a IA entendeu (intenção pedida), o que o Nino
// de fato respondeu (intenção atendida), por qual caminho e por quê, quanto tempo
// as ferramentas levaram e qual versão da instrução da IA estava valendo.
//
// Antes, essas colunas do agent_runs ficavam vazias e uma conversa errada só
// podia ser reconstruída juntando peças de quatro lugares (incidente de 15/12/2026).
// Só registra: não muda nenhuma resposta. Nada de valor financeiro vai para cá.

export const TURN_TRACE_VERSION = "nino_turn_trace.v1" as const;

type ContractLike = {
  act?: unknown;
  mode?: unknown;
  domain?: unknown;
  advisory_kind?: unknown;
  canonical_request?: unknown;
  inherit_focus?: unknown;
  focus?: Record<string, unknown> | null;
  reference?: unknown;
  resolution?: Record<string, unknown> | null;
  financial_read?: { queries?: Array<Record<string, unknown>> } | null;
};

function text(value: unknown, max = 80): string | null {
  const out = String(value ?? "").replace(/\s+/g, " ").trim();
  return out ? out.slice(0, max) : null;
}

/** Rótulo curto da intenção: modo:domínio:tipo (ex.: "read:advisory:goal_strategy"). */
export function intentLabel(contract: ContractLike | null | undefined): string | null {
  if (!contract) return null;
  const query = contract.financial_read?.queries?.[0] ?? null;
  const kind = text(contract.advisory_kind, 40)
    ?? (query ? [text(query.operation, 20), text(query.metric, 30)].filter(Boolean).join("/") || null : null)
    ?? text(contract.act, 30);
  return [text(contract.mode, 20) ?? "?", text(contract.domain, 30) ?? "?", kind ?? "?"].join(":");
}

/** Retrato do contrato sem valores: o suficiente para entender a decisão. */
export function contractSnapshot(contract: ContractLike | null | undefined): Record<string, unknown> | null {
  if (!contract) return null;
  const focus = contract.focus ?? {};
  const queries = contract.financial_read?.queries ?? [];
  return {
    act: text(contract.act, 30),
    mode: text(contract.mode, 20),
    domain: text(contract.domain, 30),
    advisory_kind: text(contract.advisory_kind, 40),
    inherit_focus: contract.inherit_focus === true,
    focus: {
      category: text(focus.category),
      merchant: text(focus.merchant),
      goal: text(focus.goal),
      period: text(focus.period_expression),
    },
    reference: contract.reference ?? null,
    resolution: contract.resolution ?? null,
    queries: queries.slice(0, 4).map((query) => ({
      operation: text(query.operation, 20),
      metric: text(query.metric, 30),
    })),
    canonical: text(contract.canonical_request, 300),
  };
}

/** Impressão digital de um texto (FNV-1a 32 bits): muda quando a instrução da IA muda. */
export function textFingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Soma do tempo das ferramentas do turno; null quando nenhuma informou o tempo. */
export function toolMs(calls: Array<{ duration_ms?: unknown }> | null | undefined): number | null {
  let total = 0;
  let seen = false;
  for (const call of calls ?? []) {
    const ms = Number(call?.duration_ms);
    if (Number.isFinite(ms) && ms >= 0) {
      total += ms;
      seen = true;
    }
  }
  return seen ? Math.round(total) : null;
}

export type TurnTraceNote =
  | "grounding_clarify"
  | "named_goal_reference"
  | "named_goal_next_step"
  | "goal_meta_read"
  | "no_contract"
  | "provider_recovery"
  | "interpreter_retry"
  // nino_requested_period_gate.v1: período pedido que nenhuma chamada leu (sombra = só registra; block = recusou).
  | "period_gate_shadow"
  | "period_gate_block";

export type TurnTraceState = {
  requested: ContractLike | null;
  route: string | null;
  interpreter_called: boolean;
  notes: TurnTraceNote[];
};

/** Colunas do agent_runs para o turno (todas aditivas e opcionais). */
export function turnTraceColumns(args: {
  trace: TurnTraceState | null;
  served: ContractLike;
  reply_kind: string | null | undefined;
  model: string | null | undefined;
  path: string | null | undefined;
  tool_calls: Array<{ duration_ms?: unknown }> | null | undefined;
  prompt: { chars: number; fingerprint: string } | null;
}): { columns: Record<string, unknown>; context: Record<string, unknown> } {
  const served = intentLabel(args.served);
  const notes = args.trace?.notes ?? [];
  const route = text(args.trace?.route ?? args.model ?? args.path ?? "unknown", 160) ?? "unknown";
  const prompt = args.trace?.interpreter_called ? args.prompt : null;
  return {
    columns: {
      intent_requested: intentLabel(args.trace?.requested ?? null),
      intent_served: served ? (args.reply_kind === "question" ? `question:${served}` : served) : null,
      route_reason: [route, ...notes].join("|").slice(0, 200),
      tool_ms: toolMs(args.tool_calls),
      system_prompt_chars: prompt?.chars ?? null,
    },
    context: {
      version: TURN_TRACE_VERSION,
      interpreter_called: args.trace?.interpreter_called ?? false,
      prompt_fingerprint: prompt?.fingerprint ?? null,
      requested: contractSnapshot(args.trace?.requested ?? null),
      served: contractSnapshot(args.served),
      notes,
    },
  };
}
