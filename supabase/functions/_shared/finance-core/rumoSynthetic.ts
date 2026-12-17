// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Bateria sintética do Rumo (`rumo_synthetic.v1`).
//
// Três perfis de pessoa com uma mudança PLANTADA numa semana conhecida:
//   - entrega_2x: o delivery passa de ~1 para ~3 pedidos por semana (causa: frequência);
//   - corta_lazer: o lazer mantém a frequência e o ticket cai pela metade (causa: ticket);
//   - estavel: nada muda (qualquer mudança mostrada é alarme falso);
//   - menos_corridas (v2): transporte com muitas corridas e semanas muito variáveis cai ~40%
//     em frequência (a categoria grande e barulhenta que o v1 deixava passar);
//   - menos_em_tudo (v2): todo o dia a dia cai 30% em frequência, espalhado (só a soma mostra);
//   - estavel_cartao (v2): nada muda, mas metade das compras é no cartão e a fatura entra
//     com atraso (até ~5 semanas sem cartão no fim): mostrar "queda" aqui é alarme falso.
// Todos têm ruído de fundo, aluguel (estrutural), dízimo e farmácia (sensíveis),
// gastos sem categoria e um gasto fora da curva, para o detector provar que ignora
// o que deve ignorar. Tudo com semente: o mesmo resultado em qualquer máquina.
import { round2, type TransactionRow } from "./facts.ts";
import { shiftDays } from "./engineEnvelope.ts";
import { RUMO_TOTAL_KEY, RUMO_VERSION, detectRumoFacts, rumoRng } from "./rumo.ts";

export const RUMO_SYNTHETIC_VERSION = "rumo_synthetic.v2";
export const RUMO_SYNTHETIC_START = "2026-01-05"; // segunda-feira

export const RUMO_SYNTHETIC_CATEGORIES: Record<string, string> = {
  "rumo-cat-alim": "Alimentação",
  "rumo-cat-merc": "Mercado",
  "rumo-cat-transp": "Transporte",
  "rumo-cat-lazer": "Lazer",
  "rumo-cat-moradia": "Moradia",
  "rumo-cat-dizimo": "Dízimo",
  "rumo-cat-farmacia": "Farmácia",
};

export type RumoPersonaId =
  | "entrega_2x"
  | "corta_lazer"
  | "estavel"
  | "menos_corridas"
  | "menos_em_tudo"
  | "estavel_cartao";

export interface RumoPersona {
  id: RumoPersonaId;
  /** Série que deve mudar (null = nenhuma). */
  target: string | null;
  direction: "up" | "down" | null;
  expected_cause: "frequencia" | "ticket" | null;
}

export const RUMO_PERSONAS: RumoPersona[] = [
  { id: "entrega_2x", target: "cat:rumo-cat-alim", direction: "up", expected_cause: "frequencia" },
  { id: "corta_lazer", target: "cat:rumo-cat-lazer", direction: "down", expected_cause: "ticket" },
  { id: "estavel", target: null, direction: null, expected_cause: null },
  { id: "menos_corridas", target: "cat:rumo-cat-transp", direction: "down", expected_cause: "frequencia" },
  { id: "menos_em_tudo", target: RUMO_TOTAL_KEY, direction: "down", expected_cause: "frequencia" },
  { id: "estavel_cartao", target: null, direction: null, expected_cause: null },
];

interface Stream {
  cat: string | null;
  card?: boolean;
  rate: number; // compras por semana
  ticket: number; // valor típico
  spread: number; // dispersão log-normal
  merchants: string[];
}

function poisson(rng: () => number, lambda: number): number {
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= rng();
  } while (p > l);
  return k - 1;
}

