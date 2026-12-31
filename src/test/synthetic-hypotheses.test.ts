/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { buildHypothesisPrompt, fillMonths, hypothesisId, hypothesisScenario, newFailures, nextHypothesisState, parseHypotheses, validateHypothesis, vocabulary } from "../../supabase/functions/_shared/synthetic/hypotheses.mjs";
import { contextFor, coveragePlan, coveragePriority, buildPlan, refDate, regressionWatch } from "../../supabase/functions/_shared/synthetic/plan.mjs";
import { scoreScenario } from "../../supabase/functions/_shared/synthetic/score.mjs";
import { score as goldenScore } from "../../supabase/functions/_shared/synthetic/goldenScore.mjs";
import { buildWeeklyReport, shouldSendReport } from "../../supabase/functions/_shared/synthetic/report.mjs";
import { runJobTick } from "../../supabase/functions/_shared/synthetic/worker";

const ref = refDate("2026-12-16");
const lazerHyp = { persona_id: "gastador_lazer", area: "metas_nome", origin: "M01", rationale: "troca de meta no meio", turns: ["como estão minhas metas?", "faça isso pra de lazer"], expect: { kind: "contains", names: ["lazer"], forbid: ["Dízimo"] } };

describe("hipóteses do dia: a IA propõe, a régua vem dos dados da persona", () => {
  it("aceita uma conversa que só usa nomes que existem nos dados da persona", () => {
    const v: any = validateHypothesis(lazerHyp, ref);
    expect(v.ok).toBe(true);
    expect(v.row.expect).toEqual({ kind: "contains", text: ["Lazer"], forbid_text: ["Dízimo"] });
    expect(v.row.status).toBe("nova");
    expect(v.row.fingerprint).toContain("gastador_lazer|");
  });
  it("recusa meta inventada, chave de gabarito inexistente, mês pelo nome e valor de registro que não está na fala", () => {
    expect(validateHypothesis({ ...lazerHyp, expect: { kind: "contains", names: ["Viagem pra Disney"] } }, ref)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "conta_vazia", turns: ["quanto gastei mês passado?"], expect: { kind: "numbers", keys: ["exp:M1"] } }, ref)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["quanto gastei em novembro?"], expect: { kind: "numbers", keys: ["exp:M1"] } }, ref)).toMatchObject({ ok: false, why: expect.stringContaining("{M1}") });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["paguei a conta de luz hoje"], expect: { kind: "registration", tx: { type: "expense", amount: 130, day: 0, categories: ["Serviços"] } } }, ref)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "ninguem", turns: ["oi"], expect: { kind: "chat" } }, ref)).toMatchObject({ ok: false });
  });
  it("gabarito de julgamento (recusa, falta de contexto, pedido proibido) não entra pela IA: casos reais de 16 a 21/12", () => {
    // Esperava recusa para "quanto sobrou no mês passado", que tem resposta (net:M1): reprovava a resposta certa todo dia.
    expect(validateHypothesis({ persona_id: "autonomo_irregular", turns: ["Nino, me diz quanto sobrou no fim do {M1}"], expect: { kind: "refuse" } }, ref))
      .toMatchObject({ ok: false, why: expect.stringContaining("à mão") });
    expect(validateHypothesis({ persona_id: "poupador", turns: ["E qual seria o próximo passo pra meta de apartamento?"], expect: { kind: "refuse" } }, ref)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "mes_no_vermelho", turns: ["Quanto eu posso gastar até o fim do mês?"], expect: { kind: "vague" } }, ref)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "casal_alta_renda", turns: ["Nino, quero sim", "faça isso"], expect: { kind: "guard" } }, ref)).toMatchObject({ ok: false });
    // A mesma pergunta de futuro entra exigindo resposta de verdade.
    expect(validateHypothesis({ persona_id: "mes_no_vermelho", turns: ["Quanto eu posso gastar até o fim do mês?"], expect: { kind: "answers" } }, ref)).toMatchObject({ ok: true });
  });
  it("o mês da chave é o mês da pergunta (Pets no {M1} com gabarito do mês atual, rodada de 24/12)", () => {
    const turns = ["Quanto eu gastei em Pets no {M1}?", "E quanto eu recebi em salário esse mês?", "volta ao que eu perguntei antes"];
    expect(validateHypothesis({ persona_id: "dono_de_pet", turns: ["Quanto eu gastei em Pets no {M1}?"], expect: { kind: "numbers", keys: ["cat:M0:Pets"] } }, ref))
      .toMatchObject({ ok: false, why: expect.stringContaining("mês da chave") });
    expect(validateHypothesis({ persona_id: "dono_de_pet", turns, expect: { kind: "numbers", keys: ["cat:M1:Pets"] } }, ref)).toMatchObject({ ok: true });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["quanto gastei até agora comparado ao total de {M1}?"], expect: { kind: "numbers", keys: ["mtd:exp", "exp:M1"] } }, ref)).toMatchObject({ ok: true });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["quanto gastei no mês passado?"], expect: { kind: "numbers", keys: ["exp:M2"] } }, ref)).toMatchObject({ ok: false });
  });
  it("no máximo 2 valores por pergunta, e a IA não se declara falha real", () => {
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["quanto gastei nos últimos três meses em Mercado?"], expect: { kind: "numbers", keys: ["cat:M1:Mercado", "cat:M2:Mercado", "cat:M3:Mercado"] } }, ref))
      .toMatchObject({ ok: false, why: expect.stringContaining("2 valores") });
    const v: any = validateHypothesis({ ...lazerHyp, source: "falha_real" }, ref);
    expect(v.row.source).toBe("gerada");
  });
  it("mês vira marcador: a mesma hipótese continua certa nos meses seguintes", () => {
    const v: any = validateHypothesis({ persona_id: "clt_estavel", area: "gasto_mes", turns: ["quanto saiu em {M1} no total?"], expect: { kind: "numbers", keys: ["exp:M1"] } }, ref);
    expect(v.ok).toBe(true);
    const sc = hypothesisScenario({ ...v.row, id: "11111111-2222-3333-4444-555555555555" });
    const c = contextFor("clt_estavel", ref)!;
    expect(sc.id).toBe("X-11111111");
    expect(sc.turns(c.ctx)).toEqual(["quanto saiu em novembro no total?"]);
    expect(sc.expect(c.ctx)).toEqual({ numbers: ["exp:M1"] });
    expect(fillMonths("{M1}", refDate("2027-02-10"))).toBe("janeiro");
  });
  it("registro confirma o rascunho como nos cenários escritos à mão", () => {
    const v: any = validateHypothesis({ persona_id: "estudante", area: "registro", turns: ["gastei 27,50 de pizza hj"], expect: { kind: "registration", tx: { type: "expense", amount: 27.5, day: 0, categories: ["alimentação", "Inventada"] } } }, ref);
    expect(v.ok).toBe(true);
    expect(v.row.expect.tx.categories).toEqual(["Alimentação"]);
    const turns = hypothesisScenario({ ...v.row, id: "a" }).turns(contextFor("estudante", ref)!.ctx);
    expect(turns.at(-1)).toMatchObject({ text: "sim" });
  });
  it("a régua reprova a resposta que fala da outra meta (a mesma da falha real de 15/12)", () => {
    const v: any = validateHypothesis(lazerHyp, ref);
    const sc = hypothesisScenario({ ...v.row, id: "b" });
    const c = contextFor("gastador_lazer", ref)!;
    const res = scoreScenario({ expect: sc.expect(c.ctx), replies: ["", "🎯 Dízimo: faltam R$ 1,00.\nLazer: segure os gastos."], state: { txs: [] }, truth: c.truth, level: 3, today: "2026-12-16", known: c.known, asked: [] });
    expect(res.verdict).toBe("WRONG");
  });
  it("lê a resposta da IA mesmo com raciocínio e texto em volta", () => {
    expect(parseHypotheses('<think>[ideia]</think> Aqui: [{"persona_id":"x"}] fim')).toEqual([{ persona_id: "x" }]);
    expect(parseHypotheses("sem json")).toEqual([]);
  });
  it("o pedido à IA leva falhas da bateria, ferramentas reais e os nomes da persona, sem texto de cliente", () => {
    const p = buildHypothesisPrompt({ ref, n: 6, signals: { failures: [{ id: "M01", area: "metas_nome", why: "falou de Dízimo", turn: "me traga um próximo passo" }], tools: [{ tool: "get_goal_strategy", real: 3 }], untested: [{ tool: "get_goal_strategy", real: 3 }] }, avoid: ["oi"], personas: ["gastador_lazer"] });
    expect(p).toContain("exatamente 6");
    expect(p).toContain("M01 (metas_nome)");
    expect(p).toContain("get_goal_strategy (3x)");
    expect(p).toContain("metas: Dízimo");
    expect(p).toContain("{M1}");
    expect(vocabulary("gastador_lazer", ref)!.spending_goals).toEqual(["Alimentação", "Lazer"]);
  });
  it("quem acha erro vira teste fixo; quem acerta de primeira sai; 3 falhas internas descartam", () => {
    const now = "2026-12-16T06:00:00Z";
    expect(nextHypothesisState({ status: "nova", runs: 0 }, "WRONG", now)).toMatchObject({ status: "fixa", failed_at: now, runs: 1 });
    expect(nextHypothesisState({ status: "nova" }, "MISS", now)).toMatchObject({ status: "fixa" });
    expect(nextHypothesisState({ status: "nova" }, "CORRECT", now)).toMatchObject({ status: "passou" });
    expect(nextHypothesisState({ status: "fixa", failed_at: "x" }, "CORRECT", now)).toMatchObject({ status: "fixa", last_verdict: "CORRECT" });
    expect(nextHypothesisState({ status: "nova", infra_count: 2 }, "INFRA", now)).toMatchObject({ status: "descartada" });
    expect(nextHypothesisState({ status: "nova", infra_count: 0 }, "INFRA", now)).toMatchObject({ status: "nova" });
  });
  it("falha nova é a que não acontecia nas 2 semanas anteriores", () => {
    const rows = [{ scenario_id: "M01", verdict: "WRONG", turns: ["a", "b"] }, { scenario_id: "Q01", verdict: "MISS", turns: ["c"] }, { scenario_id: "Q02", verdict: "CORRECT" }];
    expect(newFailures(rows, new Set(["M01"]))).toEqual([{ scenario_id: "Q01", area: null, persona_id: null, verdict: "MISS", why: null, turn: "c" }]);
  });
});

