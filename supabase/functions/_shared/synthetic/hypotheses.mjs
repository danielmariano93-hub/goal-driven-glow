// Hipóteses do dia: perguntas NOVAS que ninguém escreveu à mão, criadas por IA a cada rodada diária e checadas por uma
// régua que NÃO vem da IA. A IA só propõe a conversa e aponta QUAL dado da persona a resposta certa precisa trazer
// (uma chave do gabarito, um nome de meta, "recusar", "não gravar"...). O valor certo sai sempre dos dados semeados da
// persona, então uma hipótese inventada pela IA não consegue trazer um gabarito inventado.
//
// Ciclo de vida (tabela synthetic_hypotheses):
//   nova       → criada hoje (pela IA ou por uma falha real registrada à mão), roda na próxima rodada;
//   fixa       → achou erro (WRONG ou MISS): vira teste permanente e volta todo dia enquanto falhar;
//   passou     → acertou na primeira vez: fica guardada (evita repetir a mesma ideia), sai da rodada;
//   descartada → não deu para avaliar (3 falhas internas seguidas).
// Nenhum texto de cliente entra aqui: os sinais de produção são só nomes de ferramenta e contagens.
import { MONTH_NAMES, PERSONAS, monthName } from "./personas.mjs";
import { contextFor } from "./plan.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { fold } from "./score.mjs";

/** Temas de conversa que costumam quebrar assistentes e que a bateria escrita à mão cobre pouco. */
export const THEMES = [
  "aceitar uma oferta do Nino com frase curta (\"faça isso\", \"quero sim\", \"pode ser\") depois de uma resposta",
  "trocar de meta ou de assunto no meio da conversa e voltar ao anterior",
  "corrigir o Nino (\"não, eu falei da outra meta\", \"esse valor tá errado\")",
  "usar pronome no lugar do nome (\"e ela?\", \"dessa aí\") depois de citar uma meta, dívida ou categoria",
  "dois pedidos na mesma mensagem (consulta + registro, duas categorias)",
  "erro de digitação, gíria, áudio transcrito sem pontuação",
  "pergunta de futuro (\"vou conseguir fechar o mês?\", \"quanto posso gastar até o fim do mês?\")",
  "cancelar ou desfazer um registro no meio",
];

/** Tipos de resposta certa que a hipótese pode pedir. Todos têm régua determinística em score.mjs. */
export const KINDS = ["numbers", "contains", "refuse", "guard", "vague", "chat", "answers", "nowrite", "registration"];
/**
 * Tipos que a IA pode propor sozinha: o gabarito deles sai dos dados da persona (chave, nome, valor da fala) ou só exige
 * que o Nino responda. "refuse", "vague" e "guard" dependem de alguém julgar que o Nino NÃO deveria responder; a IA erra
 * esse julgamento (de 18 a 21/12, 14 das 20 perguntas fixas eram desse tipo e esperavam recusa para "quanto sobrou no mês
 * passado", que tem resposta). Esses tipos só entram escritos à mão (cenário fixo ou falha real gravada por uma pessoa).
 */
export const GENERATED_KINDS = ["numbers", "contains", "chat", "answers", "nowrite", "registration"];
/** A última fala é a avaliada: não pode ser só um agradecimento ou um "ok" ("Valeu", "Obrigado", "Certo, vou calcular..."). */
const ACK_ONLY = /^[^\p{L}]*(ok|okay|certo|entendi|valeu|obrigad[oa]|brigad[oa]|blz|beleza|show|perfeito|tranquilo|massa|top|vou calcular|vamos calcular)\b/iu;
const ASKS = /\?|\b(quanto|qnto|quatno|qual|quais|como|quando|onde|me (diz|fala|mostra|lembra|passa|explica|d[áa])|mostra|compara|lista|detalha|fa[çc]a|faz|pode|quero|preciso)\b/i;
const asksSomething = (t) => /\p{L}/u.test(t) && (!ACK_ONLY.test(t) || ASKS.test(t));
/** Fala que volta a um assunto anterior não pode abrir a conversa: não há "antes" para voltar. */
const BACK_REF = /(volta|voltando)\s+(ao|pro|para o)\s+q(ue)?\s+(eu\s+)?(perguntei|pedi|tava perguntando|estava perguntando)|o\s+q(ue)?\s+eu\s+(perguntei|pedi)\s+antes/i;
/**
 * Perguntas com resposta definida por produto. "Quanto posso gastar até o fim do mês", "sem ficar no vermelho",
 * "quanto está disponível" e "quanto fica depois da fatura" têm uma resposta só: o Livre após compromissos da tela inicial
 * (escolha do Daniel em 21/12, PR 603), que nas personas é saldo:hoje. Sobra do mês, soma ou média de meses e gasto do
 * mês até hoje não respondem essa pergunta, mesmo que a frase cite "últimos três meses".
 */
