// ProposalFollowUp (`proposed_action.v1`) — resposta a um aviso do Nino que já deixou uma ação montada.
//
// Causa raiz (28/12): o lembrete da parcela diz "Se já pagou, me avisa aqui que eu registro na hora" e deixa o
// pagamento montado. O fast path de confirmação só conhecia "sim"/"não": qualquer outra frase era "outro assunto" e
// o rascunho do aviso expirava. Assim "paguei a parcela do empréstimo hoje" ou "já paguei essa parcela" — justamente
// o "me avisa" que o aviso pediu — chegavam ao interpretador sem o rascunho, sem valor, e viravam "me diz o valor e
// onde foi o gasto".
//
// REGRA: um rascunho aberto é ESTADO. A frase que só afirma que o ato montado aconteceu ("paguei", "já paguei essa
// parcela", "paguei a do empréstimo pessoal hoje") é a resposta a esse estado e o confirma. Qualquer detalhe que
// mude o ato (outro valor, outra data, outra dívida, uma pergunta, uma negação) não confirma: a frase segue para o
// pipeline normal, como antes. Puro e testável; quem aplica o contexto é o ConfirmationFastPath.
import { normalizeConfirmationText } from "./ConfirmationVocabulary.ts";
import { oneEditAway } from "../../text/wordTypos.ts";

/**
 * confirm: a frase só conta que o pagamento montado foi feito (nomeia a dívida do aviso, ou não diz o que pagou);
 * ask: fala de pagar a parcela, mas com palavras que não dá para ligar com certeza ao aviso → pergunta de novo,
 *      com o rascunho vivo, e só grava com o "sim";
 * unrelated: outro assunto, ou detalhe que muda o ato → segue o pipeline normal (e o aviso expira, como antes).
 */
export type ProposalFollowUp = "confirm" | "ask" | "unrelated";

export type ProposalFollowUpInput = {
  kind: string;
  payload: Record<string, unknown> | null | undefined;
  text: string;
  /** Nome da dívida do rascunho. */
  draft_debt_name?: string | null;
  /** Nomes das outras dívidas ativas da pessoa (para não confirmar a dívida errada). */
  other_debt_names?: string[];
};

/** Afirma que o pagamento já foi feito. Formas no passado ou de estado ("tá paga"), nunca "pago amanhã". */
const PAID_ASSERTION = new RegExp(
  "\\b(?:" + [
    "paguei", "quitei", "acertei",
    "(?:ja\\s+)?(?:fiz|efetuei|realizei)\\s+o\\s+pagamento",
    "acabei\\s+de\\s+pagar", "consegui\\s+pagar",
    "(?:ja\\s+)?(?:foi|esta|ta|tá|ficou)\\s+pag[ao]", "ja\\s+pag[ao]", "pagamento\\s+(?:feito|efetuado|realizado)",
    "ta\\s+quitad[ao]", "esta\\s+quitad[ao]", "foi\\s+quitad[ao]",
  ].join("|") + ")\\b",
);

/** "não paguei", "ainda não paguei", "nem paguei", "não consegui pagar". */
const NEGATED = /\b(?:nao|nem|nunca|ainda\s+nao)\s+(?:\w+\s+){0,2}?(?:paguei|quitei|acertei|consegui|fiz|efetuei|foi|esta|ta|ficou|pag[ao])\b/;

/** Pergunta ou intenção futura: não é a notícia de que pagou. */
const QUESTION_OR_FUTURE = /\b(?:quanto|qual|quais|quando|como|onde|sera|devo|preciso|vou|vai|posso|deveria|amanha|depois)\b/;

/** Outra data que não hoje: o rascunho registra hoje, então a frase muda o ato. */
const OTHER_DAY = /\b(?:ontem|anteontem|semana\s+passada|mes\s+passado|dia\s+\d{1,2}|\d{1,2}\s*(?:\/|de)\s*\d{1,2}|segunda|terca|quarta|quinta|sexta|sabado|domingo)\b/;

/** Pistas de que a frase fala da parcela do aviso ("essa parcela", "a dívida"). */
const DEBT_CUE = /\b(?:parcela|parcelas|prestacao|divida|essa|esse|ela|isso|dela)\b/;
const CUE_WORDS = new Set(["parcela", "parcelas", "prestacao", "divida", "essa", "esse", "ela", "isso", "dela"]);