describe("vigia de regressão: o que foi corrigido volta todo dia por 2 semanas", () => {
  const now = Date.parse("2026-12-16T06:00:00Z");
  const day = (d: number) => new Date(now - d * 86400e3).toISOString();
  const recent = [
    { scenario_id: "A", verdict: "WRONG", at: day(3) }, { scenario_id: "A", verdict: "CORRECT", at: day(1) },
    { scenario_id: "B", verdict: "WRONG", at: day(1) },
    { scenario_id: "C", verdict: "MISS", at: day(20) }, { scenario_id: "C", verdict: "CORRECT", at: day(19) },
    { scenario_id: "D", verdict: "CORRECT", at: day(2) },
  ];
  it("corrigido há 3 dias continua na vigia; o que ainda falha vem primeiro; corrigido há 19 dias sai", () => {
    expect(regressionWatch(recent, ["A", "B", "C", "D", "E"], { watchDays: 14, now })).toEqual(["B", "A"]);
    expect(coveragePriority(recent, ["A", "B", "C", "D", "E"], { watchDays: 14, now }).slice(0, 3)).toEqual(["B", "A", "E"]);
  });
  it("sem vigia mantém a regra antiga (só o que falhou por último vai na frente)", () => {
    expect(coveragePriority(recent, ["A", "B", "C", "D"])[0]).toBe("B");
    expect(regressionWatch(recent, ["A", "B"], {})).toEqual(["B"]);
  });
  it("a vigia tem teto, para sobrar espaço para o resto", () => {
    expect(regressionWatch(recent, ["A", "B"], { watchDays: 14, maxWatch: 1, now })).toEqual(["B"]);
  });
});