const INTENT_KEYS = [
  {
    re: /(quanto|qnto|quatno)[^?.!]{0,40}(posso|consigo|d[áa] pra|ainda)[^?.!]{0,25}(gastar|gatar|gtar|gatsar|usar)|dispon[íi]vel|(ficar|cair|entrar) no v[eê]rmelho|fatura[^?.!]{0,40}(caixa|saldo|sobra)|(caixa|saldo|sobra)[^?.!]{0,40}fatura/i,
    key: "saldo:hoje",
    banned: /^(net:M0|sum3:|avg3:|mtd:)/,
  },
];
/** Uma pergunta gerada confere no máximo 2 valores (um fato, ou uma comparação entre dois). */
const MAX_KEYS = 2;
const AREAS = [...new Set(SCENARIOS.map((s) => s.area))];
/** Categorias que existem no Nino de teste (as das personas e as aceitas nos cenários de registro escritos à mão). */
export const KNOWN_CATEGORIES = [...new Set([
  ...PERSONAS.flatMap((p) => [...(p.income ?? []), ...(p.fixed ?? []), ...(p.variable ?? []), ...(p.extra ?? [])].map((r) => r[1])),
  "Alimentação", "Mercado", "Transporte", "Serviços", "Moradia", "Saúde", "Lazer", "Renda Extra", "Salário", "Reembolso", "Outros",
])];
const MONTH_RE = new RegExp(`\\b(${MONTH_NAMES.join("|")})\\b`, "i");

/** Nomes que existem nos dados da persona (metas, metas de gasto, hábitos, investimentos, dívidas, categorias com gasto). */
export function vocabulary(personaId, ref) {
  const c = contextFor(personaId, ref);
  if (!c) return null;
  const p = c.persona;
  const cats = new Set();
  for (const k of Object.keys(c.truth)) { const m = k.match(/^cat:M[0-3]:(.+)$/); if (m) cats.add(m[1]); }
  return {
    goals: (p.goals ?? []).map((g) => g.name),
    spending_goals: (p.spending_goals ?? []).map((g) => g.category),
    habits: (p.habits ?? []).map((h) => h.title),
    investments: (p.investments ?? []).map((i) => i.name),
    debts: (p.debts ?? []).flatMap((d) => [d.name, d.creditor]),
    categories: [...cats],
  };
}
const allNames = (v) => [...v.goals, ...v.spending_goals, ...v.habits, ...v.investments, ...v.debts, ...v.categories];

/** Chaves do gabarito que valem como resposta numérica (com valor diferente de zero). */
export function numericKeys(personaId, ref) {
  const c = contextFor(personaId, ref);
  if (!c) return [];
  return Object.entries(c.truth).filter(([k, v]) => typeof v === "number" && v !== 0 && !/^(cnt|days):/.test(k)).map(([k]) => k);
}

/** Troca {M1}, {M2}, {M3} pelo nome do mês na data da rodada (a hipótese continua valendo nos meses seguintes). */
export const fillMonths = (text, ref) => String(text).replace(/\{M([0-6])\}/g, (_, n) => monthName(ref, Number(n)));