/** Palavras que podem acompanhar o "paguei" sem dizer o que foi pago. */
const FILLER = new Set([
  "ja", "sim", "eu", "hoje", "agora", "aqui", "certinho", "tudo", "ok", "obrigado", "obrigada", "valeu", "vlw",
  "a", "o", "de", "do", "da", "pode", "registrar", "registra", "anotar", "anota", "por", "favor", "pfv", "pf",
  "rapido", "ta", "e", "isso", "mesmo", "bom", "dia", "boa", "tarde", "noite", "oi", "ola", "opa", "acabei",
  "os", "as", "r", "reais", "no", "na", "em", "valor", "inteira", "inteiro", "toda", "todo",
]);

const NAME_STOP = new Set(["de", "do", "da", "dos", "das", "o", "a", "e", "em", "no", "na", "com", "para", "pra"]);

function nameTokens(name: string | null | undefined): string[] {
  return normalizeConfirmationText(name ?? "").split(" ").filter((t) => t.length >= 3 && !NAME_STOP.has(t));
}

/** Todas as palavras significativas do nome aparecem na frase (aceita um erro de digitação em palavras longas). */
export function mentionsName(text: string, name: string | null | undefined): boolean {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  const words = normalizeConfirmationText(text).split(" ");
  return tokens.every((t) => words.some((w) => w === t || (t.length >= 5 && w.length >= 5 && oneEditAway(w, t))));
}

function amountsIn(norm: string): number[] {
  const out: number[] = [];
  for (const m of norm.matchAll(/\b(\d{1,3}(?:\s\d{3})+|\d+)(?:\s(\d{1,2}))?\b/g)) {
    const whole = m[1].replace(/\s/g, "");
    const cents = m[2] ? `.${m[2].padEnd(2, "0")}` : "";
    const v = Number(whole + cents);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/** Verbos que dizem "paguei"; uma letra trocada, faltando, sobrando ou invertida ainda é o mesmo verbo. */
const PAID_VERBS = ["paguei", "quitei"] as const;
/** Formas reais do verbo que ficam a uma letra de "paguei"/"quitei" e NÃO dizem que pagou ("pague", "quite"). */
const NOT_PAID_FORMS = new Set(["pague", "paguem", "pagues", "quite", "quitem", "quites"]);

/**
 * "já pauei essa parcela", "pagei", "pgauei" → "paguei" (rodada de 28/12: o único caso do lembrete que ainda falhava).
 * Usa a mesma régua de um erro de digitação do resto do Nino (wordTypos.oneEditAway), só no verbo de pagamento.
 */
export function fixPaidVerbTypos(norm: string): string {
  return norm.split(" ").map((w) => {
    if (w.length < 5 || w.length > 7 || NOT_PAID_FORMS.has(w)) return w;
    return PAID_VERBS.find((v) => oneEditAway(w, v)) ?? w;
  }).join(" ");
}

/** Conservador de propósito: só grava sem novo "sim" quando a frase não deixa dúvida sobre qual pagamento é. */
export function classifyProposalFollowUp(input: ProposalFollowUpInput): ProposalFollowUp {
  if (input.kind !== "debt_payment") return "unrelated";
  const raw = String(input.text ?? "");
  if (raw.includes("?")) return "unrelated";
  // normalizeConfirmationText tira vírgula e ponto: "450,00" vira "450 00", lido como 450.00 em amountsIn.
  const norm = fixPaidVerbTypos(normalizeConfirmationText(raw));
  if (!norm || !PAID_ASSERTION.test(norm)) return "unrelated";
  if (NEGATED.test(norm) || QUESTION_OR_FUTURE.test(norm) || OTHER_DAY.test(norm)) return "unrelated";

  const amount = Number(input.payload?.amount);
  const said = amountsIn(norm);
  if (said.length && !(Number.isFinite(amount) && said.every((v) => Math.abs(v - amount) < 0.005))) return "unrelated";

  const namesDraft = mentionsName(raw, input.draft_debt_name);
  const namesOther = (input.other_debt_names ?? []).some((n) => mentionsName(raw, n) && !mentionsName(n, input.draft_debt_name));
  if (namesOther) return namesDraft ? "ask" : "unrelated";
  if (namesDraft) return "confirm";

  // Sem nome: "já paguei", "paguei hoje", "já paguei essa parcela" confirmam. Sobrou palavra que pode nomear outra
  // coisa: com pista de parcela/dívida pergunta de novo; sem pista ("paguei o aluguel") é outro assunto.
  const rest = norm.replace(PAID_ASSERTION, " ").split(" ")
    .filter((w) => w && !FILLER.has(w) && !CUE_WORDS.has(w) && !/^\d+$/.test(w));
  if (rest.length === 0) return "confirm";
  return DEBT_CUE.test(norm) ? "ask" : "unrelated";
}
