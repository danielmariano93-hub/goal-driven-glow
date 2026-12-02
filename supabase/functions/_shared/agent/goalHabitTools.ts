// Leituras que faltavam na conversa (incidente de 02/12/2026):
//  - get_goal_month_result: "qual foi a economia de novembro com as metas?" caía na visão do mês ATUAL (o adaptador
//    descartava o período). Agora o mês fechado usa o MESMO cálculo do aviso de fechamento (closedMonthGoalResults).
//  - list_habits: "quais hábitos eu tenho?" não tinha ferramenta nenhuma; o modelo listou 2 de 5 hábitos a partir do
//    histórico. Agora a lista vem do banco (hb_habits ativos, sem título repetido).
// deno-lint-ignore-file no-explicit-any
import { today as localToday } from "../finance-core/ninoClock.ts";
import { closedMonthGoalResults, loadSpendingGoalContext } from "../spendingGoals/runtime.ts";
import type { ToolContext, ToolResult } from "./tools.ts";

const MONTH_RX = /^\d{4}-\d{2}$/;

function previousMonth(today: string): string {
  const [y, m] = today.slice(0, 7).split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

export async function get_goal_month_result(ctx: ToolContext, args?: { month?: string }): Promise<ToolResult> {
  try {
    const today = localToday();
    const month = MONTH_RX.test(String(args?.month ?? "")) ? String(args!.month) : previousMonth(today);
    if (month >= today.slice(0, 7)) {
      return { ok: true, result: { engine: "get_goal_month_result", month, closed: false, answer_format: { headline: null } } };
    }
    const sg = await loadSpendingGoalContext(ctx.sb, ctx.user_id, today);
    const closed = closedMonthGoalResults(sg, month);
    return {
      ok: true,
      result: {
        engine: "get_goal_month_result",
        formula_version: "goal_month_result.v1",
        month,
        closed: true,
        met: closed.met,
        total: closed.total,
        savings_total: closed.savings,
        goals: closed.summaries.map((s) => ({
          name: s.name, limit: s.limit, actual: s.actual, met: s.met,
          savings: s.savings != null && s.savings > 0 ? s.savings : 0,
        })),
      },
    };
  } catch (error) {
    return { ok: false, error: `goal_month_result_failed:${String((error as Error)?.message ?? error).slice(0, 160)}` };
  }
}

export async function list_habits(ctx: ToolContext): Promise<ToolResult> {
  try {
    const { data, error } = await ctx.sb.from("hb_habits")
      .select("id,title,kind,cue_text,quantity_target,quantity_unit,weekly_target,status,created_at")
      .eq("user_id", ctx.user_id)
      .eq("status", "active")
      .is("archived_at", null)
      .order("created_at", { ascending: true })
      .limit(50);
    if (error) throw error;
    const seen = new Map<string, any>();
    const duplicates: string[] = [];
    for (const row of (data ?? []) as any[]) {
      const key = String(row.title ?? "").trim().toLowerCase();
      if (!key) continue;
      if (seen.has(key)) { duplicates.push(String(row.title)); continue; }
      seen.set(key, row);
    }
    const habits = [...seen.values()].map((row) => ({
      title: String(row.title),
      cue: row.cue_text ? String(row.cue_text) : null,
      quantity_target: row.quantity_target == null ? null : Number(row.quantity_target),
      quantity_unit: row.quantity_unit ?? null,
      weekly_target: row.weekly_target == null ? null : Number(row.weekly_target),
      kind: row.kind ?? null,
    }));
    return { ok: true, result: { engine: "list_habits", formula_version: "habits_list.v1", count: habits.length, habits, duplicates } };
  } catch (error) {
    return { ok: false, error: `list_habits_failed:${String((error as Error)?.message ?? error).slice(0, 160)}` };
  }
}


/** Investimentos da pessoa, para reconhecer o destino do aporte pelo nome. */
export async function loadInvestmentChoices(sb: any, userId: string): Promise<Array<{ id: string; name: string }>> {
  const { data } = await sb.from("investments").select("id,name").eq("user_id", userId).order("name").limit(30);
  return ((data as any[]) ?? []).map((r) => ({ id: String(r.id), name: String(r.name ?? "") })).filter((r) => r.name);
}

/**
 * Rascunho de aporte em investimento (investment_contribution.v1). Sempre vira confirmação: mover dinheiro nunca é
 * automático. Conta: a única que a pessoa tem; com mais de uma, pede qual.
 */
export async function create_investment_contribution_draft(
  ctx: ToolContext,
  args: { amount: number; investment_id: string; investment_name: string; occurred_at?: string | null; evidence_ref?: Record<string, unknown> | null },
): Promise<ToolResult> {
  const amount = Number(args?.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "invalid_amount" };
  const { data: accounts } = await ctx.sb.from("accounts").select("id,name").eq("user_id", ctx.user_id).limit(10);
  const list = ((accounts as any[]) ?? []);
  if (list.length !== 1) return { ok: false, error: "account_required", result: { accounts: list.map((a) => a.name) } };
  const account = list[0];
  const occurred_at = /^\d{4}-\d{2}-\d{2}$/.test(String(args.occurred_at ?? "")) ? String(args.occurred_at) : localToday();
  const value = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(amount);
  const summary = `Aporte de ${value} em “${args.investment_name}”, saindo de ${account.name}, em ${occurred_at.split("-").reverse().join("/")}.`;
  const { data, error } = await ctx.sb.rpc("agent_upsert_draft", {
    p_user_id: ctx.user_id,
    p_conversation_id: ctx.conversation_id,
    p_kind: "investment_contribution",
    p_payload: {
      amount, investment_id: args.investment_id, investment_name: args.investment_name, account_id: account.id,
      occurred_at, ...(args.evidence_ref ? { evidence_ref: args.evidence_ref } : {}),
    },
    p_summary: summary,
    p_ttl_minutes: 30,
  });
  if (error || !data) return { ok: false, error: `draft_failed:${error?.message ?? "empty"}` };
  return { ok: true, result: { draft_id: String(data), summary, amount, investment_name: args.investment_name, account: account.name, occurred_at } };
}
