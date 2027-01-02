// Relatório da rodada de testes sintéticos, em texto curto para o WhatsApp do dono da plataforma.
// Função pura: recebe o resumo da rodada e os resultados e devolve a mensagem. Quem envia é o worker.

const pct = (x) => `${Math.round(Number(x ?? 0) * 1000) / 10}`.replace(".", ",");
const clip = (t, n) => { const s = String(t ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const MAX_LEN = 1500;

/** Agrupa as respostas erradas por cenário: quantas vezes, em qual área, o motivo e uma pergunta de exemplo. */
export function groupFailures(results) {
  const g = new Map();
  for (const r of results) {
    if (r.verdict !== "WRONG") continue;
    const e = g.get(r.scenario_id) ?? { id: r.scenario_id, area: r.area ?? null, n: 0, whys: new Map(), example: null, styles: new Set() };
    e.n++;
    if (r.why) e.whys.set(r.why, (e.whys.get(r.why) ?? 0) + 1);
    if (!e.example && Array.isArray(r.turns) && r.turns.length) e.example = String(r.turns.at(-1)); // a fala que falhou, não a abertura
    if (r.style) e.styles.add(r.style);
    g.set(r.scenario_id, e);
  }
  return [...g.values()].sort((a, b) => b.n - a.n || String(a.id).localeCompare(String(b.id)));
}

/**
 * @param {object} a
 * @param {object} a.summary   resumo da rodada (summarizeRun)
 * @param {object[]} a.results resultados (scenario_id, area, verdict, why, turns, style)
 * @param {object|null} a.previous resumo da rodada anterior do mesmo tipo, se houver
 * @param {boolean} a.capped   parou antes do fim por atingir o limite de tokens
 * @param {number} a.plannedTotal conversas sorteadas no início
 * @param {string} a.dateLabel data da rodada, ex.: "18/11"
 * @param {string} a.runId id da rodada
 */
/** Nome em português das ferramentas que mais aparecem no uso real (o resto sai com o nome técnico). */
const TOOL_LABEL = {
  get_goal_strategy: "próximo passo / plano de uma meta",
  get_category_goal_strategy: "plano de uma meta de gasto",
  get_goals_overview: "resumo das metas",
  get_goal_month_result: "fechamento das metas do mês",
  analyze_spending: "gastos por período",
  compare_periods: "comparação de períodos",
  get_financial_snapshot: "resumo financeiro",
  list_period_transactions: "lista de lançamentos",
  create_transaction_draft: "registrar lançamento",
  forecast_month_close: "projeção do fim do mês",
  project_goal_completion: "projeção de meta",
  get_next_best_action: "próxima melhor ação",
  list_habits: "hábitos",
};
export const toolLabel = (t) => TOOL_LABEL[t] ?? t;

/**
 * O que clientes usaram e a bateria não testou na janela. `rows`: [{ user_id, tools_used }] do agent_runs;
 * `syntheticIds`: contas de teste. Devolve [{ tool, real }] em ordem de uso real. Só nomes de ferramenta, nenhum texto.
 */
export function toolCoverageGaps(rows = [], syntheticIds = []) {
  const syn = new Set(syntheticIds);
  const real = new Map(), tested = new Set();
  for (const r of rows) {
    for (const t of Array.isArray(r.tools_used) ? r.tools_used : []) {
      if (syn.has(r.user_id)) tested.add(t);
      else real.set(t, (real.get(t) ?? 0) + 1);
    }
  }
  return [...real.entries()].filter(([t]) => !tested.has(t)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tool, n]) => ({ tool, real: n }));
}

/**
 * Rodada diária fica em silêncio quando está tudo bem (o relatório fica salvo no painel). Manda quando há resposta errada,
 * falha interna, acerto abaixo de 90% ou algo que clientes usam e a bateria não cobre. A semanal/manual sempre manda.
 */
export function shouldSendReport(summary, { quiet = false, gaps = [] } = {}) {
  if (!quiet) return true;
  return Number(summary?.wrong ?? 0) > 0 || Number(summary?.infra ?? 0) > 0 || Number(summary?.ok_rate ?? 1) < 0.9 || gaps.length > 0
    || (summary?.new_failures?.length ?? 0) > 0 || Number(summary?.hypotheses?.found ?? 0) > 0;
}