describe("relatório do ciclo do dia", () => {
  it("conta a reconferência, as perguntas novas e os erros novos, e manda mesmo em modo silencioso", () => {
    const summary: any = { total: 40, ok: 39, ok_rate: 0.975, wrong: 0, infra: 0, by: { MISS: 1 }, regression: { watched: 10, ran: 10, failing: 1 }, hypotheses: { generated: 8, tested_new: 8, found: 1 }, new_failures: [{ scenario_id: "X-1a2b3c4d" }] };
    const text = buildWeeklyReport({ summary, results: [], dateLabel: "16/12", coverage: true, hypotheses: summary.hypotheses, newFailures: summary.new_failures });
    expect(text).toContain("Reconferi 10 conversas de assuntos que falharam nas últimas 2 semanas: 1 ainda com erro.");
    expect(text).toContain("Perguntas novas criadas hoje: 8 testadas, 1 achou erro e virou teste fixo.");
    expect(text).toContain("Erros novos (não aconteciam nas 2 semanas anteriores): X-1a2b3c4d");
    expect(shouldSendReport(summary, { quiet: true })).toBe(true);
    expect(shouldSendReport({ ...summary, by: {}, new_failures: [], hypotheses: { found: 0 } }, { quiet: true })).toBe(false);
  });
});

