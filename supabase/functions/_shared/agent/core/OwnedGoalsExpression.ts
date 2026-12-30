// "minha meta", "a meta", "minhas metas", "meta": não é o NOME de uma meta, são as metas da pessoa.
// Usado pela ponte do intérprete (não vira filtro nem meta em foco) e pela checagem de referência
// (não pergunta "qual meta?"). Rodada de 28/12/2026 (D05).

const OWNED_GOALS_RX = /^(?:(?:a|as|minha|minhas|da|das|na|nas|sua|suas)\s+)*metas?$/;

export function isOwnedGoalsExpression(value: unknown): boolean {
  const text = String(value ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  return !!text && OWNED_GOALS_RX.test(text);
}