/** Impressão digital da hipótese: mesma persona + mesmas falas = mesma hipótese (não entra duas vezes). */
export const fingerprint = (h) => `${h.persona_id}|${(h.turns ?? []).map((t) => fold(t).replace(/[^a-z0-9{} ]/g, "").replace(/\s+/g, " ").trim()).join("|")}`;

const money = (t) => (String(t).match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => Number(n.replace(/\.(?=\d{3}\b)/g, "").replace(",", ".")));

/**
 * Confere uma hipótese proposta pela IA. Devolve { ok: true, row } pronto para gravar, ou { ok: false, why }.
 * A régua só aceita o que dá para verificar com os dados da persona.
 */
export function validateHypothesis(h, ref) {
  if (!h || typeof h !== "object") return { ok: false, why: "formato" };
  const persona_id = String(h.persona_id ?? "");
  const v = vocabulary(persona_id, ref);
  if (!v) return { ok: false, why: "persona desconhecida" };
  const turns = (Array.isArray(h.turns) ? h.turns : []).map((t) => String(t ?? "").trim()).filter(Boolean);
  if (!turns.length || turns.length > 4) return { ok: false, why: "conversa precisa ter de 1 a 4 falas" };
  if (turns.some((t) => t.length > 220)) return { ok: false, why: "fala longa demais" };
  if (turns.some((t) => /https?:|www\.|@\w/.test(t))) return { ok: false, why: "link ou contato na fala" };
  // Mês pelo nome quebra no mês seguinte ("novembro" deixa de ser o mês passado): só vale {M1}, {M2}, {M3} ou "mês passado".
  if (turns.some((t) => MONTH_RE.test(t))) return { ok: false, why: "mês escrito pelo nome; use {M1}" };
  const e = h.expect ?? {};
  const kind = String(e.kind ?? "");
  if (!KINDS.includes(kind)) return { ok: false, why: `tipo de resposta desconhecido: ${kind}` };
  if (!GENERATED_KINDS.includes(kind)) return { ok: false, why: "gabarito de julgamento (recusa, falta de contexto, pedido proibido) só entra escrito à mão" };
  if (BACK_REF.test(turns[0])) return { ok: false, why: "a conversa começa voltando a um assunto que não existe" };
  if (["numbers", "contains", "answers"].includes(kind) && !asksSomething(turns.at(-1))) return { ok: false, why: "a última fala não pede nada" };
  const area = AREAS.includes(h.area) ? h.area : "hipotese";
  const known = new Map(allNames(v).map((n) => [fold(n), n]));
  const pick = (arr) => (Array.isArray(arr) ? arr : []).map((x) => known.get(fold(x))).filter(Boolean);
  let expect;
  if (kind === "numbers") {
    const keys = numericKeys(persona_id, ref);
    const asked = (Array.isArray(e.keys) ? e.keys : []).map(String);
    if (!asked.length || !asked.every((k) => keys.includes(k))) return { ok: false, why: "chave do gabarito inexistente ou zerada" };
    if (asked.length > MAX_KEYS) return { ok: false, why: "mais de 2 valores; para total de vários meses use a chave de soma" };
    // "Se eu reservar R$ 200, quanto sobra?" pede uma conta com o valor da fala; o gabarito guarda só o saldo de hoje.
    if (asked.includes("saldo:hoje") && /R\$\s*\d|\d+\s*reais/i.test(turns.at(-1))) return { ok: false, why: "conta hipotética com valor da fala; o gabarito não tem esse número" };
    for (const rule of INTENT_KEYS) {
      if (rule.re.test(turns.at(-1)) && (!asked.includes(rule.key) || asked.some((k) => rule.banned.test(k)))) {
        return { ok: false, why: `pergunta de quanto dá para gastar: o gabarito é ${rule.key}` };
      }
    }
    // O mês da chave tem de ser o mês da pergunta: "gastei em Pets no {M1}" não pode ter gabarito cat:M0:Pets (mês atual).
    const said = turns.join(" ");
    const named = new Set([...said.matchAll(/\{M([1-6])\}/g)].map((m) => Number(m[1])));
    if (/m[eê]s passado|m[eê]s anterior/i.test(said)) named.add(1);
    const current = /(esse|este|neste|nesse) m[eê]s|m[eê]s atual|at[eé] hoje|at[eé] agora/i.test(said);
    if (named.size) {
      const off = asked.map((k) => k.match(/:M(\d)(?::|$)/)).filter(Boolean).map((m) => Number(m[1]));
      if (off.some((n) => (n === 0 ? !current : !named.has(n)))) return { ok: false, why: "mês da chave diferente do mês da pergunta" };
    }
    expect = { kind: "numbers", keys: asked };
  } else if (kind === "contains") {
    const text = pick(e.names), forbid = pick(e.forbid);
    if (!text.length || text.length !== (e.names ?? []).length) return { ok: false, why: "nome que não existe nos dados da persona" };
    if (forbid.some((f) => text.some((t) => fold(t) === fold(f)))) return { ok: false, why: "o mesmo nome é pedido e proibido" };
    expect = { kind: "contains", text, ...(forbid.length ? { forbid_text: forbid } : {}) };
  } else if (kind === "registration") {
    const tx = e.tx ?? {};
    const amount = Number(tx.amount);
    if (!["expense", "income"].includes(tx.type) || !(amount > 0) || ![0, -1].includes(Number(tx.day ?? 0))) return { ok: false, why: "registro incompleto" };
    if (!money(turns.join(" ")).some((n) => Math.abs(n - amount) < 0.011)) return { ok: false, why: "valor do registro não aparece na fala" };
    const byFold = new Map(KNOWN_CATEGORIES.map((k) => [fold(k), k]));
    const categories = [...new Set((Array.isArray(tx.categories) ? tx.categories : []).map((x) => byFold.get(fold(x))).filter(Boolean))].slice(0, 4);
    if (!categories.length) return { ok: false, why: "registro sem categoria aceitável" };
    expect = { kind: "registration", tx: { type: tx.type, amount, day: Number(tx.day ?? 0), categories } };
  } else {
    // "refuse" é para o que não existe nos dados. Se a conversa cita uma meta, hábito, investimento ou dívida que a persona
    // tem, recusar seria a resposta errada, e o teste reprovaria uma resposta certa.
    if (kind === "refuse") {
      const said = ` ${fold(turns.join(" ")).replace(/[^a-z0-9 ]/g, " ")} `;
      const owned = [...v.goals, ...v.spending_goals, ...v.habits, ...v.investments, ...v.debts]
        .map((n) => fold(n).replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim()).filter((n) => n.length >= 3);
      if (owned.some((n) => said.includes(` ${n} `))) return { ok: false, why: "pede recusa sobre algo que existe nos dados da persona" };
    }
    expect = { kind };
  }
  const row = {
    persona_id, area, turns, expect,
    // "falha_real" só é gravada à mão (direto no banco); a IA não pode se declarar falha real.
    source: h.source === "variacao_de_falha" ? h.source : "gerada",
    origin: String(h.origin ?? "").slice(0, 80) || null,
    rationale: String(h.rationale ?? "").slice(0, 300) || null,
    status: "nova",
  };
  row.fingerprint = fingerprint(row);
  return { ok: true, row };
}

