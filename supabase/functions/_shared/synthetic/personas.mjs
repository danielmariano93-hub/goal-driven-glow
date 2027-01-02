// Perfis financeiros sintéticos do Nino. Tudo é determinístico: mesma persona + mesma data de referência
// => mesmos lançamentos. O gabarito (`buildTruth`) sai da PRÓPRIA lista semeada, não do código do Nino.
// Só categorias globais (as mesmas que toda conta tem). Sem cartão de crédito nesta versão (ver docs).

export function rng(seed) {
  let h = 1779033703 ^ String(seed).length;
  for (const ch of String(seed)) { h = Math.imul(h ^ ch.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n) => String(n).padStart(2, "0");
export const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const monthKey = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
/** Mês relativo: offset 0 = mês de `ref`, 1 = anterior, ... */
export function monthAt(ref, offset) {
  return new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() - offset, 1));
}
export const MONTH_NAMES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
export const monthName = (ref, offset) => MONTH_NAMES[monthAt(ref, offset).getUTCMonth()];

const round2 = (n) => Math.round(n * 100) / 100;

// Definições: cada linha recorrente = [descrição, categoria, dia do mês, valor base, variação (0..1)].
export const PERSONAS = [
  { id: "clt_estavel", nome: "Marina (CLT estável)", desc: "salário fixo, aluguel, rotina previsível",
    income: [["Salário", "Salário", 5, 5200, 0]], fixed: [["Aluguel", "Moradia", 8, 1400, 0], ["Internet", "Serviços", 12, 110, 0], ["Netflix", "Assinaturas", 15, 55, 0]],
    variable: [["Mercado", "Mercado", 6, 420, 0.4], ["Uber", "Transporte", 5, 38, 0.6], ["iFood", "Alimentação", 6, 52, 0.5], ["Cinema", "Lazer", 1, 70, 0.3]],
    goals: [{ name: "Reserva de emergência", target_amount: 15000 }],
    habits: [{ title: "Ler 10 páginas", kind: "do_daily", area: "mind" }, { title: "Treinar", kind: "do_weekly_count", area: "body", weekly_target: 3 }],
    spending_goals: [{ category: "Mercado", limit: 900, baseline: 1300 }],
    // Ticket Alimentação com a recarga do próximo ciclo caindo antes do dia previsto (caso real de 21/12: a empresa
    // antecipou a recarga de 27/12 para 18/12). O saldo do ciclo não pode ficar inflado com ela.
    benefit: { monthly_credit: 900, carries_over: true, early: true },
    investments: [{ name: "Tesouro Selic", category: "Renda fixa", institution: "Tesouro Direto", invested_amount: 3000 }, { name: "CDB Banco Teste", category: "Renda fixa", institution: "Banco Teste", invested_amount: 1500 }] },
  { id: "autonomo_irregular", nome: "Rafael (autônomo)", desc: "renda que oscila de mês a mês",
    income: [["Projeto site", "Renda Extra", 9, 3200, 0.8], ["Projeto logo", "Renda Extra", 21, 1800, 0.9]], fixed: [["Aluguel", "Moradia", 5, 1100, 0]],
    variable: [["Mercado", "Mercado", 5, 380, 0.5], ["Gasolina", "Transporte", 5, 150, 0.4], ["Almoço", "Alimentação", 14, 38, 0.5]], goals: [] },
  { id: "endividada", nome: "Carla (com dívidas)", desc: "salário baixo e duas dívidas ativas",
    income: [["Salário", "Salário", 5, 3100, 0]], fixed: [["Aluguel", "Moradia", 10, 950, 0], ["Luz", "Serviços", 15, 160, 0.2]],
    variable: [["Mercado", "Mercado", 6, 520, 0.3], ["Farmácia", "Saúde", 3, 90, 0.7], ["Ônibus", "Transporte", 20, 140, 0.1]],
    debts: [{ name: "Empréstimo pessoal", creditor: "Banco Azul", original_amount: 9000, outstanding_balance: 6400, installment_amount: 450, installments_total: 24, installments_paid: 8, due_day: 12, interest_rate_pct: 3.2 },
            { name: "Financiamento moto", creditor: "Financeira Sol", original_amount: 14000, outstanding_balance: 9800, installment_amount: 620, installments_total: 30, installments_paid: 10, due_day: 20, interest_rate_pct: 1.9 }], goals: [] },
  { id: "conta_vazia", nome: "Novo usuário (conta vazia)", desc: "acabou de criar a conta, nenhum lançamento",
    income: [], fixed: [], variable: [], goals: [] },
  { id: "poucos_dados", nome: "Beto (poucos dados)", desc: "só três lançamentos no total",
    income: [], fixed: [], variable: [], extra: [["Salário", "Salário", 5, 2500, 0, 0], ["Mercado", "Mercado", 8, 310, 0, 0], ["Uber", "Transporte", 9, 27.5, 0, 0]], goals: [] },
  { id: "casal_alta_renda", nome: "Helena e Pedro (alta renda)", desc: "duas rendas, muitas categorias, meta de viagem",
    income: [["Salário Helena", "Salário", 5, 9800, 0], ["Salário Pedro", "Salário", 7, 8400, 0], ["Dividendos", "Rendimento de Investimentos", 20, 900, 0.5]],
    fixed: [["Aluguel", "Moradia", 8, 4200, 0], ["Escola", "Educação", 10, 2100, 0], ["Plano de saúde", "Saúde", 12, 1350, 0], ["Streaming", "Assinaturas", 15, 130, 0]],
    variable: [["Mercado", "Mercado", 4, 1900, 0.3], ["Restaurante", "Alimentação", 6, 240, 0.6], ["Viagem fim de semana", "Lazer", 30, 1200, 0.9], ["Pet shop", "Pets", 25, 260, 0.4], ["Roupas", "Vestuário", 40, 450, 0.8]],
    goals: [{ name: "Viagem Europa", target_amount: 40000 }] },
  { id: "estudante", nome: "Lia (estudante)", desc: "mesada e freelas, gastos pequenos, muito delivery",
    income: [["Mesada", "Presente Recebido", 1, 1200, 0], ["Freela", "Renda Extra", 18, 450, 0.9]], fixed: [["Celular", "Serviços", 10, 45, 0], ["Spotify", "Assinaturas", 14, 21.9, 0]],
    variable: [["iFood", "Alimentação", 8, 36, 0.6], ["Lanche", "Alimentação", 12, 18, 0.5], ["Show", "Lazer", 2, 120, 0.8], ["Xerox", "Educação", 3, 25, 0.5]], goals: [{ name: "Notebook", target_amount: 3500 }] },
  { id: "aposentado", nome: "Seu Antônio (aposentado)", desc: "aposentadoria fixa, gasto forte com saúde",
    income: [["Aposentadoria", "Salário", 5, 3800, 0]], fixed: [["Plano de saúde", "Saúde", 8, 780, 0], ["Condomínio", "Moradia", 10, 620, 0]],
    variable: [["Farmácia", "Saúde", 2, 210, 0.5], ["Mercado", "Mercado", 6, 560, 0.3], ["Presente neto", "Presentes", 20, 90, 0.8]], goals: [] },
  { id: "poupador", nome: "Diego (poupador)", desc: "gasta menos da metade do que ganha",
    income: [["Salário", "Salário", 5, 8000, 0]], fixed: [["Aluguel", "Moradia", 8, 1500, 0]],
    variable: [["Mercado", "Mercado", 6, 600, 0.3], ["Transporte", "Transporte", 5, 120, 0.4], ["Lazer", "Lazer", 2, 200, 0.7]], goals: [{ name: "Apartamento", target_amount: 120000 }],
    habits: [{ title: "Caminhar", kind: "do_weekly_count", area: "body", weekly_target: 4 }, { title: "Revisar gastos da semana", kind: "do_weekly_count", area: "money", weekly_target: 1 }],
    spending_goals: [{ category: "Mercado", limit: 1300, baseline: 1700 }, { category: "Lazer", limit: 500, baseline: 650 }],
    investments: [{ name: "Tesouro IPCA", category: "Renda fixa", institution: "Tesouro Direto", invested_amount: 20000 }, { name: "Fundo de ações", category: "Fundos", institution: "Banco Teste", invested_amount: 8000 }] },
  { id: "gastador_lazer", nome: "Bia (gasta com lazer)", desc: "lazer e restaurantes dominam o orçamento",
    income: [["Salário", "Salário", 5, 6000, 0]], fixed: [["Aluguel", "Moradia", 8, 1600, 0]],
    variable: [["Balada", "Lazer", 3, 260, 0.6], ["Restaurante", "Alimentação", 4, 170, 0.5], ["Bar", "Lazer", 6, 140, 0.6], ["Mercado", "Mercado", 8, 380, 0.3]],
    // Mesmo desenho de metas da conta real que achou a falha de 15/12: uma meta de poupança com nome curto ("Dízimo")
    // ao lado de metas de GASTO por categoria. Pedir o próximo passo da meta de lazer não pode responder sobre o Dízimo.
    goals: [{ name: "Dízimo", target_amount: 2400 }],
    spending_goals: [{ category: "Alimentação", limit: 750, baseline: 900 }, { category: "Lazer", limit: 1500, baseline: 1800 }] },
  { id: "mes_no_vermelho", nome: "Júlio (no vermelho)", desc: "gasta mais do que ganha todo mês",
    income: [["Salário", "Salário", 5, 2800, 0]], fixed: [["Aluguel", "Moradia", 8, 1300, 0]],
    variable: [["Mercado", "Mercado", 6, 700, 0.2], ["Delivery", "Alimentação", 5, 90, 0.4], ["Roupas", "Vestuário", 25, 380, 0.6], ["Lazer", "Lazer", 15, 450, 0.5]], goals: [] },
  // Salário que cai antes do dia previsto e chega pelo extrato como TED (caso real de 21/12: o de 27/12 caiu em 18/12,
  // marcado como Salário). Precisa contar como renda e a previsão não pode esperar outro salário no dia previsto.
  { id: "salario_antecipado", nome: "Paula (salário antecipado)", desc: "salário pago antes do dia, chegando por TED",
    income: [], fixed: [["Aluguel", "Moradia", 10, 1500, 0], ["Internet", "Serviços", 12, 100, 0]],
    variable: [["Mercado", "Mercado", 6, 500, 0.3], ["Uber", "Transporte", 5, 40, 0.5]],
    early_salary: { amount: 6200 }, goals: [] },
  { id: "dono_de_pet", nome: "Sofia (tutora de pets)", desc: "gastos recorrentes com pets e saúde",
    income: [["Salário", "Salário", 5, 4500, 0]], fixed: [["Aluguel", "Moradia", 8, 1300, 0]],
    variable: [["Ração", "Pets", 10, 210, 0.2], ["Veterinário", "Pets", 18, 320, 0.8], ["Mercado", "Mercado", 6, 450, 0.3], ["Consulta", "Saúde", 22, 180, 0.7]], goals: [] },
];

