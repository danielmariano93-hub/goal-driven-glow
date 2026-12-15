// Respostas determinísticas de metas fechadas e hábitos (incidente de 02/12/2026). Módulo próprio para servir
// tanto ao formatador semântico quanto às leituras canônicas sem import circular.
// deno-lint-ignore-file no-explicit-any
const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

const MONTHS_PT = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const monthPt = (ym: string) => MONTHS_PT[Number(String(ym).slice(5, 7)) - 1] ?? ym;

/** Fechamento das metas de um mês (mesmos números do aviso de fechamento). */
export function formatGoalMonthResult(result: any): string | null {
  if (!result || result.engine !== "get_goal_month_result") return null;
  const name = monthPt(result.month);
  if (!result.closed) return `${name[0].toUpperCase()}${name.slice(1)} ainda não fechou. Para o mês atual, posso mostrar como estão as metas até agora.`;
  const goals = Array.isArray(result.goals) ? result.goals : [];
  if (!goals.length) return `Você não tinha metas de gasto ativas em ${name}.`;
  const savings = Number(result.savings_total ?? 0);
  const head = savings > 0
    ? `🎯 Em ${name}, você cumpriu *${result.met} de ${result.total}* metas e economizou *${BRL.format(savings)}* frente à sua referência.`
    : `🎯 Em ${name}, você cumpriu *${result.met} de ${result.total}* metas.`;
  const lines = goals.map((g: any) => g.met
    ? `• *${g.name}*: ${BRL.format(Number(g.actual))} de ${BRL.format(Number(g.limit))}${Number(g.savings) > 0 ? ` (economia de ${BRL.format(Number(g.savings))} frente à referência)` : ""}`
    : `• *${g.name}*: ${BRL.format(Number(g.actual))} de ${BRL.format(Number(g.limit))}, ${BRL.format(Number(g.actual) - Number(g.limit))} acima`);
  return [head, "", ...lines].join("\n");
}

/** Hábitos ativos, direto do cadastro. */
export function formatHabits(result: any): string | null {
  if (!result || result.engine !== "list_habits") return null;
  const habits = Array.isArray(result.habits) ? result.habits : [];
  if (!habits.length) return "Você ainda não tem hábitos cadastrados. Quer criar um?";
  const unit = (h: any) => h.quantity_target != null && h.quantity_unit
    ? `${String(h.quantity_target).replace(".", ",")} ${h.quantity_unit}`
    : h.weekly_target ? `${h.weekly_target}x por semana` : null;
  const lines = habits.map((h: any) => {
    const parts = [unit(h), h.cue ? String(h.cue).toLowerCase() : null].filter(Boolean);
    return `• *${h.title}*${parts.length ? `: ${parts.join(", ")}` : ""}`;
  });
  const word = habits.length === 1 ? "hábito ativo" : "hábitos ativos";
  const dup = Array.isArray(result.duplicates) && result.duplicates.length
    ? `\n\nObs.: "${result.duplicates[0]}" está cadastrado duas vezes; dá para apagar a cópia na tela de Hábitos.`
    : "";
  return [`🎯 Você tem ${habits.length} ${word}:`, "", ...lines].join("\n") + dup;
}