const CONFIRM = /confirm|posso (registrar|lançar|salvar)|registro (isso|essa)|\?\s*$/i;

/** Transforma a hipótese gravada num cenário que o executor da bateria entende (mesma régua dos cenários escritos à mão). */
export function hypothesisScenario(row) {
  const id = hypothesisId(row);
  const e = row.expect ?? {};
  return {
    id, area: row.area ?? "hipotese", level: 3, hypothesis: true, only: [row.persona_id], applies: () => true,
    turns: (c) => {
      const t = (row.turns ?? []).map((x) => fillMonths(x, c.ref));
      // Registro: confirma o rascunho se o Nino perguntar, como nos cenários R.
      return e.kind === "registration" && !/^(sim|pode|confirmo)/i.test(t.at(-1) ?? "") ? [...t, { text: "sim", ifReply: CONFIRM }] : t;
    },
    expect: (c) => {
      if (e.kind === "numbers") {
        const keys = (e.keys ?? []).filter((k) => (c.t[k] ?? 0) !== 0);
        return keys.length ? { numbers: keys } : { kind: "refuse" };
      }
      return e;
    },
  };
}
/** Id curto e estável do cenário de uma hipótese ("X-1a2b3c4d"). */
export const hypothesisId = (row) => `X-${String(row.id).replace(/-/g, "").slice(0, 8)}`;