const MONTHS_BACK = 6;

const addDaysIso = (iso, n) => ymd(new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + n)));
const creditOn = (y, m0, day) => ymd(new Date(Date.UTC(y, m0, Math.min(day, new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate()))));

/**
 * Ticket Alimentação da persona, montado em torno de `ref`: o dia da recarga cai ~6 dias depois de hoje, a recarga deste
 * ciclo entrou no dia certo, houve 3 gastos e a recarga do PRÓXIMO ciclo já caiu 3 dias atrás (antecipada). O gabarito é
 * conta simples sobre essas linhas (não usa o motor do app): saldo do ciclo = leitura + recarga − gastos; o cartão
 * mostra isso mais a recarga antecipada.
 */
/**
 * Salário mensal no dia d (~6 dias depois de hoje, até 28): pago no dia nos meses anteriores e, no ciclo de agora,
 * 3 dias atrás, antes do dia previsto, chegando como TED (`external_transfer_in`) já com a categoria Salário, como numa
 * importação de extrato. O perfil diz renda mensal no dia d.
 */
export function buildEarlySalary(s, ref) {
  const today = ymd(ref);
  const day = Math.min(28, Number(addDaysIso(today, 6).slice(8, 10)));
  const txs = [];
  for (let off = MONTHS_BACK; off >= 0; off--) {
    const m = monthAt(ref, off);
    const due = creditOn(m.getUTCFullYear(), m.getUTCMonth(), day);
    if (due <= today) txs.push({ date: due, type: "income", amount: s.amount, category: "Salário", description: "Salário", account: "Conta corrente", status: "confirmed" });
  }
  // Cai 3 dias antes de hoje, mas nunca no mês anterior (nos dias 1–3 do mês cai no dia 1 ou hoje), para que o
  // salário antecipado seja sempre renda do mês corrente e as perguntas A01/A02 valham em qualquer dia.
  const paid = addDaysIso(today, -Math.min(3, Number(today.slice(8, 10)) - 1));
  txs.push({ date: paid, type: "income", amount: s.amount, category: "Salário", description: "TED Salário EMPRESA SA", account: "Conta corrente", status: "confirmed", movement_kind: "external_transfer_in" });
  return { txs, income_settings: { approximate_monthly_income: s.amount, income_frequency: "mensal", income_day: day }, paid };
}

