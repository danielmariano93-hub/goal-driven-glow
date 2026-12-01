// charge_events.v1 (A3) — gatilho por acontecimento: cobrança duplicada que acabou de entrar.
// Lê só os últimos dias (uma consulta por rodada); a regra pura mora em finance-core/chargeEvents.ts.
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import type { FinancialSituation, MultiFinanceProactiveContext } from "./contracts.ts";
import { CHARGE_EVENTS_VERSION, detectDuplicateCharges, type ChargeRow, type DuplicatePair } from "../finance-core/chargeEvents.ts";
import { formatBRL } from "../finance-core/facts.ts";
import { LEDGER_COLUMNS } from "../finance-core/ledgerColumns.ts";

const LOOKBACK_DAYS = 5;
// Leitura canônica do ledger (trava da Fase 4) + `version`, que a exclusão confere.
const COLUMNS = `${LEDGER_COLUMNS},version`;

export async function loadRecentCharges(sb: SupabaseClient, userId: string, today: string): Promise<ChargeRow[]> {
  const since = new Date(Date.parse(`${today}T12:00:00Z`) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const { data, error } = await sb.from("transactions")
    .select(COLUMNS)
    .eq("user_id", userId)
    .eq("type", "expense")
    .gte("occurred_at", since)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) throw new Error(`charge_events_load:${error.message}`);
  return ((data as any[]) ?? []).map((r) => ({ ...r, movement_kind: r.movement_kind ?? "transaction" })) as ChargeRow[];
}

const ORIGIN_TEXT: Record<string, string> = {
  agent: "registrado na conversa com o Nino",
  import: "importado do extrato",
  manual: "lançado à mão",
};
const originText = (origin: string | null | undefined) => ORIGIN_TEXT[String(origin ?? "")] ?? "lançado";
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

export function duplicateChargeSituation(pair: DuplicatePair, ctx: Pick<MultiFinanceProactiveContext, "as_of">): FinancialSituation {
  const label = String(pair.duplicate.merchant_name || pair.duplicate.description || "Esse gasto").trim();
  const value = formatBRL(pair.amount);
  const sameDay = pair.keep.occurred_at.slice(0, 10) === pair.duplicate.occurred_at.slice(0, 10);
  const body = pair.reason === "double_tap"
    ? `${label} de ${value} foi lançado duas vezes em poucos minutos, em ${dm(pair.duplicate.occurred_at)}.`
    : `${label} de ${value} aparece em ${dm(pair.keep.occurred_at)} (${originText(pair.keep.origin)}) e de novo ${sameDay ? "no mesmo dia" : `em ${dm(pair.duplicate.occurred_at)}`} (${originText(pair.duplicate.origin)}).`;
  const snapshot = (row: ChargeRow) => ({
    id: row.id, version: row.version ?? 1, description: row.description, merchant_name: row.merchant_name ?? null,
    amount: Number(row.amount), occurred_at: row.occurred_at.slice(0, 10), origin: row.origin ?? null,
  });
  return {
    fingerprint: `${CHARGE_EVENTS_VERSION}:duplicate:${pair.duplicate.id}`,
    type: "duplicate_charge",
    communication_kind: "duplicate_charge",
    severity: "attention",
    title: "Esse gasto pode ter entrado duas vezes",
    body,
    primary_domain: "cash",
    domains: ["cash"],
    signals: [],
    impact_amount: pair.amount,
    days_until: 0,
    confidence: 0.85,
    actionable: true,
    route: `/app/lancamentos/${pair.duplicate.id}`,
    priority_score: 0,
    score_reasons: [],
    evidence: {
      version: CHARGE_EVENTS_VERSION,
      as_of: ctx.as_of,
      reason: pair.reason,
      duplicate: snapshot(pair.duplicate),
      keep: snapshot(pair.keep),
      impact_amount: pair.amount,
    },
  };
}

export function chargeEventSituations(rows: ChargeRow[], ctx: Pick<MultiFinanceProactiveContext, "as_of">, now: Date): FinancialSituation[] {
  return detectDuplicateCharges(rows, now).map((pair) => duplicateChargeSituation(pair, ctx));
}
