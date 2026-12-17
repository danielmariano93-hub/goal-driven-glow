// Edge Function: rumo-tick (`rumo.v1`, etapa 1 — sombra).
//
// Uma pessoa por chamada (o cron em SQL chama uma vez por pessoa da chave
// `rumo_shadow_v1`, para caber no limite de CPU de uma edge function):
//   modo "weekly" (padrão):
//     1. monta os sinais semanais e grava em `rumo_weekly_signals`;
//     2. procura mudanças sustentadas e grava em `rumo_facts` (com causa e efeito);
//     3. confere as mudanças cuja data de conferência chegou (manteve / voltou).
//   modo "replay": repete o histórico semana a semana num trecho curto
//     ({ from, to }, até 8 semanas) e grava o que teria sido achado em `rumo_runs`.
// A bateria sintética com mudança plantada roda no CI (`npm test`), antes de
// qualquer publicação: é ela que barra o motor se ele piorar.
// Não envia mensagem, não mexe em lançamento, não aparece para ninguém.
//
// Acesso: somente com `x-cron-secret`. Corpo: { user_id, mode?, as_of?, from?, to? }
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { corsHeaders } from "../_shared/cors.ts";
import { matchesAnySecret } from "../_shared/security/secrets.ts";
import { LEDGER_COLUMNS } from "../_shared/finance-core/ledgerColumns.ts";
import {
  RUMO_VERSION,
  buildRumoSignals,
  detectRumoFacts,
  replayRumo,
  verifyRumoFact,
  type RumoFact,
} from "../_shared/finance-core/rumo.ts";
import { shiftDays } from "../_shared/finance-core/engineEnvelope.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRETS = [Deno.env.get("INTERNAL_CRON_SECRET") ?? "", Deno.env.get("CRON_SECRET") ?? ""].filter(Boolean);
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;
const FLAG = "rumo_shadow_v1";
const PAGE = 1000;
const MAX_ROWS = 20000;
const MAX_REPLAY_WEEKS = 8;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

function todaySaoPaulo(): string {
  return new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
}

async function loadTransactions(sb: any, userId: string, from: string, to: string): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
    const { data, error } = await sb.from("transactions")
      .select(LEDGER_COLUMNS)
      .eq("user_id", userId)
      .gte("occurred_at", from)
      .lte("occurred_at", to)
      .order("occurred_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(`transactions_query_failed:${error.message}`);
    const page = (data ?? []) as any[];
    rows.push(...page.map((r) => ({ ...r, amount: Number(r.amount) })));
    if (page.length < PAGE) return rows;
  }
  throw new Error(`transactions_query_exceeded_${MAX_ROWS}_rows`);
}

async function loadCategoryNames(sb: any, userId: string): Promise<Record<string, string>> {
  const { data, error } = await sb.from("categories")
    .select("id,name")
    .or(`user_id.eq.${userId},user_id.is.null`)
    .is("archived_at", null);
  if (error) throw new Error(`categories_query_failed:${error.message}`);
  const out: Record<string, string> = {};
  for (const c of data ?? []) out[c.id] = c.name;
  return out;
}

async function loadAliases(sb: any, userId: string) {
  const { data, error } = await sb.from("merchant_aliases")
    .select("alias_key,friendly_name,hits")
    .eq("user_id", userId);
  if (error) return [];
  return (data ?? []).map((a: any) => ({
    alias_normalized: a.alias_key,
    canonical_name: a.friendly_name,
    confidence: Math.min(1, 0.5 + Number(a.hits ?? 1) / 20),
  }));
}

async function upsertChunks(sb: any, table: string, rows: any[], onConflict: string) {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from(table).upsert(rows.slice(i, i + 500), { onConflict });
    if (error) throw new Error(`${table}_upsert_failed:${error.message}`);
  }
}

function factRow(userId: string, f: RumoFact) {
  return {
    user_id: userId,
    series_key: f.series_key,
    label: f.label,
    scope: f.scope,
    category_id: f.category_id,
    direction: f.direction,
    split_week: f.split_week,
    detected_week: f.detected_week,
    before_weekly: f.before_weekly,
    after_weekly: f.after_weekly,
    rel_change: f.rel_change,
    monthly_delta: f.monthly_delta,
    next_12_months_delta: f.next_12_months_delta,
    weeks_persisted: f.weeks_persisted,
    baseline_weeks: f.baseline_weeks,
    stat: f.stat,
    driver: f.driver,
    p_value: f.p_value,
    uncategorized_share: f.uncategorized_share,
    confidence: f.confidence,
    confirmed: f.confirmed,
    shown_eligible: f.shown_eligible,
    tier: f.tier,
    data_gap: f.data_gap,
    cause: f.cause,
    verify_on: f.verify_on,
    engine_version: f.version,
    updated_at: new Date().toISOString(),
  };
}

async function loadUser(sb: any, userId: string, asOf: string) {
  const from = shiftDays(asOf, -730);
  const [txs, names, aliases] = await Promise.all([
    loadTransactions(sb, userId, from, asOf),
    loadCategoryNames(sb, userId),
    loadAliases(sb, userId),
  ]);
  return { txs, names, aliases };
}

