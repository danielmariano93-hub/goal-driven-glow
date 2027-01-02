// Plano e execução de uma conversa sintética. Fonte única usada pelo runner (linha de comando) e pelo worker
// da função `nino-synthetic` (botão "Rodar agora" e rodada agendada): a mesma régua nos dois lugares.
// `io` isola o mundo externo: { newConversation(persona) -> {conversation_id, phone, since}, turn(persona, conv, text) -> resposta,
// txs(persona, since) -> lançamentos criados, cleanup(persona, since), paraphrase?(text, ctx) -> string|null }.
import { PERSONAS, buildSpec, buildTruth, knownValues, ymd, MONTH_NAMES } from "./personas.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { STYLES, applyStyle } from "./styles.mjs";
import { scoreScenario } from "./score.mjs";
import { isProviderFailure, usedBackupModel } from "./governor.mjs";

export const hash = (s) => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };

/** Data de referência (meio-dia UTC) de "hoje" em São Paulo, ou de uma data AAAA-MM-DD fixa. */
export function refDate(fixed) {
  if (fixed) return new Date(`${fixed}T12:00:00Z`);
  const now = new Date(Date.now() - 3 * 3600e3);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12));
}

export function stylesFor(mode, persona, scenario) {
  if (mode === "all") return STYLES;
  if (!mode || mode === "rotate") return [STYLES[hash(`${persona}:${scenario}`) % STYLES.length]];
  return String(mode).split(",").filter((s) => STYLES.includes(s));
}

export function contextFor(personaId, ref) {
  const persona = PERSONAS.find((p) => p.id === personaId);
  if (!persona) return null;
  const spec = buildSpec(persona, ref);
  return { persona, spec, truth: buildTruth(spec, ref), known: knownValues(spec, ref), ctx: { p: persona, t: buildTruth(spec, ref), ref } };
}

/** Lista determinística de conversas (persona × cenário × estilo × repetição), persona a persona. */
export function buildPlan({ personas = [], only = [], styles = "rotate", reps = 1 } = {}, ref = refDate(), extra = []) {
  const out = [];
  for (const persona of PERSONAS) {
    if (personas.length && !personas.includes(persona.id)) continue;
    const c = contextFor(persona.id, ref);
    for (const sc of [...SCENARIOS, ...extra]) {
      if (only.length && !only.includes(sc.id)) continue;
      if (sc.only && !sc.only.includes(persona.id)) continue;
      if (!sc.applies(c.ctx)) continue;
      for (const style of stylesFor(styles, persona.id, sc.id)) for (let rep = 1; rep <= Math.max(1, reps); rep++) out.push({ persona_id: persona.id, scenario_id: sc.id, style, rep });
    }
  }
  return out;
}