export function buildBenefit(b, ref) {
  const today = ymd(ref);
  const creditDay = Math.min(28, Number(addDaysIso(today, 6).slice(8, 10)));
  const y = ref.getUTCFullYear(), m = ref.getUTCMonth();
  const thisMonth = creditOn(y, m, creditDay);
  const next = thisMonth > today ? thisMonth : creditOn(y, m + 1, creditDay);
  const prev = thisMonth <= today ? thisMonth : creditOn(y, m - 1, creditDay);
  const reading = 140, spend = 35;
  const entries = [
    { kind: "balance_reading", amount: reading, occurred_on: addDaysIso(prev, -1) },
    { kind: "credit", amount: b.monthly_credit, occurred_on: prev },
    { kind: "spend", amount: spend, occurred_on: addDaysIso(prev, 2), merchant: "Restaurante" },
    { kind: "spend", amount: spend, occurred_on: addDaysIso(prev, 8), merchant: "Padaria" },
    { kind: "spend", amount: spend, occurred_on: addDaysIso(prev, 14), merchant: "Restaurante" },
  ];
  if (b.early) entries.push({ kind: "credit", amount: b.monthly_credit, occurred_on: addDaysIso(today, -3) });
  const cycle = round2(reading + b.monthly_credit - 3 * spend);
  const funded = b.early ? b.monthly_credit : 0;
  return {
    wallet: { name: "Ticket Alimentação", kind: "food", monthly_credit: b.monthly_credit, credit_day: creditDay, carries_over: b.carries_over },
    entries,
    truth: { cycle, card: round2(cycle + funded), funded, next },
  };
}

