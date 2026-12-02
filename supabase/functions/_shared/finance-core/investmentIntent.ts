// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Aporte em investimento pela conversa (`investment_contribution.v1`) — função pura.
//
// Incidente de 02/12/2026: o aviso de fechamento do mês oferecia "Quer direcionar esse valor para uma reserva, um
// investimento ou para reduzir uma dívida?", a pessoa respondeu "Quero direcionar 1.500 para investimento" e o Nino
// perguntou "foi um gasto ou um recebimento?" — não existia caminho para registrar aporte. Aqui só reconhecemos o
// pedido; quem grava é a confirmação (sempre com "sim": mover dinheiro nunca é automático).

export const INVESTMENT_INTENT_VERSION = "investment_contribution.v1";

/** Marca da pergunta "em qual investimento?" (o valor fica nela, para a resposta curta "no fundo"). */
export const ASK_WHICH_MARKER = "Em qual investimento você quer aplicar";
const MONTH_CLOSE_OFFER = "Quer direcionar esse valor para uma reserva, um investimento ou para reduzir uma dívida?";

export const norm = (text: string) => String(text ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/\s+/g, " ").trim();

/** Primeiro valor em reais do texto ("1.500", "R$ 1.500,00", "1500", "2 mil", "1,5 mil"). */
export function parseAmount(text: string): number | null {
  const t = norm(text);
  const mil = t.match(/(\d+(?:[.,]\d+)?)\s*mil\b/);
  if (mil) {
    const v = Number(mil[1].replace(",", ".")) * 1000;
    return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
  }
  const m = t.match(/(?:r\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)(?!\s*%)/);
  if (!m) return null;
  const raw = m[1];
  const value = raw.includes(",") ? Number(raw.replace(/\./g, "").replace(",", ".")) : Number(raw.replace(/\./g, ""));
  return Number.isFinite(value) && value >= 1 ? Math.round(value * 100) / 100 : null;
}

const VERB = /\b(aplic\w*|aport\w*|invest\w*|direc?\w*on\w*|direcin\w*|coloc\w*|guard\w*|mand\w*|transfer\w*|separ\w*)\b/;
// "investimento" com erro de digitação comum ("investmiento", "invetimento", "investimeto") também conta.
const TARGET = /\b(inv\w{0,4}m\w{0,3}n?t\w*|aplicac\w*|cdb|fundo|previdencia|tesouro|lci|lca|reserva de investimento)\b/;
const WITHDRAW = /\b(resgat\w*|sac\w*|tir\w*|retir\w*|vend\w*)\b/;

export type InvestmentChoice = { id: string; name: string };

/** Investimento citado pelo nome (único); null quando nenhum ou mais de um combina. */
export function matchInvestment(text: string, investments: InvestmentChoice[]): InvestmentChoice | null {
  const t = norm(text);
  const hits = investments.filter((inv) => {
    const name = norm(inv.name);
    if (t.includes(name)) return true;
    // Palavra distintiva do nome ("fundo", "cdb", "previdencia"), ignorando conectores.
    const words = name.split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !["de", "da", "do", "dos", "das", "investimentos", "investimento"].includes(w));
    return words.some((w) => new RegExp(`\\b${w}\\b`).test(t));
  });
  return hits.length === 1 ? hits[0] : null;
}

export type InvestmentIntent = {
  amount: number | null;
  investment: InvestmentChoice | null;
  source: "explicit" | "month_close_offer" | "ask_which_reply";
};

export function detectInvestmentContribution(args: {
  text: string;
  previousNinoText?: string | null;
  investments: InvestmentChoice[];
}): InvestmentIntent | null {
  if (!args.investments.length) return null;
  // Letras repetidas por digitação ("invvestimento", "investiimento") não podem esconder a intenção.
  const t = norm(args.text).replace(/([a-z])\1+/g, "$1");
  if (WITHDRAW.test(t)) return null;
  const previous = String(args.previousNinoText ?? "");
  const investment = matchInvestment(args.text, args.investments);

  // Resposta curta à pergunta "em qual investimento?": o valor vem da pergunta.
  if (previous.includes(ASK_WHICH_MARKER) && investment) {
    // O valor sai da própria pergunta (o texto anterior pode trazer outros números, como um aviso de fechamento).
    const asked = previous.slice(previous.lastIndexOf(ASK_WHICH_MARKER) + ASK_WHICH_MARKER.length).split("\n")[0];
    return { amount: parseAmount(asked), investment, source: "ask_which_reply" };
  }
  const amount = parseAmount(args.text);
  if (!amount) return null;
  const afterOffer = previous.includes(MONTH_CLOSE_OFFER);
  const mentionsTarget = TARGET.test(t) || Boolean(investment);
  if (!mentionsTarget) return null;
  if (!VERB.test(t) && !afterOffer) return null;
  return { amount, investment, source: afterOffer ? "month_close_offer" : "explicit" };
}