/** Gerador pseudoaleatório determinístico (mulberry32): a mesma semente dá o mesmo sorteio, então o plano pode ser recalculado a cada fatia. */
export function seededRandom(seed) {
  let a = Number(seed) | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sorteia `sample` conversas do plano completo (persona × cenário × estilo), embaralhando com a semente.
 * Cada rodada automática usa uma semente nova, então cada semana testa uma combinação diferente.
 */
export function samplePlan(plan, { sample, seed } = {}) {
  const rnd = seededRandom(seed ?? 1);
  const items = [...plan];
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  const n = Number(sample);
  return Number.isFinite(n) && n > 0 ? items.slice(0, n) : items;
}

/** Intercala as personas (uma de cada vez): conversas vizinhas são de contas diferentes e podem rodar em paralelo. */
export function interleave(plan) {
  const by = new Map();
  for (const d of plan) (by.get(d.persona_id) ?? by.set(d.persona_id, []).get(d.persona_id)).push(d);
  const lanes = [...by.values()];
  const out = [];
  for (let i = 0; lanes.some((l) => i < l.length); i++) for (const l of lanes) if (i < l.length) out.push(l[i]);
  return out;
}

const CATEGORY_WORDS = /mercado|moradia|lazer|transporte|alimenta[çc]|sa[úu]de|pets?\b|restaurante|delivery|educa[çc]|assinatura|vestu[áa]rio|viagem de|farm[áa]cia/;
const METRICS = [
  [/receb|entrou|entrada|ganh|receita/, /receb|entr(?:ou|ada)|ganh|receita|renda/],
  [/gast|despes|desembols/, /gast|despes|desembols|total|paguei|sa[íi]ram/],
  [/sobrou|sobra|restou/, /sobr|restou|resto|fech/],
];

/**
 * A variação por IA só vale se preservar o PEDIDO: os números e os meses, a métrica (gastei x recebi x sobrou) e as
 * categorias. Contexto da pessoa (renda, dívida, meta) pode entrar; categoria nova não, porque muda a pergunta e
 * o gabarito deixa de valer.
 */
export function preservesFacts(original, variant) {
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ");
  const o = norm(original), v = norm(variant);
  const digits = o.match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (!digits.every((d) => v.includes(d))) return false;
  if (!MONTH_NAMES.filter((m) => o.includes(m)).every((m) => v.includes(m))) return false;
  for (const [inOriginal, inVariant] of METRICS) if (inOriginal.test(o) && !inVariant.test(v)) return false;
  const cats = (t) => new Set((t.match(new RegExp(CATEGORY_WORDS.source, "g")) ?? []).map((x) => x.slice(0, 5)));
  // Uma frase de lançamento ("20 conto no iFood") não pode virar pergunta ("...quanto gastei?"): o Nino responderia a consulta.
  if (/\b(quanto|qual|quais|quando|onde)\b|\?\s*$/.test(v) && !/\b(quanto|qual|quais|quando|onde)\b|\?\s*$/.test(o)) return false;
  // "20 conto" não pode virar "20k" (20 mil) nem o lançamento virar "queria saber SE o reembolso foi registrado".
  if (/\d\s*(?:k|mil)\b/.test(v) && !/\d\s*(?:k|mil)\b/.test(o)) return false;
  if (/\bsaber se\b|\bfoi registrad|\bjá (?:foi|está) registrad/.test(v) && !/\bsaber se\b|\bregistrad/.test(o)) return false;
  const co = cats(o);
  for (const c of cats(v)) if (!co.has(c)) return false;
  return true;
}

/** Cumprimento e pergunta vaga testam a frase pura: a IA não deve enriquecê-la com contexto da persona. */
const NO_PARAPHRASE_KINDS = new Set(["chat", "vague"]);

/** Roda uma conversa e devolve o resultado já avaliado. `gov` (opcional) regula a vazão por turno. */
export async function executeConversation({ desc, ref, io, gov, scenarios }) {
  const t0 = Date.now();
  const c = contextFor(desc.persona_id, ref);
  const sc = (scenarios ?? SCENARIOS).find((s) => s.id === desc.scenario_id);
  const base = { scenario_id: desc.scenario_id, persona_id: desc.persona_id, style: desc.style, rep: desc.rep, area: sc?.area, level: sc?.level };
  if (!c || !sc) return { ...base, verdict: "INFRA", why: "cenário ou persona desconhecido", layers: {}, turns: [], replies: [] };
  const conv = await io.newConversation(desc.persona_id);
  if (!conv?.conversation_id) return { ...base, verdict: "INFRA", why: `não abriu conversa: ${conv?.error ?? "sem detalhe"}`, layers: {}, turns: [], replies: [] };
  const sent = [], replies = [], toolCalls = [];
  // `latency_ms` = tempo que o Nino levou para responder (soma dos turnos). Fica de fora o que é da própria bateria:
  // abrir a conversa, a paráfrase por IA, a espera do regulador de vazão e a limpeza. Antes tudo isso entrava e
  // uma conversa de 3,6 s de Nino aparecia como 44 s.
  let prev = "", degradedTurns = 0, backupTurns = 0, ninoMs = 0, tokens = 0, varied = false;
  for (const turn of sc.turns(c.ctx)) {
    // Acontecimento do Nino no meio da conversa (ex.: o lembrete da parcela com "responda sim"): o próprio
    // sistema manda a mensagem e deixa o rascunho aberto, como em produção. Não é fala da pessoa.
    if (turn && typeof turn === "object" && turn.event) {
      if (!io.event) return { ...base, verdict: "INFRA", why: `sem suporte ao acontecimento ${turn.event}`, layers: {}, turns: sent, replies };
      const ev = await io.event(desc.persona_id, conv, turn.event);
      if (!ev?.body) return { ...base, verdict: "INFRA", why: `acontecimento ${turn.event} não semeado: ${ev?.error ?? "sem detalhe"}`, layers: {}, turns: sent, replies };
      prev = String(ev.body);
      continue;
    }
    const item = typeof turn === "string" ? { text: turn, style: true } : { ...turn, style: false };
    if (item.ifReply && !item.ifReply.test(prev)) continue;
    let text = item.style ? applyStyle(item.text, desc.style, `${desc.persona_id}:${sc.id}:${desc.rep}`) : item.text;
    if (item.style && io.paraphrase && desc.style !== "neutro" && !varied && !NO_PARAPHRASE_KINDS.has(sc.expect(c.ctx)?.kind)) {
      const v = await io.paraphrase(item.text, { style: desc.style, persona: c.persona.desc }).catch(() => null);
      if (v && preservesFacts(item.text, v)) { text = v; varied = true; }
    }
    await gov?.acquire();
    const turnStart = Date.now();
    const r = await io.turn(desc.persona_id, conv, text);
    ninoMs += Date.now() - turnStart;
    const degraded = isProviderFailure(r);
    tokens += Number(r.run?.tokens_in ?? 0) + Number(r.run?.tokens_out ?? 0);
    gov?.release({ tokens: Number(r.run?.tokens_in ?? 0) + Number(r.run?.tokens_out ?? 0), degraded });
    if (degraded) degradedTurns++;
    else if (usedBackupModel(r)) backupTurns++;
    sent.push(text);
    prev = String(r.reply ?? r.error ?? r.raw ?? "");
    replies.push(prev);
    toolCalls.push(...(Array.isArray(r.tool_calls) ? r.tool_calls : []));
  }
  const txs = await io.txs(desc.persona_id, conv.since);
  await io.cleanup(desc.persona_id, conv.since);
  const res = scoreScenario({ expect: sc.expect(c.ctx), replies, state: { txs }, truth: c.truth, level: sc.level, today: ymd(ref), known: c.known, asked: sent, tool_calls: toolCalls });
  return { ...base, ...res, layers: { ...res.layers, ...(degradedTurns ? { provedor: "degradado" } : {}), ...(backupTurns ? { ia: "reserva" } : {}), ...(varied ? { variacao: "ia" } : {}) }, state: txs, turns: sent, replies, latency_ms: ninoMs, wall_ms: Date.now() - t0, tokens, degraded: degradedTurns, backup: backupTurns };
}

/**
 * Ordem de prioridade dos cenários para a rodada por cobertura. Vem do histórico (sem texto de ninguém, só id e veredito):
 *   1. cenários cujo teste mais recente falhou (mais falhas primeiro): conferem se a correção segurou;
 *   2. cenários que nunca rodaram ou rodaram há mais tempo: todo assunto volta a ser testado em poucos dias;
 *   3. o resto, na ordem do arquivo.
 * `recent`: [{ scenario_id, verdict, at }] das últimas semanas. `ids`: cenários que existem hoje.
 */
export function coveragePriority(recent = [], ids = [], opts = {}) {
  const failing = regressionWatch(recent, ids, opts);
  const isFailing = new Set(failing);
  const last = new Map();
  for (const r of recent) {
    const at = Date.parse(r.at ?? "") || 0;
    if (at >= (last.get(r.scenario_id) ?? -1)) last.set(r.scenario_id, at);
  }
  const rest = ids.filter((id) => !isFailing.has(id)).sort((a, b) => (last.get(a) ?? -1) - (last.get(b) ?? -1));
  return [...failing, ...rest];
}

/** Cenários em vigia (vão na frente da rodada); ver coveragePriority. */
export function regressionWatch(recent = [], ids = [], { watchDays = 0, maxWatch = Infinity, now = Date.now() } = {}) {
  const exists = new Set(ids);
  const bad = (v) => v === "WRONG" || v === "MISS";
  const fails = new Map(), last = new Map(), lastBad = new Map(), lastFailAt = new Map();
  for (const r of recent) {
    if (!exists.has(r.scenario_id)) continue;
    const at = Date.parse(r.at ?? "") || 0;
    if (at >= (last.get(r.scenario_id) ?? -1)) { last.set(r.scenario_id, at); lastBad.set(r.scenario_id, bad(r.verdict)); }
    if (bad(r.verdict)) { fails.set(r.scenario_id, (fails.get(r.scenario_id) ?? 0) + 1); lastFailAt.set(r.scenario_id, Math.max(at, lastFailAt.get(r.scenario_id) ?? 0)); }
  }
  // Sem vigia: só continua na frente quem falhou no teste mais recente; depois de passar, volta para a fila normal.
  // Com vigia (`watchDays`, a rodada diária): o que falhou nos últimos N dias volta TODO DIA, mesmo depois de passar,
  // para confirmar que a correção publicada segurou (regressão do que foi implementado). Primeiro o que ainda falha,
  // depois o que foi corrigido mais recentemente; no máximo `maxWatch`, para sobrar espaço para o resto.
  const watching = ([id]) => lastBad.get(id) || (watchDays > 0 && now - (lastFailAt.get(id) ?? 0) <= watchDays * 86400e3);
  const failing = [...fails.entries()].filter(watching)
    .sort((a, b) => Number(!!lastBad.get(b[0])) - Number(!!lastBad.get(a[0])) || b[1] - a[1] || (lastFailAt.get(b[0]) ?? 0) - (lastFailAt.get(a[0]) ?? 0) || a[0].localeCompare(b[0]))
    .map(([id]) => id).slice(0, maxWatch);
  return failing;
}

/**
 * Sorteio por cobertura: em vez de sortear `sample` conversas soltas entre ~4 mil combinações (e deixar assuntos inteiros
 * sem teste na semana), passa por TODOS os cenários antes de repetir um. A ordem dos cenários segue `priority`; para cada
 * cenário, a combinação de perfil e jeito de escrever é sorteada com a semente (muda a cada rodada).
 *
 * Repetições (`reps` > 1 no plano): a mesma pergunta (cenário × perfil × jeito de escrever) roda junta todas as vezes, e
 * `sample` conta PERGUNTAS, não conversas. Com IA, a mesma pergunta pode dar respostas diferentes; só conta como certa a
 * pergunta que acerta em todas as repetições (pass^k). Antes as repetições se espalhavam por cenários diferentes e
 * nenhuma pergunta era repetida de fato.
 */
export function coveragePlan(plan, { sample, seed, priority = [] } = {}) {
  const rnd = seededRandom(seed ?? 1);
  const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const by = new Map();
  for (const d of plan) {
    const cases = by.get(d.scenario_id) ?? by.set(d.scenario_id, new Map()).get(d.scenario_id);
    const key = `${d.persona_id}|${d.style}`;
    (cases.get(key) ?? cases.set(key, []).get(key)).push(d);
  }
  const lists = new Map();
  for (const [id, cases] of by) lists.set(id, shuffle([...cases.values()].map((reps) => [...reps].sort((a, b) => (a.rep ?? 1) - (b.rep ?? 1)))));
  const ranked = priority.filter((id) => lists.has(id));
  const order = [...ranked, ...shuffle([...lists.keys()].filter((id) => !ranked.includes(id)))];
  const n = Number(sample);
  const totalCases = [...lists.values()].reduce((a, l) => a + l.length, 0);
  const limit = Number.isFinite(n) && n > 0 ? n : totalCases;
  const out = [];
  let cases = 0;
  for (let pass = 0; cases < limit; pass++) {
    let added = 0;
    for (const id of order) {
      const reps = lists.get(id)[pass];
      if (!reps) continue;
      out.push(...reps);
      cases++;
      added++;
      if (cases >= limit) break;
    }
    if (!added) break;
  }
  return out;
}