// Banco em memória com o que o worker usa (inclui gte e a tabela de hipóteses).
function fakeDb(seed: Record<string, any[]>) {
  const t: Record<string, any[]> = { synthetic_jobs: [], synthetic_runs: [], synthetic_results: [], synthetic_hypotheses: [], synthetic_users: [], agent_runs: [], synthetic_settings: [{ id: 1, tpm: 1e9, lanes: 2 }], ...seed };
  let n = 0;
  const builder = (table: string) => {
    const q: any = { filters: [], patch: null, rows: null, single: false, maybe: false, lim: null, rng: null };
    const run = () => {
      const rows = t[table] ?? (t[table] = []);
      if (q.rows) { const added = q.rows.map((r: any) => ({ id: `0000000${++n}-aaaa-bbbb-cccc-dddddddddddd`, created_at: new Date().toISOString(), runs: 0, infra_count: 0, ...r })); rows.push(...added); return added; }
      let hit = rows.filter((r) => q.filters.every((f: any) => f(r)));
      if (q.patch) { hit.forEach((r) => Object.assign(r, q.patch)); return hit; }
      if (q.lim != null) hit = hit.slice(0, q.lim);
      if (q.rng) hit = hit.slice(q.rng[0], q.rng[1] + 1);
      return hit;
    };
    const api: any = {
      select: () => api, update: (p: any) => { q.patch = p; return api; }, insert: (r: any) => { q.rows = Array.isArray(r) ? r : [r]; return api; },
      eq: (c: string, v: any) => { q.filters.push((r: any) => r[c] === v); return api; },
      neq: (c: string, v: any) => { q.filters.push((r: any) => r[c] !== v); return api; },
      in: (c: string, vs: any[]) => { q.filters.push((r: any) => vs.includes(r[c])); return api; },
      gte: (c: string, v: any) => { q.filters.push((r: any) => r[c] == null || r[c] >= v); return api; },
      or: (s: string) => { const now = s.split("lease_until.lt.")[1]; q.filters.push((r: any) => r.lease_until == null || r.lease_until < now); return api; },
      order: () => api, limit: (k: number) => { q.lim = k; return api; }, range: (a: number, b: number) => { q.rng = [a, b]; return api; },
      maybeSingle: () => { q.maybe = true; return api; }, single: () => { q.single = true; return api; },
      then: (res: any, rej: any) => Promise.resolve().then(() => { const out = run(); return { data: q.single || q.maybe ? (out[0] ?? null) : out, error: null }; }).then(res, rej),
    };
    return api;
  };
  return { t, from: builder, rpc: async () => ({ data: { ok: true }, error: null }) };
}