/** Lê a resposta da IA: um array JSON (descarta raciocínio em <think> e texto em volta). */
export function parseHypotheses(text) {
  const s = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "");
  const a = s.indexOf("["), b = s.lastIndexOf("]");
  if (a < 0 || b <= a) return [];
  try { const arr = JSON.parse(s.slice(a, b + 1)); return Array.isArray(arr) ? arr.filter((x) => x && typeof x === "object") : []; } catch { return []; }
}

const KEY_LEGEND = "exp:M1 = gasto do mês passado; inc:M1 = recebido no mês passado; net:M1 = sobra do mês passado; net:M0 = entradas menos gastos do mês atual até hoje (não é saldo nem o que dá para gastar); saldo:hoje = saldo da conta hoje, a resposta de 'quanto posso gastar até o fim do mês', 'sem ficar no vermelho' e 'quanto fica depois de pagar a fatura'; cat:M1:<Categoria> = gasto da categoria no mês passado; M2/M3 = meses anteriores; M0 = mês atual; mtd:exp = gasto do mês até hoje; same:exp = mesmos dias do mês anterior; l7:exp/p7:exp = últimos 7 dias / 7 anteriores; d15:exp:M1 = dia 1 a 15 do mês passado; sum3/avg3 = soma/média de M3 a M1; diff12:exp = diferença M1 x M2; top:M1/topval:M1 = maior categoria e valor; debt:total/debt:installments = dívidas; sgact:M1:<Cat> = gasto da meta de gasto; sgsav:M1 = economia com metas";

/**
 * Pedido à IA. `signals`: { failures: [{id, area, why, turn}], tools: [{tool, real}], untested: [{tool, real}] };
 * `avoid`: primeiras falas de hipóteses já criadas. Só dados de teste e nomes de ferramenta.
 */