async function runReplay(sb: any, userId: string, from: string, to: string) {
  const { txs, names } = await loadUser(sb, userId, to);
  const r = replayRumo({ txs, from, to, categoryNames: names });
  await sb.from("rumo_runs").insert({
    user_id: userId,
    kind: "replay",
    engine_version: RUMO_VERSION,
    as_of: to,
    summary: { ...r.summary, from, to, detections: r.detections },
  });
  return { user_id: userId, ok: true, mode: "replay", from, to, ...r.summary };
}

async function runUser(sb: any, userId: string, asOf: string) {
  const { txs, names, aliases } = await loadUser(sb, userId, asOf);
  const signals = buildRumoSignals({ txs, categoryNames: names, asOf });

  // 1. Sinais semanais.
  const signalRows = signals.series.flatMap((s) =>
    s.points.map((p) => ({
      user_id: userId,
      week_start: p.week_start,
      series_key: s.key,
      label: s.label,
      scope: s.scope,
      category_id: s.category_id,
      spend: p.spend,
      tx_count: p.tx_count,
      merchants: p.merchants,
      extraordinary: p.extraordinary,
      eligible: s.eligible,
      ineligible_reason: s.ineligible_reason,
      engine_version: RUMO_VERSION,
      updated_at: new Date().toISOString(),
    }))
  );
  await upsertChunks(sb, "rumo_weekly_signals", signalRows, "user_id,week_start,series_key");

  // 2. Mudanças desta semana.
  const facts = detectRumoFacts({ txs, asOf, categoryNames: names, aliases, signals });
  if (facts.length) {
    await upsertChunks(sb, "rumo_facts", facts.map((f) => factRow(userId, f)), "user_id,series_key,direction,split_week");
  }

  // 3. Conferência das mudanças vencidas.
  const { data: due } = await sb.from("rumo_facts")
    .select("id,series_key,detected_week,before_weekly,after_weekly")
    .eq("user_id", userId)
    .eq("status", "open")
    .lte("verify_on", asOf);
  let verified = 0;
  for (const row of (due ?? []) as any[]) {
    const v = verifyRumoFact({
      series_key: row.series_key,
      detected_week: row.detected_week,
      before_weekly: Number(row.before_weekly),
      after_weekly: Number(row.after_weekly),
    }, signals);
    if (v.status === "pending") continue;
    verified += 1;
    await sb.from("rumo_facts")
      .update({ status: v.status, verification: v, updated_at: new Date().toISOString() })
      .eq("id", row.id);
  }

  const summary = {
    weeks: signals.weeks.length,
    series: signals.series.length,
    eligible_series: signals.series.filter((s) => s.eligible).length,
    facts: facts.length,
    shown_eligible: facts.filter((f) => f.shown_eligible).length,
    verified,
  };
  await sb.from("rumo_runs").insert({ user_id: userId, kind: "shadow", engine_version: RUMO_VERSION, as_of: asOf, summary });
  return { user_id: userId, ok: true, ...summary };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!secret || !matchesAnySecret(secret, CRON_SECRETS)) return json({ ok: false, error: "unauthorized" }, 401);

  let body: { user_id?: unknown; mode?: unknown; as_of?: unknown; from?: unknown; to?: unknown } = {};
  try { body = await req.json(); } catch { /* corpo vazio */ }
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
  const started = Date.now();

  const { data: flag, error: flagError } = await sb.from("agent_runtime_flags")
    .select("enabled,pilot_user_ids")
    .eq("flag_name", FLAG)
    .maybeSingle();
  if (flagError) return json({ ok: false, error: `flag:${flagError.message}` }, 500);
  if (!flag?.enabled) return json({ ok: true, skipped: "flag_off" });

  const pilots: string[] = ((flag.pilot_user_ids ?? []) as string[]).filter((id) => UUID_RX.test(id));
  if (typeof body.user_id !== "string" || !pilots.includes(body.user_id)) {
    return json({ ok: false, error: "user_not_in_pilot" }, 400);
  }
  const userId = body.user_id;

  try {
    if (body.mode === "replay") {
      if (typeof body.from !== "string" || !DATE_RX.test(body.from) || typeof body.to !== "string" || !DATE_RX.test(body.to)) {
        return json({ ok: false, error: "replay_needs_from_to" }, 400);
      }
      const weeks = (Date.parse(body.to) - Date.parse(body.from)) / (7 * 86_400_000);
      if (!(weeks >= 0) || weeks > MAX_REPLAY_WEEKS) return json({ ok: false, error: "replay_window_too_long" }, 400);
      const r = await runReplay(sb, userId, body.from, body.to);
      return json({ ...r, duration_ms: Date.now() - started });
    }
    const asOf = typeof body.as_of === "string" && DATE_RX.test(body.as_of) ? body.as_of : todaySaoPaulo();
    const r = await runUser(sb, userId, asOf);
    return json({ ...r, as_of: asOf, duration_ms: Date.now() - started });
  } catch (e) {
    console.error("[rumo-tick] user failed", userId, String(e).slice(0, 300));
    return json({ ok: false, error: String(e).slice(0, 200) }, 500);
  }
});