function normal(rng: () => number): number {
  const u = Math.max(1e-12, rng());
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export interface RumoPersonaData {
  persona: RumoPersona;
  seed: number;
  change_week: number;
  weeks: number;
  txs: TransactionRow[];
}

/** Gera o histórico de um perfil. `changeWeek` = índice da primeira semana mudada. */
export function generateRumoPersona(
  persona: RumoPersona,
  seed: number,
  opts: { weeks?: number; changeWeek?: number } = {},
): RumoPersonaData {
  const weeks = opts.weeks ?? 40;
  const changeWeek = opts.changeWeek ?? 26;
  const rng = rumoRng(seed * 7919 + persona.id.length * 104729);
  const txs: TransactionRow[] = [];
  let n = 0;
  const push = (day: string, cat: string | null, amount: number, merchant: string, card = false) => {
    n += 1;
    txs.push({
      credit_card_id: card ? "rumo-card" : null,
      id: `rumo-${persona.id}-${seed}-${n}`,
      account_id: "rumo-acc",
      category_id: cat,
      type: "expense",
      status: "confirmed",
      amount: round2(amount),
      occurred_at: day,
      description: merchant,
      transfer_group_id: null,
      movement_kind: "transaction",
    });
  };

  const baseTemplate: Stream[] = [
    { cat: "rumo-cat-alim", rate: 1.2, ticket: 45, spread: 0.3, merchants: ["iFood Burger", "iFood Sushi", "Rappi Pizza"] },
    { cat: "rumo-cat-merc", rate: 1.5, ticket: 150, spread: 0.35, merchants: ["Mercado Dia", "Pão de Açúcar"] },
    { cat: "rumo-cat-transp", rate: 4, ticket: 25, spread: 0.4, merchants: ["Uber", "99"] },
    { cat: "rumo-cat-lazer", rate: 1.5, ticket: 80, spread: 0.45, merchants: ["Cinema", "Bar do Zé", "Show"] },
    { cat: "rumo-cat-farmacia", rate: 0.4, ticket: 60, spread: 0.5, merchants: ["Drogasil"] },
    { cat: null, rate: 0.4, ticket: 60, spread: 0.6, merchants: ["PIX enviado"] },
  ];
  const base = (): Stream[] => baseTemplate.map((x) => ({ ...x, merchants: [...x.merchants] }));
  if (persona.id === "menos_corridas") {
    // Transporte de quem anda muito de app: muitas corridas e semanas bem diferentes.
    const t = baseTemplate.find((x) => x.cat === "rumo-cat-transp")!;
    t.rate = 7;
    t.ticket = 28;
    t.spread = 0.6;
  }
  if (persona.id === "estavel_cartao") {
    for (const x of baseTemplate) if (x.cat === "rumo-cat-transp" || x.cat === "rumo-cat-lazer" || x.cat === "rumo-cat-merc") x.card = true;
  }
  const oneOffWeek = 5 + Math.floor(rng() * (weeks - 10));

  for (let w = 0; w < weeks; w++) {
    const weekStart = shiftDays(RUMO_SYNTHETIC_START, 7 * w);
    const streams = base();
    if (w >= changeWeek) {
      if (persona.id === "entrega_2x") {
        const s = streams.find((x) => x.cat === "rumo-cat-alim")!;
        s.rate = 3;
        s.merchants = [...s.merchants, "iFood Açaí"];
      }
      if (persona.id === "corta_lazer") {
        streams.find((x) => x.cat === "rumo-cat-lazer")!.ticket = 35;
      }
      if (persona.id === "menos_corridas") {
        streams.find((x) => x.cat === "rumo-cat-transp")!.rate = 4;
      }
      if (persona.id === "menos_em_tudo") {
        for (const x of streams) {
          if (x.cat && x.cat !== "rumo-cat-farmacia") x.rate *= 0.7;
        }
      }
    }
    for (const s of streams) {
      const count = poisson(rng, s.rate);
      for (let i = 0; i < count; i++) {
        const day = shiftDays(weekStart, Math.floor(rng() * 7));
        const amount = s.ticket * Math.exp(s.spread * normal(rng) - (s.spread * s.spread) / 2);
        push(day, s.cat, Math.max(5, amount), s.merchants[Math.floor(rng() * s.merchants.length)], s.card ?? false);
      }
    }
    // Contas do mês: aluguel e dízimo (fora do detector).
    if (shiftDays(weekStart, 6).slice(8, 10) <= "07" && shiftDays(weekStart, 6).slice(8, 10) >= "01") {
      push(shiftDays(weekStart, 2), "rumo-cat-moradia", 1500, "Aluguel");
      push(shiftDays(weekStart, 3), "rumo-cat-dizimo", 500, "Igreja");
    }
    if (w === oneOffWeek) push(shiftDays(weekStart, 4), "rumo-cat-lazer", 950, "Viagem fim de semana");
  }
  txs.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id));
  return { persona, seed, change_week: changeWeek, weeks, txs };
}