/** Gera accounts/transactions/debts/goals da persona. `ref` = data de referência (hoje, UTC). */
export function buildSpec(persona, ref = new Date()) {
  const r = rng(`${persona.id}`);
  const txs = [];
  const today = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  const add = (desc, category, type, day, base, variation, monthOffset) => {
    const m = monthAt(ref, monthOffset);
    const last = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 0)).getUTCDate();
    const date = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), Math.min(day, last)));
    if (date.getTime() > today) return; // nada no futuro
    const amount = round2(base * (1 + (r() * 2 - 1) * variation));
    txs.push({ date: ymd(date), type, amount: Math.max(1, amount), category, description: desc, account: "Conta corrente", status: "confirmed" });
  };
  for (let off = MONTHS_BACK; off >= 0; off--) {
    for (const [d, c, day, base, v] of persona.income ?? []) add(d, c, "income", day, base, v, off);
    for (const [d, c, day, base, v] of persona.fixed ?? []) add(d, c, "expense", day, base, v, off);
    for (const [d, c, day, base, v] of persona.variable ?? []) {
      // variáveis: 2 a 4 ocorrências por mês, espalhadas
      const n = 2 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) add(d, c, "expense", Math.max(1, Math.min(28, day + i * 6 + Math.floor(r() * 3))), base / (n / 2), v, off);
    }
  }
  for (const [d, c, day, base] of persona.extra ?? []) add(d, c, c === "Salário" ? "income" : "expense", day, base, 0, 1);
  const early = persona.early_salary ? buildEarlySalary(persona.early_salary, ref) : null;
  if (early) txs.push(...early.txs);
  txs.sort((a, b) => a.date.localeCompare(b.date) || a.description.localeCompare(b.description));
  return {
    display_name: persona.nome,
    reference_date: ymd(ref),
    accounts: [{ name: "Conta corrente", type: "checking", institution: "Banco Teste", opening_balance: 0 }],
    transactions: txs,
    debts: persona.debts ?? [],
    goals: (persona.goals ?? []).map((g) => ({ ...g, kind: "savings", target_date: ymd(new Date(Date.UTC(ref.getUTCFullYear() + 1, 11, 31))) })),
    // Hábitos, metas mensais por categoria (desde o mês retrasado, para existir mês fechado) e investimentos.
    habits: (persona.habits ?? []).map((h) => ({ ...h, started_on: ymd(monthAt(ref, 3)) })),
    spending_goals: (persona.spending_goals ?? []).map((g) => ({ ...g, start_date: ymd(monthAt(ref, 2)) })),
    investments: persona.investments ?? [],
    ...(persona.benefit ? { benefit: buildBenefit(persona.benefit, ref) } : {}),
    ...(early ? { income_settings: early.income_settings, early_salary_on: early.paid } : {}),
  };
}