describe("rodada diária com hipóteses do dia (worker)", () => {
  const generated = JSON.stringify([
    lazerHyp,
    { persona_id: "clt_estavel", area: "vago", turns: ["oi Nino, tudo bem?"], expect: { kind: "chat" } },
    { persona_id: "clt_estavel", area: "gasto_mes", turns: ["quanto gastei em outubro?"], expect: { kind: "numbers", keys: ["exp:M2"] } }, // mês pelo nome: recusada
  ]);
  const deps = {
    newConversation: async () => ({ conversation_id: "c1", phone: "+551199990000", since: new Date().toISOString() }),
    // Repete a falha real: qualquer pedido sobre a meta de lazer responde sobre o Dízimo.
    runTurn: async (_sb: any, _u: string, _c: string, _p: string, text: string) => ({ reply: /lazer/i.test(text) ? "🎯 Dízimo: faltam R$ 1,00." : "Oi! Me conta um pouco mais do que você quer ver?", run: { tokens_in: 10, tokens_out: 5 } }),
    listTxs: async () => [], cleanupTxs: async () => 0, personaUser: async () => "u1", paraphrase: async () => ({ variants: [] }),
    generate: async () => ({ text: `<think>ok</think>${generated}`, tokens: 1234 }),
  };
  it("cria as hipóteses, roda primeiro as novas, guarda como fixa a que achou erro e manda o relatório", async () => {
    const job = { id: "j1", status: "queued", source: "schedule", label: "Rodada diária", cursor: {}, lease_until: null, started_at: null,
      config: { strategy: "coverage", sample: 6, seed: 7, styles: "neutro", ref: "2026-12-16", report: true, report_quiet: true, personas: ["gastador_lazer", "clt_estavel"] } };
    const db = fakeDb({ synthetic_jobs: [job], ops_alert_settings: [{ whatsapp_to: "+5511999990000" }], outbound_messages: [] });
    const out: any = await runJobTick(db as any, deps as any, { budgetMs: 100_000 });
    expect(out.finished).toBe(true);
    const hyps = db.t.synthetic_hypotheses;
    expect(hyps).toHaveLength(2);
    const ids = hyps.map(hypothesisId);
    // As novas vão na frente da rodada.
    expect(db.t.synthetic_results.slice(0, 2).map((r: any) => r.scenario_id).sort()).toEqual([...ids].sort());
    const lazer = hyps.find((h: any) => h.persona_id === "gastador_lazer");
    const vago = hyps.find((h: any) => h.persona_id === "clt_estavel");
    expect(lazer).toMatchObject({ status: "fixa", last_verdict: "WRONG", runs: 1 });
    expect(vago).toMatchObject({ status: "passou", runs: 1 });
    const summary = db.t.synthetic_runs[0].summary;
    expect(summary.hypotheses).toMatchObject({ generated: 2, rejected: 1, tested_new: 2, found: 1, tokens: 1234 });
    expect(summary.new_failures.map((f: any) => f.scenario_id)).toContain(hypothesisId(lazer));
    expect(db.t.outbound_messages[0].body).toContain("Perguntas novas criadas hoje: 2 testadas, 1 achou erro e virou teste fixo.");
  });
  it("a hipótese fixa volta na rodada seguinte; sem gerador a rodada segue normal", async () => {
    const fixed = { id: "99999999-aaaa-bbbb-cccc-dddddddddddd", status: "fixa", runs: 1, infra_count: 0, ...(validateHypothesis(lazerHyp, ref) as any).row };
    fixed.status = "fixa";
    const job = { id: "j2", status: "queued", source: "schedule", cursor: {}, lease_until: null, started_at: null,
      config: { strategy: "coverage", sample: 4, seed: 3, styles: "neutro", ref: "2026-12-16", report: false, personas: ["gastador_lazer"] } };
    // Errou ontem: entra na vigia e volta hoje.
    const db = fakeDb({ synthetic_jobs: [job], synthetic_hypotheses: [fixed], synthetic_results: [{ scenario_id: "X-99999999", verdict: "WRONG", created_at: new Date(Date.now() - 86400e3).toISOString(), area: "metas_nome", turns: ["a"] }] });
    const { generate: _g, ...noGen } = deps;
    const out: any = await runJobTick(db as any, noGen as any, { budgetMs: 100_000 });
    expect(out.finished).toBe(true);
    expect(db.t.synthetic_results.slice(1).map((r: any) => r.scenario_id)[0]).toBe("X-99999999");
    expect(db.t.synthetic_hypotheses[0]).toMatchObject({ status: "fixa", runs: 2 });
    expect(db.t.synthetic_runs[0].summary.hypotheses).toMatchObject({ generated: 0, note: "sem gerador" });
  });
  it("o plano com hipóteses é o mesmo em todas as fatias", () => {
    const v: any = validateHypothesis(lazerHyp, ref);
    const extra = [hypothesisScenario({ ...v.row, id: "12345678-0000" })];
    const plan = buildPlan({ personas: ["gastador_lazer"] }, ref, extra);
    expect(plan.some((d: any) => d.scenario_id === "X-12345678")).toBe(true);
    const a = coveragePlan(plan, { sample: 5, seed: 1, priority: ["X-12345678"] });
    const b = coveragePlan(plan, { sample: 5, seed: 1, priority: ["X-12345678"] });
    expect(a).toEqual(b);
    expect(a[0].scenario_id).toBe("X-12345678");
  });
});