export interface RumoSyntheticRun {
  persona: RumoPersonaId;
  seed: number;
  detected: boolean;
  /** Semanas depois da mudança quando ela foi percebida (null = não percebida). */
  lag_weeks: number | null;
  /** Semanas até o primeiro aviso, "possível" ou confirmado (null = nenhum). */
  early_lag_weeks: number | null;
  cause_ok: boolean | null;
  false_alarms: { series_key: string; direction: "up" | "down"; detected_week: string }[];
  /** Avisos "possível mudança" que não correspondem a nada plantado. */
  early_false_alarms: number;
  shown: number;
  /** Avisos "possível mudança" distintos. */
  early: number;
  /** Quedas guardadas por suspeita de fatura de cartão não importada. */
  data_gap: number;
}

export interface RumoSyntheticSummary {
  version: string;
  engine_version: string;
  runs: number;
  /** Mudanças plantadas percebidas até 6 semanas depois. */
  detection_rate_6w: number;
  /** Mudanças plantadas percebidas até 8 semanas depois. */
  detection_rate_8w: number;
  /** Mudanças plantadas percebidas até 12 semanas depois, em todos os perfis. */
  detection_rate_12w: number;
  /**
   * O mesmo, só nos perfis da v1 (entrega_2x e corta_lazer): critério do portão, para
   * garantir que nada piorou. Os perfis novos são mais difíceis e ficam medidos à parte.
   */
  base_detection_rate_12w: number;
  median_lag_weeks: number | null;
  /** Primeiro aviso (possível ou confirmado) até 6 semanas depois. */
  early_detection_rate_6w: number;
  early_median_lag_weeks: number | null;
  cause_accuracy: number | null;
  /** Entre os fatos que poderiam ser mostrados, a fração que é alarme falso. */
  false_alarm_share: number;
  /** Entre os avisos "possível mudança", a fração que é alarme falso. */
  early_false_alarm_share: number;
  /** Fração de rodadas do perfil estável com algum alarme falso. */
  stable_runs_with_alarm: number;
  shown_facts: number;
  false_alarms: number;
  early_facts: number;
  early_false_alarms: number;
  data_gap_facts: number;
  by_persona: Record<string, { runs: number; detected_12w: number; early_6w: number; false_alarms: number; early_false_alarms: number }>;
  /** Portão das mudanças confirmadas (as únicas que podem ser mostradas). */
  passed: boolean;
  /** Portão dos avisos "possível mudança": enquanto falhar, eles ficam só em teste. */
  early_passed: boolean;
}

/** Perfis da v1: o portão de detecção usa só eles (não pode piorar). */
export const RUMO_BASE_PERSONAS: readonly RumoPersonaId[] = ["entrega_2x", "corta_lazer"];

export const RUMO_GATE = { minDetection: 0.8, maxFalseAlarmShare: 0.1, maxEarlyFalseAlarmShare: 0.2 } as const;

/** Fatura do cartão fecha no dia 5 e entra 4 dias depois: até lá, as compras no cartão não aparecem. */
function visibleAt(txs: TransactionRow[], asOf: string, cardLag: boolean): TransactionRow[] {
  if (!cardLag) return txs;
  let closing = `${asOf.slice(0, 8)}05`;
  if (shiftDays(closing, 4) > asOf) {
    const prev = new Date(`${asOf.slice(0, 8)}01T12:00:00Z`);
    prev.setUTCMonth(prev.getUTCMonth() - 1);
    closing = `${prev.toISOString().slice(0, 8)}05`;
  }
  return txs.filter((t) => !t.credit_card_id || t.occurred_at <= closing);
}

