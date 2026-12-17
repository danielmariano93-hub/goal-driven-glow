// Motor Rumo (`rumo.v2`): invariantes do detector e portão da bateria sintética.
import { describe, expect, it } from "vitest";
import type { TransactionRow } from "@/lib/engine/facts";
import { shiftDays } from "@/lib/engine/engineEnvelope";
import {
  RUMO_TOTAL_KEY,
  buildRumoSignals,
  detectRumoFacts,
  detectRumoShift,
  replayRumo,
  rumoCardIncompleteTail,
  rumoWeekStart,
  rumoWeeklyFromSpend,
  verifyRumoFact,
} from "@/lib/engine/rumo";
import {
  RUMO_GATE,
  RUMO_PERSONAS,
  RUMO_SYNTHETIC_CATEGORIES,
  RUMO_SYNTHETIC_START,
  evaluateRumoPersona,
  generateRumoPersona,
  summarizeRumoSyntheticRuns,
  type RumoSyntheticRun,
} from "@/lib/engine/rumoSynthetic";

const NAMES: Record<string, string> = {
  alim: "Alimentação",
  lazer: "Lazer",
  moradia: "Moradia",
  dizimo: "Dízimo",
};

let seq = 0;
function tx(day: string, cat: string | null, amount: number, extra: Partial<TransactionRow> = {}): TransactionRow {
  seq += 1;
  return {
    id: `t${seq}`,
    account_id: "a",
    category_id: cat,
    type: "expense",
    status: "confirmed",
    amount,
    occurred_at: day,
    description: `loja ${seq % 3}`,
    transfer_group_id: null,
    movement_kind: "transaction",
    ...extra,
  };
}

describe("rumo — semanas e sinais", () => {
  it("semana começa na segunda-feira", () => {
    expect(rumoWeekStart("2026-12-16")).toBe("2026-12-14"); // quarta
    expect(rumoWeekStart("2026-12-14")).toBe("2026-12-14"); // segunda
    expect(rumoWeekStart("2026-12-20")).toBe("2026-12-14"); // domingo
  });

  it("só usa semanas fechadas e ignora previsto, substituído, transferência e investimento", () => {
    const txs = [
      tx("2026-12-01", "alim", 50),
      tx("2026-12-02", "alim", 999, { status: "planned" }),
      tx("2026-12-03", "alim", 999, { status: "superseded" as never }),
      tx("2026-12-04", "alim", 999, { type: "transfer" }),
      tx("2026-12-04", "alim", 999, { movement_kind: "investment_application" }),
      tx("2026-12-16", "alim", 70), // semana ainda aberta em 16/12
    ];
    const s = buildRumoSignals({ txs, categoryNames: NAMES, asOf: "2026-12-16" });
    expect(s.weeks[s.weeks.length - 1]).toBe("2026-12-07");
    const alim = s.series.find((x) => x.key === "cat:alim")!;
    expect(alim.points.reduce((a, p) => a + p.spend, 0)).toBe(50);
  });

  it("estorno desconta da categoria da compra original", () => {
    const buy = tx("2026-12-01", "alim", 100);
    const refund = tx("2026-12-02", null, 40, {
      type: "income",
      movement_kind: "refund",
      refund_of_transaction_id: buy.id,
    });
    const s = buildRumoSignals({ txs: [buy, refund], categoryNames: NAMES, asOf: "2026-12-13" });
    const alim = s.series.find((x) => x.key === "cat:alim")!;
    expect(alim.points[0].spend).toBe(60);
  });

  it("conta fixa, saúde/fé e sem categoria ficam fora do detector", () => {
    const txs: TransactionRow[] = [];
    for (let w = 0; w < 20; w++) {
      const d = shiftDays("2026-06-01", 7 * w);
      txs.push(tx(d, "moradia", 1500), tx(d, "dizimo", 300), tx(d, null, 80), tx(d, "alim", 50));
    }
    const s = buildRumoSignals({ txs, categoryNames: NAMES, asOf: "2026-10-31" });
    const reason = (k: string) => s.series.find((x) => x.key === k)?.ineligible_reason;
    expect(reason("cat:moradia")).toBe("estrutural");
    expect(reason("cat:dizimo")).toBe("sensivel");
    expect(reason("cat:__none__")).toBe("sem_categoria");
    expect(s.series.find((x) => x.key === "cat:alim")!.eligible).toBe(true);
    // O total do dia a dia não soma conta fixa nem categoria sensível.
    const total = s.series.find((x) => x.key === RUMO_TOTAL_KEY)!;
    expect(total.points[3].spend).toBe(50);
  });

  it("gasto fora da curva não vira mudança de patamar", () => {
    const txs: TransactionRow[] = [];
    for (let w = 0; w < 30; w++) {
      const d = shiftDays("2026-03-02", 7 * w);
      txs.push(tx(d, "lazer", 60 + (w % 3) * 10), tx(shiftDays(d, 2), "lazer", 50 + (w % 2) * 15));
    }
    txs.push(tx("2026-09-01", "lazer", 4000));
    const s = buildRumoSignals({ txs, categoryNames: NAMES, asOf: "2026-10-04" });
    const lazer = s.series.find((x) => x.key === "cat:lazer")!;
    expect(lazer.points.some((p) => p.extraordinary === 4000)).toBe(true);
    expect(detectRumoFacts({ txs, asOf: "2026-10-04", categoryNames: NAMES, skipCause: true })).toEqual([]);
  });
});