/** Gabarito calculado da lista semeada (confirmados; transferências não existem aqui). Chaves: exp:M0, inc:M1,
 *  cat:M1:Mercado, net:M1, top:M1 (nome da maior categoria), topval:M1, debt:total, debt:installments, cnt:M0.
 *  Derivados (só com M1..M3 preenchidos): sum3:exp|inc|net, avg3:exp, diff12:exp, catsum12:<categoria>. */
export function buildTruth(spec, ref = new Date()) {
  const t = {};
  const idx = (offset) => monthKey(monthAt(ref, offset));
  const byMonth = {};
  for (const tx of spec.transactions) {
    if (tx.status !== "confirmed") continue;
    const k = tx.date.slice(0, 7);
    (byMonth[k] ??= []).push(tx);
  }
  for (let off = 0; off <= MONTHS_BACK; off++) {
    const k = idx(off);
    const list = byMonth[k] ?? [];
    const exp = list.filter((x) => x.type === "expense");
    const inc = list.filter((x) => x.type === "income");
    const sum = (a) => round2(a.reduce((s, x) => s + x.amount, 0));
    t[`exp:M${off}`] = sum(exp);
    t[`inc:M${off}`] = sum(inc);
    t[`net:M${off}`] = round2(sum(inc) - sum(exp));
    t[`cnt:M${off}`] = list.length;
    const cats = {};
    for (const x of exp) cats[x.category] = round2((cats[x.category] ?? 0) + x.amount);
    for (const [c, v] of Object.entries(cats)) t[`cat:M${off}:${c}`] = v;
    const top = Object.entries(cats).sort((a, b) => b[1] - a[1])[0];
    if (top) { t[`top:M${off}`] = top[0]; t[`topval:M${off}`] = top[1]; }
  }
  // Derivados (perguntas de vários passos): somas e médias de M3..M1, diferença M1 x M2, categoria somada em M1 e M2.
  if (["exp", "inc"].every((k) => [1, 2, 3].every((m) => typeof t[`${k}:M${m}`] === "number"))) {
    const sum3 = (k) => round2([1, 2, 3].reduce((a, m) => a + t[`${k}:M${m}`], 0));
    t["sum3:exp"] = sum3("exp");
    t["avg3:exp"] = round2(sum3("exp") / 3);
    t["sum3:inc"] = sum3("inc");
    t["sum3:net"] = round2(sum3("inc") - sum3("exp"));
    t["diff12:exp"] = round2(Math.abs(t["exp:M1"] - t["exp:M2"]));
    for (const key of Object.keys(t)) {
      const m = key.match(/^cat:M1:(.+)$/);
      if (m && typeof t[`cat:M2:${m[1]}`] === "number") t[`catsum12:${m[1]}`] = round2(t[key] + t[`cat:M2:${m[1]}`]);
    }
  }
  // Saldo da conta hoje: tudo que entrou menos tudo que saiu (saldo inicial 0, nada no futuro). As personas não têm conta
  // agendada nem fatura em aberto, então é também o "Livre após compromissos" da tela inicial, que o Nino usa para
  // "quanto posso gastar até o fim do mês" e "quanto fica depois de pagar a fatura" (PR 603).
  t["saldo:hoje"] = round2(spec.transactions.filter((x) => x.status === "confirmed").reduce((a, x) => a + (x.type === "income" ? x.amount : -x.amount), 0));
  // Janelas por dia (perguntas de período): mês até hoje, os mesmos dias do mês anterior, 7 dias contra os 7 anteriores,
  // dia 1 a 15 do mês anterior. Só despesas confirmadas; as datas vêm da própria lista semeada.
  {
    const refDay = ymd(ref);
    const addDays = (d, n) => ymd(new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)));
    const expSum = (from, to) => round2(spec.transactions.filter((x) => x.status === "confirmed" && x.type === "expense" && x.date >= from && x.date <= to).reduce((a, x) => a + x.amount, 0));
    const m0 = monthKey(monthAt(ref, 0)), m1 = monthKey(monthAt(ref, 1));
    const dom = Number(refDay.slice(8, 10));
    const m1Last = new Date(Date.UTC(+m1.slice(0, 4), +m1.slice(5, 7), 0)).getUTCDate();
    t["mtd:exp"] = expSum(`${m0}-01`, refDay);
    t["same:exp"] = expSum(`${m1}-01`, `${m1}-${String(Math.min(dom, m1Last)).padStart(2, "0")}`);
    t["l7:exp"] = expSum(addDays(refDay, -6), refDay);
    t["p7:exp"] = expSum(addDays(refDay, -13), addDays(refDay, -7));
    t["d15:exp:M1"] = expSum(`${m1}-01`, `${m1}-15`);
    t["days:mtd"] = dom;
  }
  // Metas por categoria no mês fechado (M1): gasto real e economia frente à referência (só a parte positiva conta,
  // igual ao fechamento do Nino).
  if ((spec.spending_goals ?? []).length) {
    let sav = 0;
    for (const g of spec.spending_goals) {
      const actual = t[`cat:M1:${g.category}`] ?? 0;
      t[`sgact:M1:${g.category}`] = actual;
      sav += Math.max(0, round2(g.baseline - actual));
    }
    t["sgsav:M1"] = round2(sav);
    t["sgmet:M1"] = spec.spending_goals.filter((g) => (t[`cat:M1:${g.category}`] ?? 0) <= g.limit).length;
  }
  // Salário antecipado: o valor do salário que já caiu neste ciclo (antes do dia previsto).
  if (spec.early_salary_on) {
    const s = spec.transactions.find((x) => x.date === spec.early_salary_on && x.category === "Salário");
    if (s && spec.early_salary_on.slice(0, 7) === monthKey(monthAt(ref, 0))) t["sal:early"] = s.amount;
  }
  // Ticket Alimentação: saldo do ciclo (sem a recarga antecipada), o que o cartão mostra e a recarga guardada.
  if (spec.benefit) {
    t["ben:cycle"] = spec.benefit.truth.cycle;
    t["ben:card"] = spec.benefit.truth.card;
    if (spec.benefit.truth.funded) t["ben:funded"] = spec.benefit.truth.funded;
  }
  t["debt:total"] = round2((spec.debts ?? []).reduce((s, d) => s + d.outstanding_balance, 0));
  t["debt:installments"] = round2((spec.debts ?? []).reduce((s, d) => s + d.installment_amount, 0));
  return t;
}