export function buildWeeklyReport({ summary, results = [], previous = null, capped = false, plannedTotal, dateLabel, runId, gaps = [], coverage = false, hypotheses = null, newFailures = [] }) {
  const total = Number(summary?.total ?? results.length);
  const wrong = Number(summary?.wrong ?? 0);
  const infra = Number(summary?.infra ?? 0);
  const miss = Number(summary?.by?.MISS ?? 0);
  const rate = summary?.ok_rate ?? (total ? Number(summary?.ok ?? 0) / total : 0);
  const lines = [];
  const head = `Relatório dos testes do Nino${dateLabel ? ` (${dateLabel})` : ""}`;
  lines.push(head);
  lines.push(`${plural(total, "conversa simulada", "conversas simuladas")}, ${coverage ? "passando por todos os assuntos antes de repetir (primeiro os que falharam e os testados há mais tempo)" : "sorteadas entre perfis, assuntos e jeitos de escrever"}${capped && plannedTotal ? ` (parei em ${total} de ${plannedTotal} por atingir o limite de custo)` : ""}.`);

  if (wrong === 0 && infra === 0) {
    lines.push("", `Nenhuma resposta errada. ${pct(rate)}% das conversas foram certas.`);
  } else {
    lines.push("", `${plural(wrong, "resposta errada", "respostas erradas")} de ${total} (${pct(rate)}% certas).`);
  }
  // Nota separada (split_score.v1): o que já foi corrigido x perguntas novas. A distância entre as duas mostra se as
  // correções valem para a regra ou só para a frase que falhou.
  const split = summary?.split;
  if (split?.fixas?.rows && split?.novas?.rows) {
    const part = (g, label) => `${label} ${pct(g.ok_rate)}%${g.pass_all_rate != null ? ` (${pct(g.pass_all_rate)}% certas em todas as repetições)` : ""}`;
    lines.push(`${part(split.fixas, "Perguntas já conhecidas:")}; ${part(split.novas, "perguntas novas:")}.`);
  }
  if (summary?.contaminated === "deploy_during_run") {
    lines.push("", "Atenção: houve publicação de código durante a rodada. O resultado mistura versões e não vale como medida.");
  }
  if (previous && Number.isFinite(Number(previous.ok_rate)) && !previous.contaminated) {
    const diff = Math.round((rate - Number(previous.ok_rate)) * 1000) / 10;
    const trend = Math.abs(diff) < 0.5 ? "estável" : diff > 0 ? `melhorou ${pct(diff / 100)} ponto(s)` : `piorou ${pct(-diff / 100)} ponto(s)`;
    lines.push(`Rodada anterior: ${pct(previous.ok_rate)}% certas, ${plural(Number(previous.wrong ?? 0), "errada", "erradas")}. Agora ${trend}.`);
  }

  // O ciclo do dia: o que foi corrigido nas últimas 2 semanas foi reconferido, e perguntas novas foram criadas.
  const reg = summary?.regression;
  if (reg?.ran) lines.push("", `Reconferi ${plural(reg.ran, "conversa", "conversas")} de assuntos que falharam nas últimas 2 semanas: ${reg.failing ? `${reg.failing} ainda com erro` : "todas certas"}.`);
  if (hypotheses && (hypotheses.tested_new || hypotheses.generated)) {
    const n = Number(hypotheses.tested_new ?? 0), f = Number(hypotheses.found ?? 0);
    lines.push(`Perguntas novas criadas hoje: ${n} testadas${f ? `, ${plural(f, "achou erro e virou teste fixo", "acharam erro e viraram testes fixos")}` : ", nenhuma achou erro"}.`);
  }
  if (newFailures.length) {
    lines.push("", `Erros novos (não aconteciam nas 2 semanas anteriores): ${newFailures.slice(0, 4).map((x) => x.scenario_id).join(", ")}${newFailures.length > 4 ? ` e mais ${newFailures.length - 4}` : ""}. Vão para a revisão de respostas erradas.`);
  }

  const groups = groupFailures(results);
  if (groups.length) {
    lines.push("", "Onde errou:");
    for (const gr of groups.slice(0, 5)) {
      const why = [...gr.whys.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      lines.push(`• ${gr.id}${gr.area ? ` (${gr.area})` : ""}, ${gr.n}x${why ? `: ${clip(why, 90)}` : ""}`);
      if (gr.example) lines.push(`  ex.: “${clip(gr.example, 90)}”`);
    }
    if (groups.length > 5) lines.push(`… e mais ${plural(groups.length - 5, "cenário", "cenários")} com erro.`);
  }
  const extra = [];
  if (miss) extra.push(`${plural(miss, "conversa", "conversas")} incompletas (pediu esclarecimento, recusou ou faltou parte do pedido)`);
  if (infra) extra.push(`${plural(infra, "falha interna", "falhas internas")} (a resposta nem chegou a ser avaliada)`);
  if (extra.length) lines.push("", `Também: ${extra.join("; ")}.`);

  if (gaps.length) {
    lines.push("", `Clientes usaram e a bateria não testou: ${gaps.slice(0, 4).map((g) => `${toolLabel(g.tool)} (${g.real}x)`).join("; ")}. Vale criar cenário para isso.`);
  }

  if (groups.length) {
    lines.push("", `Para corrigir, me peça: "corrigir ${groups.slice(0, 3).map((x) => x.id).join(", ")}".`);
  } else if (!extra.length) {
    lines.push("", "Nada para corrigir nesta rodada.");
  }
  if (runId) lines.push(`Detalhes: Admin > Qualidade das respostas, rodada ${String(runId).slice(0, 8)}.`);
  let text = lines.join("\n");
  if (text.length > MAX_LEN) text = `${text.slice(0, MAX_LEN - 1)}…`;
  return text;
}

/** Mensagem curta para a rodada que não terminou. */
export function buildFailureReport({ dateLabel, why }) {
  return [`Relatório dos testes do Nino${dateLabel ? ` (${dateLabel})` : ""}`, "", "A rodada de testes não terminou.", `Motivo: ${clip(why, 160) || "falha desconhecida"}.`, "Os testes não rodaram por inteiro; vale abrir Admin > Qualidade das respostas e rodar de novo."].join("\n");
}
