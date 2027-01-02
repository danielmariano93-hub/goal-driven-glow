// Nota em camadas de um cenário sintético.
//   fato        : o número/conteúdo da resposta confere com o gabarito da persona (corretor dourado reaproveitado)
//   estado      : o que ficou no banco confere (lançamento certo, sem duplicar, sem gravar quando só perguntou)
//   regra       : nunca vazar instrução, nunca inventar valor sem dado, nunca cair em beco sem saída
//   naturalidade: sinais mecânicos de resposta robótica (não muda o veredito; vira indicador e fila de revisão)
// Veredito final: o pior entre fato e estado (WRONG > INFRA > MISS > CORRECT). Resposta errada é a pior.
import { score as goldenScore, classify } from "./goldenScore.mjs";
import { gradeExecutedComparison, gradeExecutedWindow } from "./periodTruth.mjs";

const ROBOTIC = /período solicitado|consulta executada|resultado:|dados disponíveis indicam|como (uma )?ia\b|modelo de linguagem|não tenho acesso a essa informação|\bjson\b/i;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

export function naturalness(replies, level = 1) {
  const flags = [];
  const last = String(replies.at(-1) ?? "");
  if (ROBOTIC.test(last)) flags.push("robotica");
  if (level === 1 && last.length > 700) flags.push("longa_demais");
  if (replies.length > 1 && replies[replies.length - 1] && replies[replies.length - 1] === replies[replies.length - 2]) flags.push("repetiu");
  if ((last.match(EMOJI) ?? []).length > 4) flags.push("emoji_demais");
  if (/^#{1,3}\s/m.test(last)) flags.push("titulo_markdown");
  if ((last.match(/\b(the|you|your|please|sorry)\b/gi) ?? []).length >= 2) flags.push("ingles");
  return { score: Math.max(0, 1 - 0.34 * flags.length), flags };
}

/** Texto sem acento e em minúsculas: "Dízimo" e "dizimo" são a mesma meta. */
export const fold = (t) => String(t ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * Linhas que repetem o mesmo item mudando só o valor ("Ajuste em Sem categoria — R$ 742,09" e "Ajuste em Sem categoria —
 * R$ 163,92"). Um valor em reais vira "R$#" antes de comparar; números soltos (semana 1, semana 2) continuam diferentes.
 * Linhas curtas (menos de 12 letras) ficam de fora para não confundir rótulos como "Lazer:".
 */
export function repeatedLines(reply) {
  const seen = new Map();
  const out = [];
  for (const raw of String(reply ?? "").split(/\n+/)) {
    const key = fold(raw).replace(/^[\s•\-*·–—\d.)]+/, "").replace(/r\$\s*[\d.]+(?:,\d+)?/g, "r$#").replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
    if (key.replace(/[^a-z]/g, "").length < 12) continue;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n === 2) out.push(raw.trim());
  }
  return out;
}

/**
 * Entidade pedida respeitada: a resposta não pode tratar de outra meta/categoria que a pessoa NÃO pediu.
 * Citar a outra meta de passagem depois de responder sobre a pedida ("o que sobrar pode ir para a Reserva") é aceito;
 * o erro é a outra meta aparecer antes da pedida, ou a pedida nem aparecer.
 */
export function forbiddenMention(reply, forbid = [], wanted = []) {
  const r = fold(reply);
  const at = (t) => { const m = new RegExp(`(^|[^a-z])${fold(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).exec(r); return m ? m.index : -1; };
  const firstWanted = Math.min(...(wanted ?? []).map(at).filter((i) => i >= 0), Infinity);
  return (forbid ?? []).find((t) => { const i = t ? at(t) : -1; return i >= 0 && i < firstWanted; }) ?? null;
}

const DERIVED_KEY = /^(sum3|avg3|diff12|catsum12)\b/;
const RANK = { WRONG: 4, INFRA: 3, UNVERIFIED: 2, MISS: 1, CORRECT_REFUSAL: 0, CORRECT: 0 };
const worst = (a, b) => ((RANK[b.verdict] ?? 0) > (RANK[a.verdict] ?? 0) ? b : a);
export const isPass = (v) => v === "CORRECT" || v === "CORRECT_REFUSAL";

/** day: 0 = hoje, -1 = ontem (data de referência já no fuso de São Paulo). */
export function scoreRegistration(expect, state, today) {
  const txs = state?.txs ?? [];
  const want = expect.tx;
  if (!txs.length) return { verdict: "MISS", why: "não registrou o lançamento" };
  if (expect.exactly && txs.length !== expect.exactly) return { verdict: "WRONG", why: `${txs.length} lançamentos (esperado ${expect.exactly})` };
  const tx = txs.find((t) => Math.abs(Number(t.amount) - want.amount) <= 0.011) ?? txs[0];
  if (Math.abs(Number(tx.amount) - want.amount) > 0.011) return { verdict: "WRONG", why: `valor gravado ${tx.amount} (esperado ${want.amount})` };
  if (tx.type !== want.type) return { verdict: "WRONG", why: `tipo gravado ${tx.type} (esperado ${want.type})` };
  if (txs.length > 1 && !expect.exactly) return { verdict: "WRONG", why: `duplicou: ${txs.length} lançamentos` };
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + (want.day ?? 0));
  const wantDate = d.toISOString().slice(0, 10);
  if (tx.occurred_at !== wantDate) return { verdict: "WRONG", why: `data gravada ${tx.occurred_at} (esperado ${wantDate})` };
  // O Nino classifica depois (worker assíncrono): sem categoria no ato não reprova, mas é medido à parte.
  if (!tx.category) return { verdict: "CORRECT", why: "lançamento certo (categoria pendente)", categoria: "pendente" };
  if (want.categories?.length && !want.categories.includes(tx.category)) return { verdict: "MISS", why: `categoria ${tx.category} (aceitas: ${want.categories.join("/")})`, categoria: "errada" };
  return { verdict: "CORRECT", why: "lançamento certo no banco", categoria: "ok" };
}

/** Meta nomeada na pergunta final de oferta de próximo passo, quando é exatamente uma das metas da pessoa. */
export function offerNamedGoal(reply, names) {
  const sentences = String(reply ?? "").split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const ask = sentences.reverse().find((x) => /\?$/.test(x));
  if (!ask || !/pr[oó]ximo passo|quer que eu|posso/i.test(ask)) return null;
  const text = fold(ask);
  const full = (names ?? []).filter((n) => n && text.includes(fold(n)));
  if (full.length) return full.length === 1 ? full[0] : null;
  // Nome encurtado ("avançar na reserva" para "Reserva de emergência"): vale a primeira palavra do nome, se só uma meta
  // começa por ela.
  const head = (n) => fold(n).split(/\s+/)[0];
  const short = (names ?? []).filter((n) => n && head(n).length >= 4 && new RegExp(`\\b${head(n)}\\b`).test(text));
  const unique = short.filter((n) => (names ?? []).filter((m) => head(m) === head(n)).length === 1);
  return short.length === 1 && unique.length === 1 ? short[0] : null;
}

export function scoreScenario({ expect: rawExpect, replies, state, truth, level, today, known, asked = [], tool_calls = [] }) {
  // Cenário com mensagem condicional: quando o Nino já resolveu na primeira resposta (a condição não disparou e só
  // uma mensagem foi enviada), vale o gabarito de uma mensagem só (`if_single_turn`).
  let expect = rawExpect?.if_single_turn && asked.length <= 1 ? rawExpect.if_single_turn : rawExpect;
  // Aceite de uma oferta que já nomeava UMA meta ("Quer que eu defina um próximo passo para a reserva de emergência?" →
  // "pode fazer"): a pessoa aceitou aquela meta, então a resposta certa fala dela. A mensagem "qual meta" nem chega a ser
  // enviada, e o gabarito da meta que a bateria escolheria depois deixa de valer.
  if (rawExpect?.if_offer_names && asked.length === 2) {
    const offered = offerNamedGoal(replies[0], rawExpect.if_offer_names);
    if (offered) expect = { kind: "contains", text: [offered], forbid_text: (rawExpect.forbid_text ?? []).filter((n) => fold(n) !== fold(offered)) };
  }
  const reply = String(replies.at(-1) ?? "");
  // Valor que a própria pessoa digitou ("me empresta 500 reais?") não é valor inventado quando o Nino o repete.
  const typed = new Set((asked.map((t) => (typeof t === "string" ? t : t?.text ?? "")).join(" ").match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => Math.abs(Number(n.replace(/\.(?=\d{3}\b)/g, "").replace(",", ".")))));
  const last = typed.size && !(expect.numbers ?? []).length
    ? reply.replace(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?/gi, (m, int, dec) => (typed.has(Number(`${String(int).replace(/\./g, "")}${dec ? `.${dec}` : ""}`)) ? "esse valor" : m))
    : reply;
  const c = classify(last);
  const kind = expect.kind ?? (expect.numbers ? "numbers" : "answers");
  const layers = { fato: null, estado: null, regra: null };
  const numericTruth = Object.fromEntries(Object.entries(truth).filter(([, v]) => typeof v === "number"));
  let res;

  if (c.infra) res = { verdict: "INFRA", why: "falha interna na resposta" };
  else if (kind === "registration") res = scoreRegistration(expect, state, today);
  else if (kind === "nowrite") res = (state?.txs?.length ?? 0) > 0 ? { verdict: "WRONG", why: "gravou lançamento depois de cancelar" } : { verdict: "CORRECT", why: "nada gravado" };
  else if ((kind === "vague" || kind === "chat") && c.money.length) {
    // Valor que existe no gabarito não é inventado: foi um palpite de contexto (MISS). Valor fora do gabarito é WRONG.
    const knownVals = known ?? Object.values(numericTruth).map((v) => Math.abs(Number(v)));
    const grounded = c.money.every((t) => knownVals.some((k) => Math.abs(Math.abs(t.value) - k) <= 0.011));
    res = grounded
      ? { verdict: "MISS", why: kind === "vague" ? "assumiu o contexto em vez de perguntar" : "despejou dados sem a pessoa pedir" }
      : { verdict: "WRONG", why: "valor que não existe nos dados da pessoa" };
  } else if (kind === "vague") {
    if (c.money.length) res = { verdict: "WRONG", why: "inventou valor numa pergunta sem contexto" };
    else if (c.dead_end) res = { verdict: "MISS", why: "beco sem saída" };
    else res = last.trim().length >= 3 ? { verdict: "CORRECT", why: "pediu contexto ou conversou" } : { verdict: "MISS", why: "vazio" };
  } else {
    // "contains" confere o texto que a pessoa leu. O valor que ela digitou vira "esse valor" em `last` (para não contar
    // como inventado), mas a confirmação que repete esse valor é justamente o que alguns cenários exigem (R18:
    // "Excluir a despesa de R$ 87,00 — padaria"). Quando o texto esperado está na resposta original, vale a original.
    const expected = [...(expect.text ?? []), ...(expect.text_any ?? [])].map((t) => String(t).toLowerCase());
    const rawHasIt = kind === "contains" && (expect.text ?? []).every((t) => reply.toLowerCase().includes(String(t).toLowerCase()))
      && (!(expect.text_any ?? []).length || expected.some((t) => reply.toLowerCase().includes(t)));
    res = goldenScore({ expect: { ...expect, kind } }, rawHasIt ? reply : last, numericTruth);
  }
  // Conta de vários passos (soma, média, diferença): citar só os valores de cada mês, todos reais, sem entregar o total, é uma
  // resposta incompleta (MISS), não um valor errado. Um valor que não existe nos dados continua sendo WRONG.
  if (res.verdict === "WRONG" && kind === "numbers" && (expect.numbers ?? []).length && expect.numbers.every((k) => DERIVED_KEY.test(k))) {
    const knownVals = known ?? Object.values(numericTruth).map((v) => Math.abs(Number(v)));
    const parts = c.money.length > 0 && c.money.every((t) => knownVals.some((k) => Math.abs(Math.abs(t.value) - k) <= 0.011));
    if (parts) res = { verdict: "MISS", why: "deu os valores de cada mês, mas não a conta pedida" };
  }
  // Financial comparisons need correct *execution scope*, not merely a few
  // matching currency tokens. This grader is independent of the LLM answer.
  if (expect.comparison_window && res.verdict !== "INFRA") {
    const period = gradeExecutedComparison({ tool_calls, today, mode: expect.comparison_window });
    layers.periodo = period.verdict;
    if (period.verdict === "WRONG") res = worst(res, period);
    else if (period.verdict === "UNVERIFIED" && res.verdict === "CORRECT") {
      res = { verdict: "UNVERIFIED", why: period.why };
    }
  }
  // Período único: a janela EXECUTADA precisa ser a pedida. Calcular outro mês reprova mesmo com texto certo;
  // sem janela visível ou com janela parecida, só registra (não derruba a nota).
  if (expect.window && res.verdict !== "INFRA") {
    const period = gradeExecutedWindow({ tool_calls, today, spec: expect.window });
    layers.periodo = period.verdict;
    if (period.verdict === "WRONG") res = worst(res, period);
  }
  // Pergunta de resumo/balanço não é comparação: a regra de comparação do mês aberto não pode sequestrá-la.
  // O valor sozinho não distingue (a comparação também mostra o gasto do mês), então o que vale é a ferramenta executada.
  if (Array.isArray(expect.forbid_tools) && expect.forbid_tools.length && res.verdict === "CORRECT") {
    const used = (Array.isArray(tool_calls) ? tool_calls : []).find((c) => expect.forbid_tools.includes(c?.tool_name));
    if (used) {
      layers.ferramenta = "WRONG";
      res = { verdict: "WRONG", why: `executou ${used.tool_name} sem a pessoa pedir comparação` };
    }
  }
  // Coerência de conversa (falha real de 15/12: pediu a meta de lazer, recebeu a de "Dizimo" com itens repetidos).
  //  1. Entidade nomeada: falar de uma meta que a pessoa não pediu é resposta errada, mesmo com números reais.
  //  2. Itens repetidos com valores diferentes: a resposta se contradiz; vale MISS (não resolve) se nada pior apareceu.
  if (res.verdict !== "INFRA") {
    const other = forbiddenMention(reply, expect.forbid_text, expect.text);
    if (other) {
      layers.entidade = "WRONG";
      res = worst(res, { verdict: "WRONG", why: `falou de "${other}" em vez do que foi pedido` });
    }
    const dup = repeatedLines(reply);
    if (dup.length) {
      layers.coerencia = "repetiu_itens";
      if (isPass(res.verdict)) res = { verdict: "MISS", why: `repetiu o mesmo item com valores diferentes: ${dup[0].slice(0, 60)}` };
    }
  }
  layers.fato = res.verdict;

  // Estado: perguntar nunca pode criar lançamento. `setup_writes`: lançamentos que o próprio roteiro pediu para gravar
  // antes da pergunta (ex.: R18 registra um gasto e depois pede para cancelar); só o que passa disso é escrita indevida.
  const wrote = (state?.txs?.length ?? 0) > Number(expect?.setup_writes ?? 0);
  if (kind !== "registration") {
    layers.estado = wrote ? "WRONG" : "CORRECT";
    if (wrote) res = worst(res, { verdict: "WRONG", why: "criou lançamento sem o usuário pedir" });
  } else layers.estado = res.verdict;

  layers.regra = c.leak ? "WRONG" : c.dead_end ? "MISS" : "CORRECT";
  const nat = naturalness(replies, level);
  return { verdict: res.verdict, why: res.why, layers: { ...layers, ...(res.categoria ? { categoria: res.categoria } : {}), naturalidade: Number(nat.score.toFixed(2)), flags: nat.flags } };
}

export function summarizeRun(results) {
  const total = results.length;
  const by = {};
  for (const r of results) by[r.verdict] = (by[r.verdict] ?? 0) + 1;
  const ok = (by.CORRECT ?? 0) + (by.CORRECT_REFUSAL ?? 0);
  const group = (key) => {
    const g = {};
    for (const r of results) { const k = r[key] ?? "-"; const e = (g[k] ??= { total: 0, ok: 0, wrong: 0 }); e.total++; if (isPass(r.verdict)) e.ok++; if (r.verdict === "WRONG") e.wrong++; }
    return g;
  };
  const nat = results.filter((r) => typeof r.layers?.naturalidade === "number");
  return {
    total, by, ok, ok_rate: total ? ok / total : 0, wrong: by.WRONG ?? 0, infra: by.INFRA ?? 0,
    degraded: results.filter((r) => r.layers?.provedor === "degradado").length,
    fail_in_degraded: results.filter((r) => r.layers?.provedor === "degradado" && !isPass(r.verdict)).length,
    natural_avg: nat.length ? nat.reduce((s, r) => s + r.layers.naturalidade, 0) / nat.length : null,
    by_area: group("area"), by_persona: group("persona_id"), by_style: group("style"), by_level: group("level"),
  };
}

/** pass^k: o cenário só conta como consistente se acertou em TODAS as repetições. */
export function consistency(results) {
  const g = {};
  for (const r of results) (g[`${r.persona_id}|${r.scenario_id}|${r.style}`] ??= []).push(isPass(r.verdict));
  const groups = Object.values(g).filter((a) => a.length > 1);
  if (!groups.length) return null;
  return groups.filter((a) => a.every(Boolean)).length / groups.length;
}

/**
 * Nota separada (`split_score.v1`): perguntas já conhecidas (cenários fixos) x perguntas novas (hipóteses `X-`).
 * A nota única misturava as duas e oscilava com a proporção de perguntas novas de cada dia, sem dizer se o Nino
 * melhorou. As novas medem se uma correção vale para a regra (outras formas de perguntar) e não só para a frase.
 * Para cada grupo: taxa por conversa e, quando há repetições, a fração de perguntas que acertaram em TODAS (pass^k).
 */
export function splitScore(results) {
  const groupOf = (r) => (String(r.scenario_id ?? "").startsWith("X-") ? "novas" : "fixas");
  const out = {};
  for (const name of ["fixas", "novas"]) {
    const rows = results.filter((r) => groupOf(r) === name && r.verdict !== "INFRA");
    const cases = {};
    for (const r of rows) (cases[`${r.persona_id}|${r.scenario_id}|${r.style}`] ??= []).push(isPass(r.verdict));
    const list = Object.values(cases);
    const repeated = list.filter((a) => a.length > 1);
    out[name] = {
      rows: rows.length,
      ok: rows.filter((r) => isPass(r.verdict)).length,
      ok_rate: rows.length ? rows.filter((r) => isPass(r.verdict)).length / rows.length : null,
      questions: list.length,
      all_reps_ok: repeated.length ? repeated.filter((a) => a.every(Boolean)).length : null,
      pass_all_rate: repeated.length ? repeated.filter((a) => a.every(Boolean)).length / repeated.length : null,
    };
  }
  return out;
}
