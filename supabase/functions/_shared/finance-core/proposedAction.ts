// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Ação proposta junto com o aviso (`proposed_action.v1`) — função pura.
//
// O ciclo só fecha onde existe um botão com efeito (card da Home: 12 "agi" em 66). No WhatsApp não há botão, então o
// aviso carrega UMA ação pronta: a pessoa responde "sim" e o caminho único de confirmação executa e registra.
// Tudo vem do código (fatos do aviso); o modelo não decide valor nem alvo. Mover dinheiro continua só com confirmação.

import { formatBRL } from "./facts.ts";

export const PROPOSED_ACTION_VERSION = "proposed_action.v1";

export type ProposedAction = {
  version: typeof PROPOSED_ACTION_VERSION;
  /** Tipo do catálogo de autonomia. */
  action_kind: string;
  /** `pending_confirmations.kind` que executa. */
  confirmation_kind: string;
  payload: Record<string, unknown>;
  /** Resumo do rascunho (o que muda). */
  summary: string;
  /** Linha anexada ao aviso. */
  confirm_text: string;
  expires_hours: number;
};

type SituationLike = { kind: string; evidence?: Record<string, unknown> | null };

const DEBT_KINDS = new Set(["debt_overdue", "debt_due_soon"]);

export function debtSignal(evidence: Record<string, unknown> | null | undefined) {
  const signals = Array.isArray(evidence?.signals) ? evidence!.signals as Array<Record<string, unknown>> : [];
  for (const signal of signals) {
    const ev = (signal?.evidence ?? {}) as Record<string, unknown>;
    if (typeof ev.debt_id === "string" && ev.debt_id) return ev;
  }
  return null;
}

/**
 * Parcela de dívida vencida, vencendo hoje ou amanhã → "se já pagou, responda sim que eu registro".
 * Fora disso (vence em 7 dias, ciclo já pago, valor desconhecido) não há ação: o aviso sai como antes.
 */
/** Conta de onde o pagamento sai: sem ela o banco recusa o registro, então o "sim" só é oferecido com conta. */
export type ProposedActionOptions = { payment_account?: { id: string; name: string } | null };

function debtPaymentAction(situation: SituationLike, today: string, opts: ProposedActionOptions = {}): ProposedAction | null {
  const ev = debtSignal(situation.evidence);
  if (!ev) return null;
  const amount = Number(ev.installment_amount);
  const balance = Number(ev.outstanding_balance);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (Number.isFinite(balance) && amount > balance + 0.005) return null;
  if (ev.cycle_paid_at || ev.cycle_status === "paid") return null;
  const daysUntil = Number(ev.days_until);
  const due = ev.due_state === "overdue" || (Number.isFinite(daysUntil) && daysUntil <= 1);
  if (!due) return null;
  const name = String(ev.debt_name ?? "dívida");
  const value = formatBRL(amount);
  // Quem chama informa a conta (resolvida antes de enviar). Conta conhecida como inexistente/ambígua
  // (null) = sem ação: a pessoa ainda pode contar que pagou, e o chat pergunta a conta.
  if (opts.payment_account === null) return null;
  const account = opts.payment_account ?? null;
  const from = account ? `, saindo de ${account.name}` : "";
  return {
    version: PROPOSED_ACTION_VERSION,
    action_kind: "debt.pay",
    confirmation_kind: "debt_payment",
    payload: {
      debt_id: ev.debt_id,
      amount,
      account_id: account?.id ?? null,
      paid_at: today,
      interest_amount: 0,
      fee_amount: 0,
      installments_covered: 1,
      notes: "Registrado a partir do aviso de vencimento do Nino",
    },
    summary: `Registrar o pagamento da parcela de “${name}” em ${value}${from}.`,
    confirm_text: `Se já pagou, responda *sim* que eu registro o pagamento de ${value} em “${name}”${from}. Se ainda não, é só seguir.`,
    expires_hours: 12,
  };
}

/**
 * Cobrança duplicada (`charge_events.v1`) → "se for repetido, responda sim que eu excluo". Exclui só o lançamento mais
 * novo, com a versão conferida (se mudou depois do aviso, a exclusão falha e nada é apagado).
 */
function duplicateChargeAction(situation: SituationLike): ProposedAction | null {
  const dup = (situation.evidence?.duplicate ?? null) as Record<string, unknown> | null;
  if (!dup || typeof dup.id !== "string" || !dup.id) return null;
  const amount = Number(dup.amount);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const value = formatBRL(amount);
  const day = String(dup.occurred_at ?? "").slice(0, 10);
  const dm = day ? `${day.slice(8, 10)}/${day.slice(5, 7)}` : "";
  return {
    version: PROPOSED_ACTION_VERSION,
    action_kind: "transaction.delete",
    confirmation_kind: "transaction_delete",
    payload: {
      transaction_id: dup.id,
      expected_version: Number(dup.version ?? 1) || 1,
      scope: "one",
      before: { description: dup.description ?? dup.merchant_name ?? null, amount, occurred_at: day || null },
    },
    summary: `Excluir o lançamento repetido de ${value}${dm ? ` em ${dm}` : ""}.`,
    confirm_text: `Se for repetido, responda *sim* que eu excluo o lançamento de ${value}${dm ? ` de ${dm}` : ""}. Se foram duas compras, é só ignorar.`,
    expires_hours: 12,
  };
}

export function proposeActionFor(situation: SituationLike, today: string, opts: ProposedActionOptions = {}): ProposedAction | null {
  if (DEBT_KINDS.has(situation.kind)) return debtPaymentAction(situation, today, opts);
  if (situation.kind === "duplicate_charge") return duplicateChargeAction(situation);
  return null;
}