/** Varre semana a semana, como o motor faria em produção, e mede acerto. */
export function evaluateRumoPersona(
  data: RumoPersonaData,
  opts: { withCause?: boolean; scanFrom?: number; scanTo?: number } = {},
): RumoSyntheticRun {
  const { persona } = data;
  const scanFrom = opts.scanFrom ?? 16;
  const scanTo = Math.min(data.weeks - 1, opts.scanTo ?? data.change_week + 11);
  const seen: { key: string; split: number }[] = [];
  const seenEarly: { key: string; split: number }[] = [];
  const falseAlarms: RumoSyntheticRun["false_alarms"] = [];
  let earlyFalse = 0;
  let early = 0;
  let dataGap = 0;
  let lag: number | null = null;
  let earlyLag: number | null = null;
  let causeOk: boolean | null = null;
  let shown = 0;
  const cardLag = persona.id === "estavel_cartao";

  const classify = (f: { series_key: string; direction: "up" | "down" }, splitIdx: number) => {
    const nearChange = Math.abs(splitIdx - data.change_week) <= 3;
    const isTarget = persona.target !== null && f.series_key === persona.target && f.direction === persona.direction;
    // Soma e categorias andando junto com a mudança plantada, no mesmo sentido, são consistentes.
    const isConsistent =
      persona.target !== null &&
      f.direction === persona.direction &&
      nearChange &&
      (f.series_key === RUMO_TOTAL_KEY || persona.target === RUMO_TOTAL_KEY);
    return { hit: isTarget && nearChange, consistent: isConsistent };
  };

  for (let w = scanFrom; w <= scanTo; w++) {
    const asOf = shiftDays(RUMO_SYNTHETIC_START, 7 * w + 6);
    const all = detectRumoFacts({
      txs: visibleAt(data.txs, asOf, cardLag),
      asOf,
      categoryNames: RUMO_SYNTHETIC_CATEGORIES,
      skipCause: !(opts.withCause ?? false),
    });
    dataGap += all.filter((f) => f.data_gap).length;
    for (const f of all) {
      if (f.tier === "candidata") continue;
      const key = `${f.series_key}|${f.direction}`;
      const splitIdx = Math.round(
        (Date.parse(`${f.split_week}T12:00:00Z`) - Date.parse(`${RUMO_SYNTHETIC_START}T12:00:00Z`)) / (7 * 86400000),
      );
      const { hit, consistent } = classify(f, splitIdx);

      // Primeiro aviso de qualquer nível (possível ou confirmado).
      if (!seenEarly.some((s) => s.key === key && Math.abs(s.split - splitIdx) <= 4)) {
        seenEarly.push({ key, split: splitIdx });
        if (f.tier === "possivel") {
          early += 1;
          if (!hit && !consistent) earlyFalse += 1;
        }
        if (hit && earlyLag === null) earlyLag = w - data.change_week + 1;
      }

      if (!f.shown_eligible) continue;
      // A mesma mudança vista de novo nas semanas seguintes não conta outra vez.
      if (seen.some((s) => s.key === key && Math.abs(s.split - splitIdx) <= 4)) continue;
      seen.push({ key, split: splitIdx });
      shown += 1;
      if (hit) {
        lag = w - data.change_week + 1;
        if (opts.withCause && f.cause) causeOk = f.cause.kind === persona.expected_cause;
        continue;
      }
      if (consistent) continue;
      falseAlarms.push({ series_key: f.series_key, direction: f.direction, detected_week: f.detected_week });
    }
  }
  return {
    persona: persona.id,
    seed: data.seed,
    detected: lag !== null,
    lag_weeks: lag,
    early_lag_weeks: earlyLag,
    cause_ok: causeOk,
    false_alarms: falseAlarms,
    early_false_alarms: earlyFalse,
    shown,
    early,
    data_gap: dataGap,
  };
}

export function runRumoSyntheticBattery(
  opts: { seeds?: number[]; withCause?: boolean } = {},
): { runs: RumoSyntheticRun[]; summary: RumoSyntheticSummary } {
  const seeds = opts.seeds ?? Array.from({ length: 30 }, (_, i) => i + 1);
  const runs: RumoSyntheticRun[] = [];
  for (const persona of RUMO_PERSONAS) {
    for (const seed of seeds) {
      runs.push(evaluateRumoPersona(generateRumoPersona(persona, seed), { withCause: opts.withCause }));
    }
  }
  return { runs, summary: summarizeRumoSyntheticRuns(runs) };
}

