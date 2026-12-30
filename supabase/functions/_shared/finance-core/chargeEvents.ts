// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Gatilhos por acontecimento (`charge_events.v1`) — função pura.
//
// Cobrança duplicada: o mesmo gasto lançado duas vezes. Calibrado nos dados reais (120 dias, 01/12/2026): 5 pares de
// mesmo valor + mesmo estabelecimento em até 1 dia; só 2 eram duplicata de verdade, e os dois tinham ORIGENS diferentes
// (registrado pelo WhatsApp e depois importado do extrato; lançado à mão um mês depois). Os outros eram legítimos:
// dois Pix iguais no mesmo extrato importado, ou duas compras em dias diferentes pelo mesmo canal.
// Regra: dispara quando o MESMO gasto chega por caminhos diferentes, ou é lançado duas vezes em menos de 10 minutos.
// Sempre só pergunta: excluir é uma confirmação (transaction.delete é A1).

export const CHARGE_EVENTS_VERSION = "charge_events.v1";

export const DUPLICATE_RULES = {
  minAmount: 20,
  maxDayGap: 1,
  doubleTapMinutes: 10,
  /** Só avisa o que acabou de acontecer: o lançamento mais novo do par entrou nas últimas 24 h. */
  freshHours: 24,
} as const;

export type ChargeRow = {
  id: string;
  description: string | null;
  merchant_name?: string | null;
  amount: number | string;
  occurred_at: string;
  created_at: string;
  origin?: string | null;
  account_id?: string | null;
  credit_card_id?: string | null;
  version?: number | null;
  installments_total?: number | null;
  transfer_group_id?: string | null;
  shared_expense_id?: string | null;
  split_transaction_role?: string | null;
  movement_kind?: string | null;
  type?: string | null;
  status?: string | null;
  settles_card_id?: string | null;
  refund_of_transaction_id?: string | null;
  superseded_by?: string | null;
};

export type DuplicatePair = {
  /** O lançamento mais antigo (fica). */
  keep: ChargeRow;
  /** O mais novo (suspeito de duplicata). */
  duplicate: ChargeRow;
  amount: number;
  reason: "cross_channel" | "double_tap";
};

export function merchantKey(row: Pick<ChargeRow, "merchant_name" | "description">): string {
  return String(row.merchant_name || row.description || "")
    .toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "");
}

const dayNumber = (iso: string) => Math.floor(Date.parse(`${String(iso).slice(0, 10)}T12:00:00Z`) / 86_400_000);
const channelOf = (origin: string | null | undefined) => {
  const o = String(origin ?? "");
  if (o === "import" || o === "bank_import" || o === "statement") return "import";
  if (o === "agent" || o === "whatsapp" || o === "chat") return "agent";
  return o || "manual";
};

function eligible(row: ChargeRow): boolean {
  if (row.type && row.type !== "expense") return false;
  if (row.status && row.status !== "confirmed") return false;
  if (row.movement_kind && row.movement_kind !== "transaction") return false;
  if (Number(row.installments_total ?? 1) > 1) return false;
  if (row.transfer_group_id || row.shared_expense_id || row.split_transaction_role) return false;
  // Pagamento de fatura, estorno e lançamento substituído não são compra repetida.
  if (row.settles_card_id || row.refund_of_transaction_id || row.superseded_by) return false;
  return Number(row.amount) >= DUPLICATE_RULES.minAmount;
}

/**
 * O par (mais antigo, mais novo) é a mesma compra lançada duas vezes? Régua única, usada tanto no aviso depois do
 * fato (detectDuplicateCharges) quanto na hora de registrar (findTwinCharge), para as duas nunca discordarem.
 */
export function duplicateReason(older: ChargeRow, newer: ChargeRow): DuplicatePair["reason"] | null {
  if (!eligible(older) || !eligible(newer)) return null;
  const key = merchantKey(newer);
  if (!key || merchantKey(older) !== key) return null;
  if (Math.round(Number(older.amount) * 100) !== Math.round(Number(newer.amount) * 100)) return null;
  if (Math.abs(dayNumber(older.occurred_at) - dayNumber(newer.occurred_at)) > DUPLICATE_RULES.maxDayGap) return null;
  const olderCreated = Date.parse(older.created_at), newerCreated = Date.parse(newer.created_at);
  if (!Number.isFinite(olderCreated) || !Number.isFinite(newerCreated)) return null;
  const sameSource = (older.credit_card_id ?? older.account_id ?? null) === (newer.credit_card_id ?? newer.account_id ?? null);
  const crossChannel = channelOf(older.origin) !== channelOf(newer.origin);
  const doubleTap = !crossChannel && channelOf(newer.origin) !== "import"
    && Math.abs(newerCreated - olderCreated) <= DUPLICATE_RULES.doubleTapMinutes * 60_000;
  if (!sameSource && !crossChannel) return null;
  if (!crossChannel && !doubleTap) return null;
  return crossChannel ? "cross_channel" : "double_tap";
}

export function detectDuplicateCharges(rows: ChargeRow[], now: Date): DuplicatePair[] {
  const fresh = now.getTime() - DUPLICATE_RULES.freshHours * 3_600_000;
  const list = rows.filter(eligible).map((row) => ({ row, key: merchantKey(row), created: Date.parse(row.created_at) }))
    .filter((x) => x.key && Number.isFinite(x.created));
  const pairs: DuplicatePair[] = [];
  const used = new Set<string>();
  // Mais novo primeiro: cada lançamento recente procura um gêmeo anterior.
  list.sort((a, b) => b.created - a.created);
  for (let i = 0; i < list.length; i++) {
    const newer = list[i];
    if (newer.created < fresh || used.has(newer.row.id)) continue;
    for (let j = i + 1; j < list.length; j++) {
      const older = list[j];
      if (used.has(older.row.id)) continue;
      const reason = duplicateReason(older.row, newer.row);
      if (!reason) continue;
      pairs.push({ keep: older.row, duplicate: newer.row, amount: Number(newer.row.amount), reason });
      used.add(older.row.id); used.add(newer.row.id);
      break;
    }
  }
  return pairs;
}

/**
 * Na hora de registrar: o lançamento que está para ser gravado (`candidate`, ainda sem id) repete um já gravado?
 * Devolve o mais recente que repete, ou null. Mesma régua do aviso (duplicateReason).
 */
export function findTwinCharge(candidate: ChargeRow, rows: ChargeRow[]): ChargeRow | null {
  const twins = rows.filter((row) => row.id !== candidate.id && duplicateReason(row, candidate) != null);
  twins.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return twins[0] ?? null;
}
