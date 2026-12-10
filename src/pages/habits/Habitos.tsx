import { MAX_ACTIVE_HABITS } from "@/lib/habits/limits";
import { Link } from "react-router-dom";
import { Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader, PhaseChip } from "@/components/hb/ui";
import { HabitTile, SectionLabel } from "@/components/hb/kit";
import { paceOf, paceTone } from "@/lib/habits/present";
import { targetText } from "@/lib/habits/present";
import { useGoals, useHabitViews, type HabitView } from "@/lib/habits/api";

export { MAX_ACTIVE_HABITS };

const cadence = (v: HabitView): string => {
  const h = v.habit;
  switch (v.form) {
    case "amount": case "duration": case "time": case "ceiling": return targetText(v);
    case "value": return "Acompanhar valor";
    case "project": return v.project ? v.project.title : "Projeto";
    case "steps": return `Rotina de ${v.steps.length} passos`;
    case "recurring": return `A cada ${h.interval_days} dias`;
    case "weekly": return `${h.weekly_target}x por semana`;
    default: return h.days_of_week && h.days_of_week.length > 0 && h.days_of_week.length < 7 ? `${h.days_of_week.length} dias por semana` : "Todo dia";
  }
};

const pct = (n: number | null) => (n == null ? "-" : `${Math.round(n * 100)}%`);

export default function Habitos() {
  const { views, paused, quitViews, activeCount, isLoading, today } = useHabitViews();
  const full = activeCount >= MAX_ACTIVE_HABITS;
  const goals = useGoals();
  return (
    <div className="px-4">
      <PageHeader
        title="Hábitos"
        subtitle={activeCount > 0 ? `${activeCount} de ${MAX_ACTIVE_HABITS} ativos` : "Comece com um só"}
        right={
          <Button asChild={!full} disabled={full} size="sm" className="mt-1 h-11 rounded-full px-4">
            {full ? <span>Limite de {MAX_ACTIVE_HABITS}</span> : <Link to="/h/novo"><Plus className="mr-1 h-4 w-4" aria-hidden="true" /> Novo</Link>}
          </Button>
        }
      />
      {isLoading ? (
        <div className="grid min-h-[40vh] place-items-center"><Loader2 className="h-6 w-6 animate-spin text-primary" aria-label="Carregando" /></div>
      ) : activeCount === 0 && paused.length === 0 ? (
        <div className="rounded-2xl border border-border/60 bg-card p-6 text-center shadow-card">
          <p className="font-display text-lg font-semibold">Nenhum hábito ainda</p>
          <p className="mx-auto mt-1 max-w-xs text-sm leading-5 text-muted-foreground">Escolha um pequeno, ligado a algo que você já faz todo dia.</p>
          <Button asChild className="mt-4 rounded-full"><Link to="/h/novo">Criar um hábito</Link></Button>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {views.map((v) => {
            const pace = paceOf(v, today ?? "");
            const weekly = v.summary.model === "weekly";
            const enough = v.summary.closed_count >= (weekly ? 2 : 7);
            const streak = v.summary.streak;
            return (
              <li key={v.habit.id}>
                <Link to={`/h/habito/${v.habit.id}`} state={{ from: "/h/habitos" }} className="flex items-center gap-3 rounded-2xl border border-border/60 bg-card p-3.5 shadow-card transition-colors hover:bg-muted/50">
                  <HabitTile title={v.habit.title} form={v.form} area={v.habit.area} size={42} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-display text-[14px] font-semibold leading-5 tracking-[-0.01em]">{v.habit.title}</p>
                    <p className="truncate text-[12px] leading-[17px] text-muted-foreground">{cadence(v)}{v.habit.cue_text ? ` · ${v.habit.cue_text}` : ""}</p>
                    <p className="mt-0.5 truncate text-[12px] leading-4 text-muted-foreground">
                      {streak > 0 ? <><b className="font-semibold text-foreground">{streak}</b> {weekly ? (streak === 1 ? "semana seguida" : "semanas seguidas") : streak === 1 ? "dia seguido" : "dias seguidos"}</> : "Sem sequência ainda"}
                      {enough ? <> · <b className="font-semibold text-foreground">{pct(v.summary.adherence30)}</b> em 30 dias</> : null}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    {pace ? <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${paceTone(pace.state)}`}>{pace.state === "met" ? "Meta batida" : pace.state === "on_track" ? "Em dia" : pace.state === "due_today" ? "Hoje é dia" : pace.state === "behind" ? "Atrasado" : "Fora de alcance"}</span> : v.summary.phase !== "starting" ? <PhaseChip phase={v.summary.phase} /> : null}
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {!isLoading ? (
        <>
          <SectionLabel>Objetivos</SectionLabel>
          {goals.data && goals.data.goals.length > 0 ? (
            <ul className="flex flex-col gap-2.5">
              {goals.data.goals.map((g) => (
                <li key={g.id}>
                  <Link to={`/h/objetivo/${g.id}`} className="flex items-center justify-between gap-3 rounded-2xl border border-border/60 bg-card p-3.5 shadow-card transition-colors hover:bg-muted/50">
                    <div className="min-w-0">
                      <p className="truncate font-display text-[14px] font-semibold leading-5 tracking-[-0.01em]">{g.title}</p>
                      <p className="truncate text-[12px] leading-[17px] text-muted-foreground">{g.measures.length} {g.measures.length === 1 ? "medida" : "medidas"} · {g.habit_ids.length} {g.habit_ids.length === 1 ? "hábito" : "hábitos"}</p>
                    </div>
                    <span className="shrink-0 text-[12px] font-medium text-primary">Ver</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-1 text-[12px] leading-[18px] text-muted-foreground">Perder peso ou ganhar massa são metas, não hábitos. Crie um objetivo para acompanhar as medidas e ligar os hábitos que levam até ele.</p>
          )}
          {(goals.data?.goals.length ?? 0) < 3 ? <Button asChild variant="outline" className="mt-2.5 h-11 w-full rounded-full text-[14px] font-medium"><Link to="/h/objetivo/novo"><Plus className="mr-1 h-4 w-4" aria-hidden="true" />Novo objetivo</Link></Button> : null}
        </>
      ) : null}
      {quitViews.length > 0 ? (
        <>
          <SectionLabel>Largando</SectionLabel>
          <ul className="flex flex-col gap-3">
            {quitViews.map((q) => (
              <li key={q.habit.id}>
                <Link to={`/h/largar/${q.habit.id}`} className="flex items-center justify-between gap-3 rounded-2xl border border-border/60 bg-card p-4 shadow-card">
                  <div className="min-w-0"><p className="truncate font-display text-[17px] font-semibold leading-6">{q.habit.title}</p><p className="text-xs text-muted-foreground">recorde {q.stats.best} {q.stats.best === 1 ? "dia" : "dias"}</p></div>
                  <p className="shrink-0 font-display text-2xl font-semibold tabular-nums">{q.stats.days_clean}<span className="ml-1 text-xs font-semibold text-muted-foreground">dias sem</span></p>
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {paused.length > 0 ? (
        <>
          <SectionLabel>Pausados</SectionLabel>
          <ul className="flex flex-col gap-2">
            {paused.map((v) => (
              <li key={v.habit.id}><Link to={`/h/habito/${v.habit.id}`} state={{ from: "/h/habitos" }} className="block rounded-2xl border border-border/60 bg-card p-4 text-muted-foreground shadow-card"><p className="truncate font-display text-base font-semibold">{v.habit.title}</p><p className="text-xs">Pausado. Toque para retomar.</p></Link></li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