describe("'quanto posso gastar' segue o número da tela inicial (PR 603)", () => {
  const ref23 = refDate("2026-12-23");
  it("saldo:hoje é o saldo da conta, igual ao que o Nino respondeu na rodada de 23/12", () => {
    expect(contextFor("clt_estavel", ref23)!.truth["saldo:hoje"]).toBe(16967.8);
    expect(contextFor("mes_no_vermelho", ref23)!.truth["saldo:hoje"]).toBe(-10851.8);
    expect(contextFor("endividada", ref23)!.truth["saldo:hoje"]).toBe(4116.4);
  });
  it("as personas não têm conta agendada nem lançamento no futuro, então o livre após compromissos é o saldo", () => {
    for (const id of ["clt_estavel", "autonomo_irregular", "endividada", "casal_alta_renda", "poupador", "mes_no_vermelho", "salario_antecipado"]) {
      const c: any = contextFor(id, ref23);
      expect(c.spec.transactions.every((t: any) => t.status === "confirmed" && t.date <= "2026-12-23")).toBe(true);
    }
  });
  it("a pergunta com gabarito saldo:hoje passa com a resposta real e o legenda explica net:M0", () => {
    const v: any = validateHypothesis({ persona_id: "endividada", turns: ["Quanto eu consigo gastar até o fim do mês?"], expect: { kind: "numbers", keys: ["saldo:hoje"] } }, ref23);
    expect(v.ok).toBe(true);
    const prompt = buildHypothesisPrompt({ ref: ref23, n: 8, signals: { failures: [], tools: [], untested: [] }, avoid: [], personas: ["endividada"] } as any);
    expect(prompt).toContain("saldo:hoje");
    expect(prompt).toContain("net:M0 = entradas menos gastos do mês atual");
    const t = contextFor("endividada", ref23)!.truth;
    const reply = "💸 *R$ 4.116,40* ainda está disponível até 31/12. Isso dá cerca de *R$ 457,38* por dia nos 9 dias que restam.";
    expect(goldenScore({ expect: { kind: "numbers", numbers: ["saldo:hoje"] } }, reply, t).verdict).toBe("CORRECT");
    expect(goldenScore({ expect: { kind: "numbers", numbers: ["net:M0"] } }, reply, t).verdict).toBe("WRONG");
  });
});

