// WriteClaimGuard (`write_claim_guard.v1`)
//
// Uma resposta de conversa NUNCA grava nada. Se ela diz que gravou ("já corrigi", "anotei", "registrei"), a
// pessoa acredita que o lançamento existe e ele não existe (rodada de 26/12, R12: "Beleza, já corrigi para
// R$ 45 na farmácia" sem nenhum lançamento). Só um recibo de gravação comprovada pode afirmar isso; o
// caminho de conversa troca a frase por uma resposta honesta.

/** O Nino, em primeira pessoa, dizendo que gravou algo. */
export const FIRST_PERSON_WRITE_CLAIM =
  /\b(?:registrei|anotei|lancei|salvei|cadastrei|agendei|alterei|atualizei|corrigi|ajustei|troquei|mudei|exclu[íi]|apaguei|removi|quitei)\b/i;

/**
 * Primeira pessoa ou particípio ("já está corrigido"). Só para resposta de CONVERSA, que não tem dado nenhum:
 * numa leitura, "o gasto foi registrado em 12/11" descreve o extrato e é legítimo.
 */
export const COMPLETED_WRITE_CLAIM = new RegExp(
  `${FIRST_PERSON_WRITE_CLAIM.source}|\\b(?:j[áa]\\s+)?(?:est[áa]|ficou|foi|ficaram|foram)\\s+(?:registrad|anotad|lan[çc]ad|salv|cadastrad|corrigid|atualizad|alterad|exclu[íi]d|apagad|removid)[oa]s?\\b`,
  "i",
);

const NEGATION_BEFORE = /\b(?:n[ãa]o|nunca|nada)\b[^.!?\n]{0,12}$/i;

/** Afirma uma gravação feita (ignora "não registrei", "ainda não anotei"). */
export function claimsCompletedWrite(text: unknown): boolean {
  const value = String(text ?? "");
  const rx = new RegExp(COMPLETED_WRITE_CLAIM.source, "gi");
  for (const m of value.matchAll(rx)) {
    const before = value.slice(Math.max(0, (m.index ?? 0) - 20), m.index ?? 0);
    if (!NEGATION_BEFORE.test(before)) return true;
  }
  return false;
}

export const NO_WRITE_HAPPENED_REPLY =
  "Ainda não registrei nada sobre isso. Me manda o valor e onde foi, por exemplo: “gastei 45 na farmácia hoje”, que eu preparo o lançamento para você confirmar.";