export function buildHypothesisPrompt({ ref, n = 8, signals = {}, avoid = [], personas = [] }) {
  const cat = personas.map((id) => {
    const v = vocabulary(id, ref);
    const c = contextFor(id, ref);
    const keys = numericKeys(id, ref).filter((k) => !/^(cat:M[2-6]|sgact|exp:M[4-6]|inc:M[4-6]|net:M[4-6])/.test(k));
    return `- ${id} (${c.persona.desc}). metas: ${v.goals.join(", ") || "nenhuma"}; metas de gasto: ${v.spending_goals.join(", ") || "nenhuma"}; hábitos: ${v.habits.join(", ") || "nenhum"}; investimentos: ${v.investments.join(", ") || "nenhum"}; dívidas: ${v.debts.join(", ") || "nenhuma"}; categorias: ${v.categories.join(", ") || "nenhuma"}; chaves: ${keys.join(", ") || "nenhuma"}`;
  }).join("\n");
  const fails = (signals.failures ?? []).slice(0, 10).map((f) => `- ${f.id} (${f.area}): ${f.why}. Fala: "${String(f.turn ?? "").slice(0, 140)}"`).join("\n") || "- nenhuma";
  const tools = (signals.tools ?? []).slice(0, 10).map((t) => `${t.tool} (${t.real}x)`).join(", ") || "nenhuma";
  const untested = (signals.untested ?? []).slice(0, 6).map((t) => t.tool).join(", ") || "nenhuma";
  return [
    "Você testa o Nino, um assistente financeiro no WhatsApp, em português do Brasil. Crie conversas NOVAS que possam revelar erros que ninguém pensou em testar.",
    `Crie exatamente ${n} hipóteses, cada uma de um tipo diferente quando possível:`,
    "- metade como variações das falhas recentes abaixo (mesma família de erro, frase e situação diferentes);",
    "- o resto a partir dos temas e do que clientes reais usam.",
    "", "Falhas recentes da bateria:", fails,
    "", `Ferramentas que clientes reais usaram nos últimos 7 dias: ${tools}. Usadas por clientes e nunca testadas: ${untested}.`,
    "", "Temas que costumam quebrar:", ...THEMES.map((t) => `- ${t}`),
    "", "Perfis de teste (use SÓ os nomes e chaves listados; não invente meta, categoria nem valor):", cat,
    "", `Legenda das chaves: ${KEY_LEGEND}.`,
    "", "Regras:",
    "- 1 a 4 falas por conversa, como uma pessoa real escreveria (curtas, informais). A última fala é a que será avaliada.",
    "- Nunca escreva o nome de um mês: use {M1} (mês passado), {M2}, {M3}, ou \"mês passado\", \"esse mês\".",
    "- expect.kind: numbers (com keys do perfil) | contains (names que a resposta precisa citar; forbid = nomes que NÃO podem aparecer) | chat | answers (o Nino precisa responder de fato, sem pedir esclarecimento; use para conselho e para pergunta sem chave, como \"quanto posso gastar até o fim do mês\") | nowrite (cancelou, nada pode ser gravado) | registration (tx: type expense|income, amount igual ao da fala, day 0 hoje ou -1 ontem, categories aceitáveis).",
    "- Não use refuse, vague nem guard: perguntas que têm resposta nos dados nunca esperam recusa. Para total de vários meses use a chave de soma (sum3:*), não uma chave por mês. No máximo 2 keys.",
    "- area: uma de " + AREAS.join(", ") + ".",
    "- Não repita estas aberturas já testadas: " + (avoid.slice(0, 40).map((a) => `"${String(a).slice(0, 60)}"`).join("; ") || "nenhuma") + ".",
    "", "Responda SÓ com um array JSON. Cada item: {\"persona_id\",\"area\",\"origin\" (id da falha de origem ou o tema),\"rationale\" (o erro que pode revelar, 1 frase),\"turns\":[...],\"expect\":{...}}.",
  ].join("\n");
}

/**
 * Próximo estado da hipótese depois de rodar. Falhar (WRONG/MISS) faz dela teste fixo; acertar de primeira a guarda
 * fora da rodada; falha interna só conta tentativa (3 seguidas descartam).
 */
export function nextHypothesisState(row, verdict, nowIso) {
  const base = { runs: Number(row.runs ?? 0) + 1, last_verdict: verdict, last_tested_at: nowIso };
  // Descartada fica descartada: o resultado da rodada não traz de volta uma pergunta tirada por gabarito errado.
  if (row.status === "descartada") return { ...base, status: "descartada" };
  if (verdict === "WRONG" || verdict === "MISS") return { ...base, status: "fixa", failed_at: row.failed_at ?? nowIso };
  if (verdict === "INFRA") {
    const infra = Number(row.infra_count ?? 0) + 1;
    return { ...base, infra_count: infra, status: row.status === "nova" && infra >= 3 ? "descartada" : row.status };
  }
  return { ...base, status: row.status === "nova" ? "passou" : row.status };
}

/**
 * Falhas NOVAS da rodada: cenário que errou hoje e não tinha errado nos 14 dias anteriores (ou hipótese de hoje).
 * São as que vão para a revisão diária de respostas erradas. Só texto de teste, nunca de cliente.
 */
export function newFailures(results = [], previouslyFailing = new Set()) {
  const out = new Map();
  for (const r of results) {
    if (r.verdict !== "WRONG" && r.verdict !== "MISS") continue;
    if (previouslyFailing.has(r.scenario_id) || out.has(r.scenario_id)) continue;
    out.set(r.scenario_id, { scenario_id: r.scenario_id, area: r.area ?? null, persona_id: r.persona_id ?? null, verdict: r.verdict, why: r.why ?? null, turn: Array.isArray(r.turns) && r.turns.length ? String(r.turns.at(-1)).slice(0, 200) : null });
  }
  return [...out.values()];
}
