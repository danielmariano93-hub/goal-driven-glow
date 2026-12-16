// GoalReference (`nino_goal_reference.v1`)
//
// Uma única referência de meta ao longo da conversa. Antes, o nome da meta caía
// em três pontos: (1) a oferta "transformo em um próximo passo para a meta" era
// guardada como frase, sem a meta; (2) as ferramentas de meta não publicavam
// referência, então "essa meta" não tinha a que se ligar; (3) o pedido de
// próximo passo ia para o motor geral sem o nome, que respondia sobre a primeira
// meta da lista (incidente de 15/12/2026: "Alimentação" respondido com "Dízimo").
//
// Este módulo é puro: extrai nomes de meta do que as ferramentas EXECUTARAM e do
// contrato do turno. Quem confirma que o nome é de fato uma meta do usuário é a
// ferramenta, contra os dados (ver `get_next_best_action` com `goal`).

export const GOAL_REFERENCE_VERSION = "nino_goal_reference.v1";

/** Ferramentas de leitura cujo resultado é sobre metas. */
export const GOAL_READ_TOOLS = new Set([
  "get_goals_overview",
  "get_goal_strategy",
  "get_goal_month_result",
  "assess_goal_performance",
  "project_goal_completion",
  "simulate_goal_pace",
  "list_category_spending_goals",
]);

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function unique(labels: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const value = clean(label);
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** Nomes de meta presentes no resultado de uma ferramenta de meta. */
export function goalLabelsFromResult(result: unknown): string[] {
  const r = (result ?? {}) as Record<string, unknown>;
  const labels: string[] = [];
  const pick = (rows: unknown, key: string) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) labels.push(clean((row as Record<string, unknown>)?.[key]));
  };
  pick(r.items, "name");
  pick(r.goals, "name");
  pick(r.category_goals, "name");
  pick(r.shared_goals, "title");
  pick(r.plans, "goalName");
  const single = (r.category_goal ?? null) as Record<string, unknown> | null;
  if (single?.name) labels.push(clean(single.name));
  if (r.goal_name) labels.push(clean(r.goal_name));
  return unique(labels);
}

export function isGoalReadTool(toolName: unknown): boolean {
  return GOAL_READ_TOOLS.has(String(toolName ?? "").toLowerCase());
}

type ToolCallLike = { tool_name?: string; args?: unknown; result?: unknown; ok?: boolean };

/**
 * A meta de que o turno tratou, quando ela é UMA só: a pedida no contrato, ou a
 * única que as ferramentas de meta mostraram. Lista com várias metas não vira
 * meta ativa (a pergunta "qual meta?" é legítima nesse caso).
 */
export function activeGoalFromTurn(args: {
  focus_goal?: string | null;
  tool_calls?: ToolCallLike[] | null;
}): string | null {
  const explicit = clean(args.focus_goal);
  if (explicit) return explicit;
  const labels: string[] = [];
  for (const call of args.tool_calls ?? []) {
    if (call?.ok === false || !isGoalReadTool(call?.tool_name)) continue;
    const found = goalLabelsFromResult(call.result);
    const callArgs = (call?.args ?? {}) as Record<string, unknown>;
    const requested = clean(callArgs.goal ?? callArgs.category);
    if (requested && found.length) {
      const exact = found.find((label) => label.toLowerCase() === requested.toLowerCase());
      labels.push(exact ?? (found.length === 1 ? found[0] : requested));
      continue;
    }
    labels.push(...found);
  }
  const distinct = unique(labels);
  return distinct.length === 1 ? distinct[0] : null;
}

/** Oferta do Nino que transforma o andamento de uma meta em próximo passo. */
export function isGoalNextStepOffer(sentence: string): boolean {
  const text = String(sentence ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
  // "nessas metas" (plural) também é oferta: rodada de 16/12 (K03, telegráfico) perdeu a oferta e o "pode fazer"
  // foi resolvido sem ela, escolhendo outra meta.
  return /proximo passo/.test(text) && /\bmetas?\b/.test(text);
}