describe("rumo — detector", () => {
  it("série estável não gera mudança", () => {
    const flat = Array.from({ length: 40 }, (_, i) => 100 + ((i * 37) % 11) - 5);
    expect(detectRumoShift(rumoWeeklyFromSpend(flat), 1)).toBeNull();
  });

  it("mudança clara e sustentada é achada na semana certa", () => {
    const values = Array.from({ length: 40 }, (_, i) => (i < 30 ? 100 : 220) + ((i * 37) % 11) - 5);
    const shift = detectRumoShift(rumoWeeklyFromSpend(values), 7)!;
    expect(shift).not.toBeNull();
    expect(shift.split.k).toBe(30);
    expect(shift.p_value).toBeLessThanOrEqual(0.01);
  });

  it("subida de poucas semanas que já voltou não conta", () => {
    const values = Array.from({ length: 40 }, (_, i) => (i >= 30 && i < 33 ? 260 : 100) + ((i * 37) % 11) - 5);
    expect(detectRumoShift(rumoWeeklyFromSpend(values), 7)).toBeNull();
  });

  it("é determinístico", () => {
    const data = generateRumoPersona(RUMO_PERSONAS[0], 3);
    const asOf = shiftDays(RUMO_SYNTHETIC_START, 7 * 36 + 6);
    const a = detectRumoFacts({ txs: data.txs, asOf, categoryNames: RUMO_SYNTHETIC_CATEGORIES });
    const b = detectRumoFacts({ txs: data.txs, asOf, categoryNames: RUMO_SYNTHETIC_CATEGORIES });
    expect(a).toEqual(b);
  });

  it("delivery que dobrou: sobe, causa frequência, efeito no mês coerente", () => {
    const data = generateRumoPersona(RUMO_PERSONAS[0], 1);
    const asOf = shiftDays(RUMO_SYNTHETIC_START, 7 * 37 + 6);
    const facts = detectRumoFacts({ txs: data.txs, asOf, categoryNames: RUMO_SYNTHETIC_CATEGORIES });
    const f = facts.find((x) => x.series_key === "cat:rumo-cat-alim")!;
    expect(f).toBeTruthy();
    expect(f.direction).toBe("up");
    expect(f.cause?.kind).toBe("frequencia");
    expect(f.monthly_delta).toBeCloseTo(((f.after_weekly - f.before_weekly) * 52) / 12, 0);
    expect(f.next_12_months_delta).toBeCloseTo(f.monthly_delta * 12, -1);
    expect(f.verify_on > f.detected_week).toBe(true);
  });

  it("conferência: mantém quando o novo patamar segue, volta quando some", () => {
    const fact = { series_key: "s", detected_week: "2026-06-01", before_weekly: 100, after_weekly: 200 };
    const weeks = Array.from({ length: 6 }, (_, i) => shiftDays("2026-06-08", 7 * i));
    const signals = (v: number) => ({
      version: "x",
      as_of: "2026-07-31",
      weeks,
      uncategorized_by_week: weeks.map(() => 0),
      series: [{
        key: "s",
        label: "s",
        scope: "category" as const,
        category_id: null,
        eligible: true,
        ineligible_reason: null,
        points: weeks.map((w) => ({ week_start: w, spend: v, tx_count: 1, merchants: 1, extraordinary: 0, log_sum: 0, log_sq: 0 })),
      }],
    });
    expect(verifyRumoFact(fact, signals(190)).status).toBe("held");
    expect(verifyRumoFact(fact, signals(110)).status).toBe("reverted");
  });

  it("repetição do histórico não conta a mesma mudança duas vezes", () => {
    const data = generateRumoPersona(RUMO_PERSONAS[0], 1);
    const { detections, summary } = replayRumo({
      txs: data.txs,
      from: shiftDays(RUMO_SYNTHETIC_START, 7 * 16),
      to: shiftDays(RUMO_SYNTHETIC_START, 7 * 39 + 6),
      categoryNames: RUMO_SYNTHETIC_CATEGORIES,
    });
    const keys = detections.map((d) => `${d.series_key}|${d.direction}|${d.split_week}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(summary.detections).toBe(detections.length);
  });
});

describe("rumo v2 — ajustes", () => {
  it("fatura ainda não importada: as últimas semanas sem cartão ficam de fora", () => {
    const weeks = Array.from({ length: 30 }, (_, i) => shiftDays("2026-01-05", 7 * i));
    const cardTx = weeks.map((_, i) => (i >= 27 ? 0 : 6));
    const base = { version: "x", as_of: "2026-08-02", weeks, uncategorized_by_week: weeks.map(() => 0), series: [] };
    expect(rumoCardIncompleteTail({ ...base, card_tx_by_week: cardTx })).toBe(3);
    expect(rumoCardIncompleteTail({ ...base, card_tx_by_week: weeks.map(() => 6) })).toBe(0);
    // Quem quase não usa cartão não perde semanas.
    expect(rumoCardIncompleteTail({ ...base, card_tx_by_week: weeks.map((_, i) => (i >= 27 ? 0 : 1)) })).toBe(0);
  });

  it("a soma do dia a dia nunca vira mudança confirmada, só possível", () => {
    const persona = RUMO_PERSONAS.find((p) => p.id === "entrega_2x")!;
    for (const seed of [1, 2, 3]) {
      const data = generateRumoPersona(persona, seed);
      for (const w of [32, 36]) {
        const asOf = shiftDays(RUMO_SYNTHETIC_START, 7 * w + 6);
        const facts = detectRumoFacts({ txs: data.txs, asOf, categoryNames: RUMO_SYNTHETIC_CATEGORIES, skipCause: true });
        for (const f of facts.filter((x) => x.series_key === RUMO_TOTAL_KEY)) {
          expect(f.shown_eligible).toBe(false);
          expect(f.tier).not.toBe("confirmada");
        }
      }
    }
  });

  it("aviso cedo: só nas primeiras semanas e com todas elas do novo lado", () => {
    const persona = RUMO_PERSONAS.find((p) => p.id === "corta_lazer")!;
    let seen = 0;
    for (const seed of [1, 2, 3]) {
      const data = generateRumoPersona(persona, seed);
      for (let w = 28; w <= 31; w++) {
        const asOf = shiftDays(RUMO_SYNTHETIC_START, 7 * w + 6);
        const facts = detectRumoFacts({ txs: data.txs, asOf, categoryNames: RUMO_SYNTHETIC_CATEGORIES, skipCause: true });
        for (const f of facts.filter((x) => x.tier === "possivel" && x.series_key !== RUMO_TOTAL_KEY)) {
          seen += 1;
          expect(f.shown_eligible).toBe(false);
          expect(f.weeks_persisted).toBeLessThanOrEqual(5);
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
  });
});

describe("rumo — portão da bateria sintética", () => {
  // 30 sementes × 6 perfis = 180 rodadas (com 10 sementes o placar oscila demais).
  // Roda em pedaços para não travar o processo de teste por minutos seguidos.
  const runs: RumoSyntheticRun[] = [];
  const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);
  for (const persona of RUMO_PERSONAS) {
    for (let i = 0; i < SEEDS.length; i += 5) {
      const chunk = SEEDS.slice(i, i + 5);
      it(`${persona.id}, sementes ${chunk[0]}–${chunk[chunk.length - 1]}`, async () => {
        for (const seed of chunk) {
          runs.push(evaluateRumoPersona(generateRumoPersona(persona, seed), { withCause: true }));
          // Devolve a vez ao processo de teste entre uma rodada e outra.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }, 60_000);
    }
  }
  it(`acha ≥${RUMO_GATE.minDetection * 100}% das mudanças da v1 e erra ≤${RUMO_GATE.maxFalseAlarmShare * 100}% nas confirmadas`, () => {
    const summary = summarizeRumoSyntheticRuns(runs);
    console.log("[rumo] bateria sintética", JSON.stringify(summary));
    expect(summary.runs).toBe(180);
    expect(summary.base_detection_rate_12w).toBeGreaterThanOrEqual(RUMO_GATE.minDetection);
    expect(summary.false_alarm_share).toBeLessThanOrEqual(RUMO_GATE.maxFalseAlarmShare);
    expect(summary.passed).toBe(true);
    // Fatura atrasada não vira "você gastou menos".
    expect(summary.by_persona.estavel_cartao.false_alarms).toBe(0);
  });
});
