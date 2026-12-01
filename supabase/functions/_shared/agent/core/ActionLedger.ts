// ActionLedger (`agent_actions.v1`) — grava o que o Nino fez e atualiza a confiança por tipo de ação.
//
// Best effort: nunca derruba nem atrasa a confirmação além de um teto curto. Só roda com `autonomy_v1` ligada para a
// pessoa (piloto primeiro). Quem escreve é o service role (RLS só deixa a pessoa ler).
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { isEnabled } from "./FeatureFlags.ts";
import {
  actionKindFromConfirmation, buildConfirmedActionRecord, undoSourceOf,
} from "../../finance-core/actionLedger.ts";
import { applyOutcome, type AutonomyGrant } from "../../finance-core/autonomyCatalog.ts";

const LEDGER_TIMEOUT_MS = 1500;

async function bounded(work: () => Promise<void>): Promise<void> {
  await Promise.race([
    work().catch((error) => console.warn("[action-ledger] falhou sem afetar a resposta", String(error?.message ?? error))),
    new Promise<void>((resolve) => setTimeout(resolve, LEDGER_TIMEOUT_MS)),
  ]);
}

async function loadGrant(sb: SupabaseClient, userId: string, actionKind: string): Promise<AutonomyGrant | null> {
  const { data } = await sb.from("autonomy_grants")
    .select("action_kind,level,source,accept_streak,last_undo_at")
    .eq("user_id", userId).eq("action_kind", actionKind).maybeSingle();
  return (data as AutonomyGrant | null) ?? null;
}

async function saveOutcome(sb: SupabaseClient, userId: string, actionKind: string, outcome: "accepted" | "rejected" | "undone", now: Date) {
  const next = applyOutcome(await loadGrant(sb, userId, actionKind), actionKind, outcome, now);
  await sb.from("autonomy_grants").upsert({
    user_id: userId, action_kind: actionKind, level: next.level, source: next.source,
    accept_streak: next.accept_streak, last_undo_at: next.last_undo_at, updated_at: now.toISOString(),
  } as any, { onConflict: "user_id,action_kind" });
}

/** Depois de uma confirmação executada e provada. Desfazer conta como "undone" da ação de origem. */
export async function recordConfirmedAction(
  sb: SupabaseClient,
  pending: { id: string; kind: string; user_id: string; payload?: unknown; summary_text?: string | null },
  result: unknown,
  now = new Date(),
): Promise<void> {
  if (!(await isEnabled("autonomy_v1", pending.user_id).catch(() => false))) return;
  await bounded(async () => {
    const row = buildConfirmedActionRecord({
      user_id: pending.user_id, confirmation_id: pending.id, confirmation_kind: pending.kind,
      payload: pending.payload, result, summary: pending.summary_text ?? null, now,
    });
    const { error } = await sb.from("agent_actions").upsert(row as any, { onConflict: "user_id,idempotency_key", ignoreDuplicates: true });
    if (error) throw new Error(`agent_actions_insert_failed:${error.message}`);

    const source = undoSourceOf(pending.payload);
    if (source) {
      const { data: undone } = await sb.from("agent_actions")
        .update({ status: "undone", undone_at: now.toISOString(), updated_at: now.toISOString() } as any)
        .eq("user_id", pending.user_id).eq("pending_confirmation_id", source).eq("status", "executed")
        .select("action_kind");
      const kind = (undone as any[] | null)?.[0]?.action_kind;
      if (kind) await saveOutcome(sb, pending.user_id, kind, "undone", now);
      return;
    }
    await saveOutcome(sb, pending.user_id, row.action_kind, "accepted", now);
  });
}

/** A pessoa disse "não" a uma proposta: zera a sequência de aceites daquele tipo de ação. */
export async function recordRejectedConfirmation(
  sb: SupabaseClient,
  pending: { kind?: string | null; user_id: string },
  now = new Date(),
): Promise<void> {
  if (!pending.kind) return;
  if (!(await isEnabled("autonomy_v1", pending.user_id).catch(() => false))) return;
  await bounded(() => saveOutcome(sb, pending.user_id, actionKindFromConfirmation(String(pending.kind)), "rejected", now));
}
