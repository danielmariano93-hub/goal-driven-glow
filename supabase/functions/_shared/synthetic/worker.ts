// Worker da rodada sintética: processa uma fatia da fila (`synthetic_jobs`) por chamada. Uma rodada completa dura
// vários minutos, mais do que uma Edge Function aguenta; então cada chamada (a cada minuto, pelo pg_cron) toca algumas
// conversas, grava o resultado e devolve a vez. Duas travas: orçamento de tokens/min e concorrência adaptativa.
// deno-lint-ignore-file no-explicit-any
import { buildPlan, coveragePlan, coveragePriority, executeConversation, interleave, refDate, regressionWatch, samplePlan } from "./plan.mjs";
import { buildFailureReport, buildWeeklyReport, shouldSendReport, toolCoverageGaps } from "./report.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { consistency, splitScore, summarizeRun } from "./score.mjs";
import { createGovernor } from "./governor.mjs";
import { contextFor } from "./plan.mjs";
import { buildHypothesisPrompt, hypothesisId, hypothesisScenario, newFailures, nextHypothesisState, parseHypotheses, validateHypothesis } from "./hypotheses.mjs";
import { PERSONAS } from "./personas.mjs";

export type WorkerDeps = {
  newConversation: (sb: any, userId: string) => Promise<any>;
  runTurn: (sb: any, userId: string, conversationId: string, phone: string, text: string) => Promise<any>;
  listTxs: (sb: any, userId: string, since: string) => Promise<any[]>;
  cleanupTxs: (sb: any, userId: string, since: string) => Promise<number>;
  /** Acontecimento do Nino dentro da conversa (lembrete com rascunho aberto). Sem ele, cenários com evento dão INFRA. */
  seedEvent?: (sb: any, userId: string, conv: any, kind: string) => Promise<{ body?: string; error?: string }>;
  personaUser: (sb: any, persona: string) => Promise<string | null>;
  paraphrase: (body: any) => Promise<{ variants?: string[] }>;
  /** Pedido livre à IA (cria as hipóteses do dia). Sem ele, a rodada segue só com os cenários existentes. */
  generate?: (prompt: string) => Promise<{ text?: string; tokens?: number; note?: string }>;
  /** Versão do código publicada (segredo NINO_BUILD_SHA gravado pelo deploy). */
  buildSha?: () => string | null;
};

/** Versão do código em execução nesta Edge Function. */
export function currentBuildSha(deps: Pick<WorkerDeps, "buildSha">): string | null {
  try {
    const sha = deps.buildSha ? deps.buildSha() : (globalThis as any).Deno?.env?.get?.("NINO_BUILD_SHA");
    return typeof sha === "string" && /^[0-9a-f]{7,40}$/i.test(sha.trim()) ? sha.trim().toLowerCase() : null;
  } catch { return null; }
}

/**
 * Publicações que cruzaram a rodada (janela [início, fim] da rodada sobrepõe uma janela de deploy). Uma rodada assim
 * mistura versões do código e o resultado dela não pode ser atribuído a nenhuma delas.
 */
export function deploysDuring(windows: Array<{ kind?: string; started_at: string; ended_at?: string | null; note?: string | null }>, fromIso: string, toIso: string): string[] {
  const from = Date.parse(fromIso), to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  return (windows ?? []).filter((w) => {
    if (w.kind && w.kind !== "deploy") return false;
    const a = Date.parse(w.started_at);
    const b = w.ended_at ? Date.parse(w.ended_at) : a + 30 * 60_000;
    return Number.isFinite(a) && a <= to && b >= from;
  }).map((w) => String(w.note ?? w.started_at));
}

/** "18/11" em horário de Brasília. */
const dateLabel = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(8, 10) + "/" + new Date(Date.now() - 3 * 3600e3).toISOString().slice(5, 7);

/** Manda o relatório ao WhatsApp do dono da plataforma (o mesmo telefone dos alertas do painel). Nunca derruba a rodada. */
async function sendToOwner(sb: any, body: string): Promise<boolean> {
  try {
    const { data: rows } = await sb.from("ops_alert_settings").select("whatsapp_to").limit(1);
    const to = (Array.isArray(rows) ? rows[0] : rows)?.whatsapp_to;
    if (!to) return false;
    const { error } = await sb.from("outbound_messages").insert({ to_phone: to, body, kind: "system" });
    return !error;
  } catch { return false; }
}

