// DuplicateGuard (`charge_events.v1` na hora de registrar).
//
// Caso real de 29/12/2026: o atalho `!ja` mandou "R$ 224,90 Quintal Do Espeto" e, 14 s depois, "R$ 224,90 Quintal do
// Espeto" (mesma conta, mesmo dia). O `!ja` grava direto, e o Nino gravou as duas sem perguntar nada. A régua de
// cobrança repetida já existia (chargeEvents.detectDuplicateCharges), mas só rodava DEPOIS, no aviso proativo.
//
// Aqui a MESMA régua (chargeEvents.findTwinCharge) roda antes de gravar: se o lançamento repete um que acabou de entrar,
// o Nino pergunta "registro de novo?" em vez de gravar. Nunca bloqueia: dois gastos iguais podem ser legítimos.
// deno-lint-ignore-file no-explicit-any
import { DUPLICATE_RULES, findTwinCharge, type ChargeRow } from "../../finance-core/chargeEvents.ts";
import { LEDGER_COLUMNS } from "../../finance-core/ledgerColumns.ts";

/** Mesma leitura do aviso de cobrança repetida (proactive/chargeEventSituations). */
const COLUMNS = `${LEDGER_COLUMNS},version`;

export type TwinCharge = { id: string; description: string; amount: number; occurred_at: string; created_at: string };

export type DuplicateCandidate = {
  type: "income" | "expense";
  amount: number;
  description: string | null;
  occurred_at: string;
  account_id?: string | null;
  credit_card_id?: string | null;
  installments_total?: number | null;
};

/** Procura, entre os lançamentos das últimas horas, um gêmeo do que está para ser gravado. Falha de leitura = sem aviso. */
export async function recentTwinCharge(sb: any, userId: string, candidate: DuplicateCandidate, now = new Date()): Promise<TwinCharge | null> {
  if (candidate.type !== "expense" || !(Number(candidate.amount) >= DUPLICATE_RULES.minAmount)) return null;
  try {
    const since = new Date(now.getTime() - DUPLICATE_RULES.freshHours * 3_600_000).toISOString();
    const { data, error } = await sb.from("transactions")
      .select(COLUMNS)
      .eq("user_id", userId)
      .eq("type", "expense")
      .eq("amount", Number(candidate.amount))
      .gte("created_at", since)
      .limit(20);
    if (error || !Array.isArray(data) || !data.length) return null;
    const draft: ChargeRow = {
      id: "__candidate__",
      description: candidate.description,
      merchant_name: candidate.description,
      amount: Number(candidate.amount),
      occurred_at: candidate.occurred_at,
      created_at: now.toISOString(),
      origin: "agent",
      account_id: candidate.credit_card_id ? null : candidate.account_id ?? null,
      credit_card_id: candidate.credit_card_id ?? null,
      installments_total: candidate.installments_total ?? 1,
      type: "expense",
      status: "confirmed",
      movement_kind: "transaction",
    };
    const twin = findTwinCharge(draft, data as ChargeRow[]);
    if (!twin) return null;
    return {
      id: twin.id,
      description: String(twin.merchant_name || twin.description || ""),
      amount: Number(twin.amount),
      occurred_at: String(twin.occurred_at).slice(0, 10),
      created_at: twin.created_at,
    };
  } catch {
    return null;
  }
}

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

function whenSaid(twin: TwinCharge, now: Date): string {
  const created = new Date(twin.created_at);
  const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
  const hm = created.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).replace(":", "h");
  return day(created) === day(now) ? `hoje às ${hm}` : `ontem às ${hm}`;
}

/** Pergunta do `!ja` quando o gasto repete um que acabou de entrar. O rascunho fica aberto: "sim" grava de novo. */
export function duplicateQuestion(twin: TwinCharge, now = new Date()): string {
  return `Você já registrou ${BRL.format(twin.amount)} em ${twin.description} ${whenSaid(twin, now)}. ` +
    "Esse é outro gasto? Responda *sim* para registrar de novo, ou *não* se foi repetido.";
}

/** Linha de alerta no rascunho comum (o que pede "Posso registrar?"). */
export function duplicateWarningLine(twin: TwinCharge, now = new Date()): string {
  return `⚠️ Você já registrou ${BRL.format(twin.amount)} em ${twin.description} ${whenSaid(twin, now)}. Se for o mesmo gasto, é só cancelar.`;
}