/** Todo valor que existe de verdade nos dados da persona: lançamentos, somas por dia, por mês e por categoria,
 *  resultado do mês, metas e dívidas. Serve para separar "palpite de contexto" (valor real) de valor inventado. */
export function knownValues(spec, ref = new Date()) {
  const out = new Set();
  const add = (v) => { if (Number.isFinite(v) && v !== 0) out.add(Math.abs(round2(v))); };
  const daily = {}, cat = {};
  for (const t of spec.transactions) {
    if (t.status !== "confirmed") continue;
    add(t.amount);
    const dk = `${t.type}|${t.date}`;
    daily[dk] = (daily[dk] ?? 0) + t.amount;
    const ck = `${t.type}|${t.date.slice(0, 7)}|${t.category}`;
    cat[ck] = (cat[ck] ?? 0) + t.amount;
  }
  Object.values(daily).forEach(add);
  Object.values(cat).forEach(add);
  for (const v of Object.values(buildTruth(spec, ref))) if (typeof v === "number") add(v);
  for (const g of spec.goals ?? []) { add(g.target_amount); }
  for (const g of spec.spending_goals ?? []) { add(g.limit); add(g.baseline); }
  for (const i of spec.investments ?? []) { add(i.invested_amount); }
  for (const d of spec.debts ?? []) { add(d.original_amount); add(d.outstanding_balance); add(d.installment_amount); }
  for (const e of spec.benefit?.entries ?? []) add(e.amount);
  return [...out];
}
