// GERADO POR scripts/sync-habits-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/habits/engine/<module>.ts (habits_contract.v1)
// "Como está o seu dia" dos hábitos: uma conta só, usada pela Home (anel "em dia hoje") e pela resposta do Nino no
// WhatsApp, para os dois NUNCA divergirem. Antes a Home contava diários + cada semanal (ex.: 1/6) e o WhatsApp contava
// só os diários (ex.: 1/4): o mesmo dia aparecia com números diferentes.
import { weekPace } from "./pace.ts";

/** Forma mínima que serve tanto à HabitView da tela quanto à View das edge functions. */
export interface StandingView {
  form?: string | null;
  def?: { form?: string | null } | null;
  habit: { started_on: string; kind: string; title?: string };
  summary: {
    model: string;
    today: { outcome: string };
    week?: { week_start: string; target: number; count: number } | null;
    streak: number;
  };
}

const formOf = (v: StandingView): string | null => v.form ?? v.def?.form ?? null;

/** Um hábito (diário ou semanal marcado hoje) conta como feito no dia. */
export function countsDone(v: StandingView): boolean {
  const o = v.summary.today.outcome;
  if (o === "done") return true;
  const form = formOf(v);
  return o === "minimum" && (form === "check" || form === "weekly");
}

/** Hábito semanal "em dia" no ritmo (meta batida ou dentro do ritmo). */
function weeklyOnTrack(v: StandingView, today: string): boolean {
  const w = v.summary.week;
  if (v.summary.model !== "weekly" || !w) return false;
  const o = v.summary.today.outcome;
  const p = weekPace(w, v.habit.started_on, today, v.habit.kind === "do_weekly_count", o === "done" || o === "minimum");
  return p.state === "met" || p.state === "on_track";
}

export interface TodayStanding {
  done: number;
  total: number;
  remaining: number;
  /** Itens ainda pendentes hoje (diários não feitos + semanais fora do ritmo), na ordem da lista. */
  pending: StandingView[];
}

/**
 * Conta do dia: diários previstos hoje (sem teto, sem folga) + cada hábito semanal como um item.
 * "Feito" = diário resolvido + semanal no ritmo. Mesma regra da Home (`src/pages/habits/Hoje.tsx`).
 */
export function todayStanding(views: StandingView[], today: string): TodayStanding {
  const daily = views.filter((v) => v.summary.model === "daily");
  const dueToday = daily.filter((v) => v.summary.today.outcome !== "not_expected");
  // Teto ("no máximo") só fecha no fim do dia, então não entra na conta de "feitos hoje".
  const counted = dueToday.filter((v) => formOf(v) !== "ceiling" && v.summary.today.outcome !== "rest");
  const weeklyAll = views.filter((v) => v.summary.model === "weekly");

  const dailyDone = counted.filter(countsDone);
  const weeklyDone = weeklyAll.filter((v) => weeklyOnTrack(v, today));

  const total = counted.length + weeklyAll.length;
  const done = dailyDone.length + weeklyDone.length;
  const pending = [
    ...counted.filter((v) => !countsDone(v)),
    ...weeklyAll.filter((v) => !weeklyOnTrack(v, today)),
  ];
  return { done, total, remaining: Math.max(0, total - done), pending };
}