/** Placar de um conjunto de rodadas (permite rodar a bateria em pedaços). */
export function summarizeRumoSyntheticRuns(runs: RumoSyntheticRun[]): RumoSyntheticSummary {
  const planted = runs.filter((r) => RUMO_PERSONAS.find((p) => p.id === r.persona)?.target);
  const share = (n: number, d: number) => (d ? n / d : 0);
  const within = (max: number, field: "lag_weeks" | "early_lag_weeks") =>
    share(planted.filter((r) => r[field] !== null && (r[field] as number) <= max).length, planted.length);
  const median = (xs: number[]) => {
    const v = [...xs].sort((a, b) => a - b);
    return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
  };
  const withCause = planted.filter((r) => r.cause_ok !== null);
  const shownFacts = runs.reduce((s, r) => s + r.shown, 0);
  const falseAlarms = runs.reduce((s, r) => s + r.false_alarms.length, 0);
  const earlyFacts = runs.reduce((s, r) => s + r.early, 0);
  const earlyFalse = runs.reduce((s, r) => s + r.early_false_alarms, 0);
  const stable = runs.filter((r) => !RUMO_PERSONAS.find((p) => p.id === r.persona)?.target);
  const detection12 = within(12, "lag_weeks");
  const base = planted.filter((r) => RUMO_BASE_PERSONAS.includes(r.persona as RumoPersonaId));
  const baseDetection12 = share(base.filter((r) => r.lag_weeks !== null && r.lag_weeks <= 12).length, base.length);
  const falseShare = share(falseAlarms, shownFacts);
  const earlyShare = share(earlyFalse, earlyFacts);
  const byPersona: RumoSyntheticSummary["by_persona"] = {};
  for (const r of runs) {
    const b = (byPersona[r.persona] ??= { runs: 0, detected_12w: 0, early_6w: 0, false_alarms: 0, early_false_alarms: 0 });
    b.runs += 1;
    if (r.lag_weeks !== null && r.lag_weeks <= 12) b.detected_12w += 1;
    if (r.early_lag_weeks !== null && r.early_lag_weeks <= 6) b.early_6w += 1;
    b.false_alarms += r.false_alarms.length;
    b.early_false_alarms += r.early_false_alarms;
  }
  return {
    version: RUMO_SYNTHETIC_VERSION,
    engine_version: RUMO_VERSION,
    runs: runs.length,
    detection_rate_6w: round2(within(6, "lag_weeks")),
    detection_rate_8w: round2(within(8, "lag_weeks")),
    detection_rate_12w: round2(detection12),
    base_detection_rate_12w: round2(baseDetection12),
    median_lag_weeks: median(planted.flatMap((r) => (r.lag_weeks === null ? [] : [r.lag_weeks]))),
    early_detection_rate_6w: round2(within(6, "early_lag_weeks")),
    early_median_lag_weeks: median(planted.flatMap((r) => (r.early_lag_weeks === null ? [] : [r.early_lag_weeks]))),
    cause_accuracy: withCause.length ? round2(withCause.filter((r) => r.cause_ok).length / withCause.length) : null,
    false_alarm_share: round2(falseShare),
    early_false_alarm_share: round2(earlyShare),
    stable_runs_with_alarm: round2(share(stable.filter((r) => r.false_alarms.length > 0).length, stable.length)),
    shown_facts: shownFacts,
    false_alarms: falseAlarms,
    early_facts: earlyFacts,
    early_false_alarms: earlyFalse,
    data_gap_facts: runs.reduce((s, r) => s + r.data_gap, 0),
    by_persona: byPersona,
    passed: baseDetection12 >= RUMO_GATE.minDetection && falseShare <= RUMO_GATE.maxFalseAlarmShare,
    early_passed: earlyShare <= RUMO_GATE.maxEarlyFalseAlarmShare,
  };
}