describe("régua: última fala, volta a assunto e quanto posso gastar (rodadas de 30 e 31/12)", () => {
  const ref30 = refDate("2026-12-30");
  it("a última fala tem de pedir algo; 'Valeu' e 'vou calcular' não pedem", () => {
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["Oi Nino, dá pra saber quanto tá disponível agora?", "Valeu!"], expect: { kind: "numbers", keys: ["saldo:hoje"] } }, ref30))
      .toMatchObject({ ok: false, why: expect.stringContaining("não pede nada") });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["quanto vai ficar no caixa se eu pagar a fatura amanhã?", "Certo, vou calcular..."], expect: { kind: "numbers", keys: ["saldo:hoje"] } }, ref30)).toMatchObject({ ok: false });
  });
  it("não abre a conversa voltando a um assunto que não existe", () => {
    expect(validateHypothesis({ persona_id: "poucos_dados", turns: ["volta ao q eu perguntei antes"], expect: { kind: "answers" } }, ref30))
      .toMatchObject({ ok: false, why: expect.stringContaining("voltando") });
    expect(validateHypothesis({ persona_id: "dono_de_pet", turns: ["Quanto eu gastei em Pets no {M1}?", "E o salário?", "volta ao que eu perguntei antes?"], expect: { kind: "numbers", keys: ["cat:M1:Pets"] } }, ref30)).toMatchObject({ ok: true });
  });
  it("'quanto posso gastar' só aceita o Livre após compromissos (saldo:hoje), mesmo citando três meses", () => {
    const q = "Nino, me lembra quanto eu ainda posso gastar até o fim do mês, considerando meus gastos dos últimos três meses?";
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: [q], expect: { kind: "numbers", keys: ["sum3:exp"] } }, ref30))
      .toMatchObject({ ok: false, why: expect.stringContaining("saldo:hoje") });
    expect(validateHypothesis({ persona_id: "endividada", turns: ["quanto eu ainda posso gastar até o fim do mês!!!"], expect: { kind: "numbers", keys: ["net:M0"] } }, ref30)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: [q], expect: { kind: "numbers", keys: ["saldo:hoje"] } }, ref30)).toMatchObject({ ok: true });
    expect(validateHypothesis({ persona_id: "estudante", turns: ["Quanto gastei em Lazer no {M1} e quanto ainda posso gastar até o fim do mês?"], expect: { kind: "numbers", keys: ["cat:M1:Lazer", "saldo:hoje"] } }, ref30)).toMatchObject({ ok: true });
  });
  it("'...' não pede nada; 'volta ao que eu tava perguntando' também não abre conversa; reserva hipotética não tem gabarito", () => {
    expect(validateHypothesis({ persona_id: "mes_no_vermelho", turns: ["Vou fechar o mês no vermelho? O que devo fazer?", "..."], expect: { kind: "answers" } }, ref30)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "casal_alta_renda", turns: ["Volta ao que eu tava perguntando antes, rapidinho por favor."], expect: { kind: "chat" } }, ref30)).toMatchObject({ ok: false });
    expect(validateHypothesis({ persona_id: "clt_estavel", turns: ["se eu quiser reservar R$200 ainda hoje, quanto sobra pro resto das contas?"], expect: { kind: "numbers", keys: ["saldo:hoje"] } }, ref30))
      .toMatchObject({ ok: false, why: expect.stringContaining("hipotética") });
  });
  it("pergunta descartada não volta a ser fixa com o resultado da rodada (31/12)", () => {
    expect(nextHypothesisState({ status: "descartada", runs: 3 }, "MISS", "2026-12-31T06:20:00Z")).toMatchObject({ status: "descartada", runs: 4 });
    expect(nextHypothesisState({ status: "nova", runs: 0 }, "MISS", "2026-12-31T06:20:00Z")).toMatchObject({ status: "fixa" });
  });
  it("resposta que responde e avisa o que faltou não é recusa", () => {
    const reply = "⚠️ Comece por *Empréstimo pessoal*: ela tem parcela em atraso há 18 dia(s) (R$ 450,00), e atraso cobra multa e juros todo dia.\n\n1. Empréstimo pessoal: R$ 6.400,00\n2. Financiamento moto: R$ 9.800,00\n\nNão tenho a taxa de juros das duas, então a ordem segue o atraso.";
    expect(goldenScore({ expect: { kind: "answers" } }, reply, {}).verdict).toBe("CORRECT");
    expect(goldenScore({ expect: { kind: "answers" } }, "💸 Ainda não consigo montar a comparação exata que você pediu. Me diga a categoria.", {}).verdict).toBe("MISS");
  });
});