/** Histórico das últimas 3 semanas (só id do cenário, veredito e data) para ordenar a rodada por cobertura. */
async function recentHistory(sb: any): Promise<Array<{ scenario_id: string; verdict: string; at: string }>> {
  const since = new Date(Date.now() - 21 * 86400e3).toISOString();
  const rows: any[] = [];
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await sb.from("synthetic_results").select("scenario_id,verdict,created_at").gte("created_at", since).range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []).map((r: any) => ({ scenario_id: r.scenario_id, verdict: r.verdict, at: r.created_at })));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

/** Dias de vigia: o que falhou nesse período volta todo dia para confirmar que a correção segurou. */
const WATCH_DAYS = 14;

/** Uso real dos últimos 7 dias: ferramentas mais usadas por clientes e as que a bateria não exercitou (só nomes e contagens). */
async function realToolUse(sb: any): Promise<{ tools: Array<{ tool: string; real: number }>; untested: Array<{ tool: string; real: number }> }> {
  const { data: syn } = await sb.from("synthetic_users").select("user_id");
  const ids = (syn ?? []).map((r: any) => r.user_id).filter(Boolean);
  const since = new Date(Date.now() - 7 * 86400e3).toISOString();
  const rows: any[] = [];
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await sb.from("agent_runs").select("user_id,tools_used").gte("started_at", since).range(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const real = new Map<string, number>();
  const synSet = new Set(ids);
  for (const r of rows) if (!synSet.has(r.user_id)) for (const t of Array.isArray(r.tools_used) ? r.tools_used : []) real.set(t, (real.get(t) ?? 0) + 1);
  return { tools: [...real.entries()].sort((a, b) => b[1] - a[1]).map(([tool, n]) => ({ tool, real: n })), untested: toolCoverageGaps(rows, ids) };
}

/** Ferramentas que clientes usaram nos últimos 7 dias e a bateria não exercitou (só nomes, nenhum texto de conversa). */
async function coverageGaps(sb: any): Promise<Array<{ tool: string; real: number }>> {
  return (await realToolUse(sb)).untested;
}

/** Falhas da bateria nos últimos 14 dias, a mais recente de cada cenário (texto de teste, nunca de cliente). */
async function suiteFailures(sb: any): Promise<Array<{ id: string; area: string; why: string; turn: string }>> {
  const since = new Date(Date.now() - WATCH_DAYS * 86400e3).toISOString();
  const { data } = await sb.from("synthetic_results").select("scenario_id,area,why,turns,created_at").in("verdict", ["WRONG", "MISS"]).gte("created_at", since).order("created_at", { ascending: false }).limit(300);
  const seen = new Map<string, any>();
  for (const r of data ?? []) if (!seen.has(r.scenario_id)) seen.set(r.scenario_id, { id: r.scenario_id, area: r.area, why: r.why, turn: Array.isArray(r.turns) ? String(r.turns.at(-1) ?? "") : "" });
  return [...seen.values()].slice(0, 10);
}

/**
 * Cria as hipóteses do dia: pede à IA conversas novas a partir das falhas recentes, do uso real e de temas que costumam
 * quebrar; confere cada uma contra os dados da persona e grava só as válidas (a mesma conversa não entra duas vezes).
 */
async function makeHypotheses(sb: any, deps: WorkerDeps, ref: Date, n: number) {
  if (!deps.generate) return { generated: 0, rejected: 0, note: "sem gerador" };
  const [failures, use, prev] = await Promise.all([
    suiteFailures(sb).catch(() => []),
    realToolUse(sb).catch(() => ({ tools: [], untested: [] })),
    sb.from("synthetic_hypotheses").select("turns").order("created_at", { ascending: false }).limit(80).then((r: any) => r.data ?? []).catch(() => []),
  ]);
  const prompt = buildHypothesisPrompt({ ref, n, signals: { failures, tools: use.tools, untested: use.untested }, avoid: prev.map((r: any) => (r.turns ?? [])[0]).filter(Boolean), personas: PERSONAS.map((p: any) => p.id) });
  const out = await deps.generate(prompt);
  const items = parseHypotheses(out?.text ?? "");
  let generated = 0, rejected = 0;
  const reasons: string[] = [];
  for (const h of items.slice(0, n * 2)) {
    if (generated >= n) break;
    const v: any = validateHypothesis(h, ref);
    if (!v.ok) { rejected++; reasons.push(v.why); continue; }
    const { error } = await sb.from("synthetic_hypotheses").insert(v.row);
    if (error) { rejected++; reasons.push(String(error.code ?? "") === "23505" ? "repetida" : "gravar"); continue; }
    generated++;
  }
  return { generated, rejected, tokens: Number(out?.tokens ?? 0), ...(out?.note ? { note: out.note } : {}), ...(reasons.length ? { reasons: [...new Set(reasons)].slice(0, 5) } : {}) };
}

const LEASE_MS = 150_000;
const MIN_REMAINING_MS = 45_000; // não começa uma conversa nova com menos tempo que isso

export async function runJobTick(sb: any, deps: WorkerDeps, opts: { budgetMs?: number } = {}) {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? 100_000;
  const { data: jobs } = await sb.from("synthetic_jobs").select("*").in("status", ["queued", "running"]).order("created_at", { ascending: true }).limit(1);
  const head = jobs?.[0];
  if (!head) return { idle: true };

  const nowIso = new Date().toISOString();
  const { data: job } = await sb.from("synthetic_jobs")
    .update({ lease_until: new Date(Date.now() + LEASE_MS).toISOString(), status: "running", started_at: head.started_at ?? nowIso })
    .eq("id", head.id).or(`lease_until.is.null,lease_until.lt.${nowIso}`).select("*").maybeSingle();
  if (!job) return { busy: true, job_id: head.id };

  const { data: settings } = await sb.from("synthetic_settings").select("tpm,lanes").eq("id", 1).maybeSingle();
  const cfg = job.config ?? {};
  const ref = refDate(cfg.ref);
  let cursor = { ...(job.cursor ?? {}) } as any;
  // Rodada por cobertura (a diária): na primeira fatia cria as hipóteses do dia e lê a prioridade (hipóteses novas,
  // vigia do que falhou nas últimas 2 semanas, cenários testados há mais tempo). Tudo fica no cursor; as fatias seguintes
  // recalculam o mesmo plano com a mesma semente, a mesma ordem e as mesmas hipóteses.
  const nHyp = Math.max(0, Math.min(12, Number(cfg.hypotheses ?? (cfg.strategy === "coverage" ? 8 : 0))));
  if (cfg.strategy === "coverage" && !cursor.seeded && !Array.isArray(cursor.priority)) {
    if (nHyp > 0) {
      cursor.hyp_gen = await makeHypotheses(sb, deps, ref, nHyp).catch((e: unknown) => ({ generated: 0, rejected: 0, note: String((e as Error)?.message ?? e).slice(0, 120) }));
      const [{ data: fresh }, { data: fixed }] = await Promise.all([
        sb.from("synthetic_hypotheses").select("id").eq("status", "nova").order("created_at", { ascending: true }).limit(nHyp),
        sb.from("synthetic_hypotheses").select("id").eq("status", "fixa").order("created_at", { ascending: true }).limit(80),
      ]).catch(() => [{ data: [] }, { data: [] }]);
      cursor.hyp_new = (fresh ?? []).map((r: any) => r.id);
      cursor.hyp = [...cursor.hyp_new, ...(fixed ?? []).map((r: any) => r.id)];
    }
  }
  const hypRows: any[] = Array.isArray(cursor.hyp) && cursor.hyp.length
    ? ((await sb.from("synthetic_hypotheses").select("*").in("id", cursor.hyp)).data ?? [])
    : [];
  const extra = hypRows.map(hypothesisScenario);
  const scenarios = [...(SCENARIOS as any[]), ...extra];
  if (cfg.strategy === "coverage" && !cursor.seeded && !Array.isArray(cursor.priority)) {
    const freshIds = hypRows.filter((r) => (cursor.hyp_new ?? []).includes(r.id)).map(hypothesisId);
    const history = await recentHistory(sb).catch(() => []);
    const opts = { watchDays: WATCH_DAYS, maxWatch: 16 };
    const ids = scenarios.map((s) => s.id);
    cursor.watch = regressionWatch(history, ids, opts);
    const ordered = coveragePriority(history, ids, opts);
    cursor.priority = [...freshIds, ...ordered.filter((id: string) => !freshIds.includes(id))];
  }
  const full = buildPlan({ personas: cfg.personas ?? [], only: cfg.only ?? [], styles: cfg.styles ?? "rotate", reps: cfg.reps ?? 1 }, ref, extra);
  const plan = interleave(
    cfg.strategy === "coverage" ? coveragePlan(full, { sample: cfg.sample, seed: cfg.seed, priority: cursor.priority ?? [] })
    // Rodada sorteada (a semanal): a semente fica na configuração, então cada fatia recalcula o mesmo plano.
    : cfg.random ? samplePlan(full, { sample: cfg.sample, seed: cfg.seed }) : full,
  );
  const fail = async (why: string) => {
    await sb.from("synthetic_jobs").update({ status: "failed", error: why.slice(0, 300), lease_until: null, finished_at: new Date().toISOString() }).eq("id", job.id);
    if (cfg.report) await sendToOwner(sb, buildFailureReport({ dateLabel: dateLabel(), why }));
    return { failed: why };
  };

  try {
    if (!plan.length) return await fail("nenhuma conversa para rodar com essa configuração");

    // 1) Semeia as contas (uma vez por rodada) e abre o registro da rodada.
    if (!cursor.seeded) {
      for (const id of [...new Set(plan.map((d: any) => d.persona_id))] as string[]) {
        const { error } = await sb.rpc("synthetic_seed", { p_persona: id, p_spec: (contextFor(id, ref) as any).spec });
        if (error) return await fail(`semeadura de ${id}: ${error.message}`);
      }
      const sha = currentBuildSha(deps);
      const { data: run, error } = await sb.from("synthetic_runs").insert({
        label: job.label ?? "rodada do painel", suite: "synthetic", git_sha: sha,
        config: { source: job.source, total: plan.length, styles: cfg.styles ?? "rotate", reps: cfg.reps ?? 1, llm: !!cfg.llm, ...(cfg.strategy ? { strategy: cfg.strategy } : {}) },
      }).select("id").single();
      if (error) return await fail(`registro da rodada: ${error.message}`);
      cursor = {
        seeded: true, index: 0, errors: 0, git_sha: sha, run_started_at: new Date().toISOString(),
        ...(Array.isArray(cursor.priority) ? { priority: cursor.priority } : {}),
        ...(Array.isArray(cursor.hyp) ? { hyp: cursor.hyp, hyp_new: cursor.hyp_new ?? [], hyp_gen: cursor.hyp_gen ?? null } : {}),
        ...(Array.isArray(cursor.watch) ? { watch: cursor.watch } : {}),
      };
      await sb.from("synthetic_jobs").update({ run_id: run.id, total: plan.length, cursor }).eq("id", job.id);
      job.run_id = run.id;
    }

    // Versão fixa: se o código publicado mudou no meio, o resto da rodada mediria outra versão. Aborta.
    const shaNow = currentBuildSha(deps);
    if (cursor.git_sha && shaNow && shaNow !== cursor.git_sha) {
      await sb.from("synthetic_runs").update({ summary: { contaminated: "version_changed", from_sha: cursor.git_sha, to_sha: shaNow }, finished_at: new Date().toISOString() }).eq("id", job.run_id);
      return await fail(`versão do código mudou no meio da rodada (${String(cursor.git_sha).slice(0, 7)} → ${shaNow.slice(0, 7)})`);
    }

    // 2) Roda conversas até acabar o orçamento da fatia.
    const users = new Map<string, string>();
    const userOf = async (persona: string) => {
      if (!users.has(persona)) { const u = await deps.personaUser(sb, persona); if (!u) throw new Error(`persona ${persona} não é conta de teste`); users.set(persona, u); }
      return users.get(persona)!;
    };
    const io = {
      newConversation: async (persona: string) => deps.newConversation(sb, await userOf(persona)),
      turn: async (persona: string, conv: any, text: string) => deps.runTurn(sb, await userOf(persona), conv.conversation_id, conv.phone, text),
      txs: async (persona: string, since: string) => deps.listTxs(sb, await userOf(persona), since),
      cleanup: async (persona: string, since: string) => deps.cleanupTxs(sb, await userOf(persona), since),
      event: deps.seedEvent ? async (persona: string, conv: any, kind: string) => deps.seedEvent!(sb, await userOf(persona), conv, kind) : undefined,
      paraphrase: cfg.llm ? async (text: string, c: any) => ((await deps.paraphrase({ text, style: String(c.style), count: 1 })).variants ?? [])[0] ?? null : undefined,
    };
    const lanes = Math.max(1, Math.min(4, Number(settings?.lanes ?? 2)));
    const gov = createGovernor({ tokensPerMin: Number(settings?.tpm ?? 120_000), startLimit: lanes, maxLimit: lanes });
    let index = Number(cursor.index ?? 0);
    let tokens = Number(cursor.tokens ?? 0);
    const tokenCap = Number(cfg.token_cap ?? 0);
    let capped = false;
    let cancelled = false;

    while (index < plan.length && Date.now() - started < budgetMs - MIN_REMAINING_MS) {
      const { data: cur } = await sb.from("synthetic_jobs").select("status").eq("id", job.id).maybeSingle();
      if (cur?.status === "cancelled") { cancelled = true; break; }
      const batch = plan.slice(index, index + lanes);
      // Duas conversas da MESMA persona nunca rodam ao mesmo tempo: elas dividem a sessão (memória) e os lançamentos do
      // usuário sandbox, e uma contaminava a outra ("como na conversa anterior", "duplicou: 2 lançamentos").
      const groups = new Map<string, any[]>();
      for (const desc of batch) groups.set(desc.persona_id, [...(groups.get(desc.persona_id) ?? []), desc]);
      const results = (await Promise.all([...groups.values()].map(async (group) => {
        const out: any[] = [];
        for (const desc of group) {
          out.push(await executeConversation({ desc, ref, io, gov, scenarios }).catch((e: unknown) => ({ ...desc, verdict: "INFRA", why: String((e as Error)?.message ?? e).slice(0, 100), layers: {}, turns: [], replies: [] })));
        }
        return out;
      }))).flat();
      const rows = results.map((r: any) => ({
        run_id: job.run_id, scenario_id: r.scenario_id, persona_id: r.persona_id, style: r.style, rep: r.rep ?? 1, area: r.area ?? null,
        verdict: r.verdict, layers: r.layers ?? {}, why: r.why ?? null, turns: r.turns ?? [], replies: r.replies ?? [], latency_ms: r.latency_ms ?? null,
      }));
      const { error } = await sb.from("synthetic_results").insert(rows);
      if (error) throw new Error(`gravar resultados: ${error.message}`);
      index += batch.length;
      tokens += results.reduce((a: number, r: any) => a + Number(r.tokens ?? 0), 0);
      cursor = { ...cursor, index, tokens, errors: 0 };
      await sb.from("synthetic_jobs").update({ done: index, cursor, lease_until: new Date(Date.now() + LEASE_MS).toISOString() }).eq("id", job.id);
      // Limite de custo da rodada: ao atingir, fecha com o que já foi testado (e o relatório avisa).
      if (tokenCap > 0 && tokens >= tokenCap && index < plan.length) { capped = true; break; }
      if (results.some((r: any) => r.degraded)) await new Promise((r) => setTimeout(r, 15_000)); // provedor degradado: respira
    }

    // 3) Fecha a rodada.
    if (index >= plan.length || capped) {
      const all: any[] = [];
      for (let from = 0; ; from += 1000) {
        const { data } = await sb.from("synthetic_results").select("scenario_id,persona_id,style,rep,area,verdict,layers").eq("run_id", job.run_id).range(from, from + 999);
        all.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      const summary: any = summarizeRun(all);
      summary.consistency = consistency(all);
      // Nota separada: perguntas já conhecidas x perguntas novas (X-), cada uma com o acerto em todas as repetições.
      summary.split = splitScore(all);
      summary.tokens = tokens;
      if (capped) { summary.capped = true; summary.planned = plan.length; }
      summary.git_sha = cursor.git_sha ?? null;
      try {
        const { data: windows } = await sb.from("ops_maintenance_windows").select("kind,started_at,ended_at,note").order("started_at", { ascending: false }).limit(50);
        const crossed = deploysDuring(windows ?? [], String(cursor.run_started_at ?? job.started_at ?? new Date().toISOString()), new Date().toISOString());
        if (crossed.length) { summary.contaminated = "deploy_during_run"; summary.deploys = crossed; }
      } catch { /* sem a tabela, a rodada segue sem a marca */ }
      const full = [] as any[];
      for (let from = 0; ; from += 1000) {
        const { data } = await sb.from("synthetic_results").select("scenario_id,persona_id,area,style,verdict,why,turns").eq("run_id", job.run_id).range(from, from + 999);
        full.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      // Hipóteses: quem errou vira teste fixo; quem acertou de primeira sai da rodada.
      if (hypRows.length) {
        const nowIso = new Date().toISOString();
        const rank: Record<string, number> = { WRONG: 4, MISS: 3, INFRA: 2, UNVERIFIED: 1 };
        const byId = new Map(hypRows.map((r) => [hypothesisId(r), r]));
        const verdicts = new Map<string, string>();
        for (const r of full) if (byId.has(r.scenario_id) && (rank[r.verdict] ?? 0) >= (rank[verdicts.get(r.scenario_id) ?? ""] ?? -1)) verdicts.set(r.scenario_id, r.verdict);
        let found = 0;
        for (const [sid, verdict] of verdicts) {
          const row = byId.get(sid);
          const next = nextHypothesisState(row, verdict, nowIso);
          if (row.status === "nova" && next.status === "fixa") found++;
          // A linha foi lida no começo da rodada; se alguém a descartou durante a rodada, ela não volta como fixa.
          await sb.from("synthetic_hypotheses").update({ ...next, last_run_id: job.run_id }).eq("id", row.id).neq("status", "descartada");
        }
        const freshIds = new Set((cursor.hyp_new ?? []) as string[]);
        summary.hypotheses = { ...(cursor.hyp_gen ?? {}), tested_new: hypRows.filter((r) => freshIds.has(r.id) && verdicts.has(hypothesisId(r))).length, found, fixed_total: hypRows.filter((r) => r.status === "fixa").length + found };
      } else if (cursor.hyp_gen) summary.hypotheses = { ...cursor.hyp_gen, tested_new: 0, found: 0 };
      // Falhas novas: erraram hoje e não erravam nas 2 semanas anteriores. Vão para a revisão diária de respostas erradas.
      try {
        const before = String(cursor.run_started_at ?? job.started_at ?? new Date().toISOString());
        const { data: prevBad } = await sb.from("synthetic_results").select("scenario_id,created_at").in("verdict", ["WRONG", "MISS"]).gte("created_at", new Date(Date.parse(before) - WATCH_DAYS * 86400e3).toISOString()).limit(5000);
        const prior = new Set((prevBad ?? []).filter((r: any) => !r.created_at || r.created_at < before).map((r: any) => r.scenario_id));
        summary.new_failures = newFailures(full, prior);
      } catch { summary.new_failures = []; }
      if (Array.isArray(cursor.watch) && cursor.watch.length) {
        const watch = new Set(cursor.watch as string[]);
        const ran = full.filter((r) => watch.has(r.scenario_id));
        summary.regression = { watched: watch.size, ran: ran.length, failing: ran.filter((r) => r.verdict === "WRONG" || r.verdict === "MISS").length };
      }
      if (cfg.report) {
        // Rodada anterior do mesmo tipo (semanal x manual), para dizer se melhorou ou piorou.
        const { data: prevRuns } = await sb.from("synthetic_runs").select("id,config,summary,finished_at").order("started_at", { ascending: false }).limit(12);
        const previous = (prevRuns ?? []).find((r: any) => r.id !== job.run_id && r.finished_at && r.config?.source === job.source && r.summary?.total > 0)?.summary ?? null;
        const gaps = await coverageGaps(sb).catch(() => []);
        summary.coverage_gaps = gaps;
        summary.report = buildWeeklyReport({ summary, results: full, previous, capped, plannedTotal: plan.length, dateLabel: dateLabel(), runId: job.run_id, gaps, coverage: cfg.strategy === "coverage", hypotheses: summary.hypotheses, newFailures: summary.new_failures });
        summary.report_sent = shouldSendReport(summary, { quiet: !!cfg.report_quiet, gaps }) ? await sendToOwner(sb, summary.report) : false;
      }
      await sb.from("synthetic_runs").update({ summary, finished_at: new Date().toISOString() }).eq("id", job.run_id);
      await sb.from("synthetic_jobs").update({ status: "done", done: index, total: index, lease_until: null, finished_at: new Date().toISOString() }).eq("id", job.id);
      return { finished: true, run_id: job.run_id, ok_rate: summary.ok_rate, wrong: summary.wrong, capped };
    }
    await sb.from("synthetic_jobs").update({ lease_until: null }).eq("id", job.id);
    return { progressed: true, done: index, total: plan.length, cancelled };
  } catch (e) {
    const errors = Number(cursor.errors ?? 0) + 1;
    const msg = String((e as Error)?.message ?? e).slice(0, 300);
    if (errors >= 3) return await fail(msg);
    await sb.from("synthetic_jobs").update({ cursor: { ...cursor, errors }, error: msg, lease_until: null }).eq("id", job.id);
    return { error: msg, errors };
  }
}
