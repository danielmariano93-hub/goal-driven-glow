import { describe, expect, it } from "vitest";
import {
  AUTONOMY_CATALOG, SUGGEST_UPGRADE_AFTER, applyOutcome, catalogEntry, decideAutonomy, shouldSuggestUpgrade, type AutonomyGrant,
} from "@/lib/engine/autonomyCatalog";
import { orderByPyramid, pyramidGate, pyramidLevel, emptyPyramidUsage } from "@/lib/engine/communicationPyramid";
import { isRetroCheckin, buildEmotionEpisodes } from "@/lib/engine/emotionFinance";
import {
  PILLAR_RULES, emptyUsage, newPillarRound, pillarGate, recordPillarPick, withPyramid, orderByPillars,
} from "../../supabase/functions/_shared/proactive/pillars";
import { planEmotionalCheckin, EMOTIONAL_EVENT_KIND, EMOTIONAL_WEEKLY_KIND } from "../../supabase/functions/_shared/intelligence/emotionalReminder";
import type { FinancialSituation } from "../../supabase/functions/_shared/proactive/contracts";

const now = new Date("2026-12-01T15:00:00Z");
const grant = (over: Partial<AutonomyGrant> = {}): AutonomyGrant => ({
  action_kind: "transaction.recategorize", level: "A1", source: "earned", accept_streak: 0, last_undo_at: null, ...over,
});

describe("autonomia: catálogo e decisão", () => {
  it("mover dinheiro nunca passa de A1, nem com concessão", () => {
    for (const [kind, entry] of Object.entries(AUTONOMY_CATALOG)) {
      if (!entry.money_movement) continue;
      expect(entry.max_level).toBe("A1");
      const d = decideAutonomy({ action_kind: kind, origin: "proactive", grant: grant({ action_kind: kind, level: "A3" }), autonomy_enabled: true, now });
      expect(d.level).toBe("A1");
      expect(d.reason).toBe("money_movement");
    }
  });
  it("apagar nunca passa de A1", () => {
    for (const kind of Object.keys(AUTONOMY_CATALOG).filter((k) => k.endsWith(".delete"))) {
      expect(catalogEntry(kind).max_level).toBe("A1");
    }
  });
  it("ação desconhecida pede confirmação", () => {
    expect(decideAutonomy({ action_kind: "algo.novo", origin: "user_request", grant: grant({ action_kind: "algo.novo", level: "A3" }), autonomy_enabled: true, now }).level).toBe("A1");
  });
  it("bandeira desligada = comportamento de hoje (A1), exceto motores de fundo", () => {
    expect(decideAutonomy({ action_kind: "transaction.recategorize", origin: "proactive", grant: grant({ level: "A2" }), autonomy_enabled: false, now }).level).toBe("A1");
    expect(decideAutonomy({ action_kind: "background.categorize", origin: "background", autonomy_enabled: false, now }).level).toBe("A2");
  });
  it("concessão A2 executa com janela de desfazer de 24h", () => {
    const d = decideAutonomy({ action_kind: "transaction.recategorize", origin: "proactive", grant: grant({ level: "A2" }), autonomy_enabled: true, now });
    expect(d).toMatchObject({ level: "A2", reason: "grant", undo_window_hours: 24 });
  });
  it("concessão acima do teto é cortada no teto", () => {
    expect(decideAutonomy({ action_kind: "transaction.recategorize", origin: "proactive", grant: grant({ level: "A3" }), autonomy_enabled: true, now }).level).toBe("A2");
  });
  it("desfazer recente volta para A1 por 30 dias", () => {
    const g = grant({ level: "A2", last_undo_at: "2026-11-20T12:00:00Z" });
    expect(decideAutonomy({ action_kind: "transaction.recategorize", origin: "proactive", grant: g, autonomy_enabled: true, now }).reason).toBe("recent_undo");
    const old = grant({ level: "A2", last_undo_at: "2026-10-01T12:00:00Z" });
    expect(decideAutonomy({ action_kind: "transaction.recategorize", origin: "proactive", grant: old, autonomy_enabled: true, now }).level).toBe("A2");
  });
  it("A3 só dentro do teto de 10%", () => {
    const g = grant({ action_kind: "spending_goal.adjust", level: "A3" });
    expect(decideAutonomy({ action_kind: "spending_goal.adjust", origin: "proactive", grant: g, autonomy_enabled: true, impact_share: 0.08, now }).level).toBe("A3");
    expect(decideAutonomy({ action_kind: "spending_goal.adjust", origin: "proactive", grant: g, autonomy_enabled: true, impact_share: 0.2, now })).toMatchObject({ level: "A2", reason: "cap_exceeded" });
    expect(decideAutonomy({ action_kind: "spending_goal.adjust", origin: "proactive", grant: g, autonomy_enabled: true, now }).level).toBe("A2");
  });
  it("sugere subir depois de 10 aceites seguidos; nunca sobe sozinho", () => {
    let g: AutonomyGrant | null = null;
    for (let i = 0; i < SUGGEST_UPGRADE_AFTER - 1; i++) g = applyOutcome(g, "transaction.recategorize", "accepted", now);
    expect(shouldSuggestUpgrade(g, "transaction.recategorize", now)).toBeNull();
    g = applyOutcome(g, "transaction.recategorize", "accepted", now);
    expect(g.level).toBe("A1");
    expect(shouldSuggestUpgrade(g, "transaction.recategorize", now)).toBe("A2");
    expect(shouldSuggestUpgrade({ ...g, action_kind: "goal.contribute" }, "goal.contribute", now)).toBeNull();
    const rejected = applyOutcome(g, "transaction.recategorize", "rejected", now);
    expect(rejected.accept_streak).toBe(0);
  });
  it("desfazer derruba para A1 e zera a sequência", () => {
    const g = applyOutcome(grant({ level: "A2", accept_streak: 7 }), "transaction.recategorize", "undone", now);
    expect(g).toMatchObject({ level: "A1", accept_streak: 0, last_undo_at: now.toISOString() });
    expect(shouldSuggestUpgrade({ ...g, accept_streak: 12 }, "transaction.recategorize", now)).toBeNull();
  });
});

describe("pirâmide de comunicação", () => {
  it("níveis por tipo e prazo", () => {
    expect(pyramidLevel({ kind: "debt_overdue" })).toBe("P0");
    expect(pyramidLevel({ kind: "action_receipt" })).toBe("P0");
    expect(pyramidLevel({ kind: "bill_due_reminder", days_until: 2 })).toBe("P0");
    expect(pyramidLevel({ kind: "bill_due_reminder", days_until: 6 })).toBe("P1");
    expect(pyramidLevel({ kind: "card_bill_pressure", severity: "critical", days_until: 10 })).toBe("P0");
    expect(pyramidLevel({ kind: "weekend_spending_risk" })).toBe("P2");
    expect(pyramidLevel({ kind: "emotional_checkin_event" })).toBe("P3");
  });
  it("P0 sai mesmo com tudo cheio", () => {
    expect(pyramidGate("P0", { P0: 9, P1: 9, P2: 9, P3: 9 })).toBeNull();
  });
  it("P1 tem cota própria de 2; P2+P3 dividem 3", () => {
    expect(pyramidGate("P1", { ...emptyPyramidUsage(), P2: 3 })).toBeNull();
    expect(pyramidGate("P1", { ...emptyPyramidUsage(), P1: 2 })).toBe("p1_daily_cap");
    expect(pyramidGate("P2", { ...emptyPyramidUsage(), P0: 4, P1: 2 })).toBeNull();
    expect(pyramidGate("P2", { ...emptyPyramidUsage(), P2: 2, P3: 1 })).toBe("shared_daily_cap");
  });
  it("rotina cede no dia em que saiu algo prioritário", () => {
    expect(pyramidGate("P3", emptyPyramidUsage())).toBeNull();
    expect(pyramidGate("P3", { ...emptyPyramidUsage(), P1: 1 })).toBe("p3_yields_to_priority_day");
  });
  it("ordena por nível mantendo a ordem dentro do nível", () => {
    const out = orderByPyramid([{ kind: "emotional_checkin_due" }, { kind: "weekend_spending_risk" }, { kind: "debt_overdue" }, { kind: "goal_at_risk" }]);
    expect(out.map((x) => x.kind)).toEqual(["debt_overdue", "weekend_spending_risk", "goal_at_risk", "emotional_checkin_due"]);
  });
});

const sit = (kind: string, over: Partial<FinancialSituation> = {}): FinancialSituation => ({
  fingerprint: `fp:${kind}:${over.title ?? "x"}`, type: kind, communication_kind: kind, severity: "attention",
  title: "x", body: "b", primary_domain: "cash", domains: ["cash"], signals: [], impact_amount: 600, days_until: 6,
  confidence: 0.9, actionable: true, route: "/", priority_score: 0, score_reasons: [], evidence: {}, ...over,
} as FinancialSituation);

describe("pilares com a pirâmide ligada", () => {
  const clock = new Date("2026-12-01T15:00:00Z");
  const delivered = (kind: string) => ({ kind, channel: "whatsapp", delivered_at: "2026-12-01T13:00:00Z", impact_amount: 1 });
  it("sem pirâmide nada muda (teto 5 de sempre)", () => {
    expect(emptyUsage().pyramid).toBeUndefined();
  });
  it("conta o dia por nível", () => {
    const u = withPyramid(emptyUsage(), [delivered("debt_overdue"), delivered("weekend_spending_risk"), { ...delivered("goal_at_risk"), channel: "app" }], clock);
    expect(u.pyramid).toEqual({ P0: 1, P1: 0, P2: 1, P3: 0 });
  });
  it("prioritário fura o limite comum; rotina cede e vai para o fim", () => {
    const usage = withPyramid(emptyUsage(), [delivered("weekend_spending_risk"), delivered("goal_at_risk"), delivered("feature_discovery")], clock);
    const round = newPillarRound();
    expect(pillarGate(sit("weekday_spending_risk"), usage, round)).toBe("shared_daily_cap");
    expect(pillarGate(sit("bill_due_reminder", { days_until: 6 }), usage, round)).toBeNull();
    recordPillarPick(round, sit("bill_due_reminder", { days_until: 6 }));
    expect(round.byLevel?.P1).toBe(1);
    const fresh = withPyramid(emptyUsage(), [], clock);
    const order = orderByPillars([sit("emotional_checkin_event"), sit("weekday_spending_risk")], fresh);
    expect(order[0].communication_kind).toBe("weekday_spending_risk");
    const r2 = newPillarRound();
    recordPillarPick(r2, sit("bill_due_reminder", { days_until: 6 }));
    expect(pillarGate(sit("emotional_checkin_event"), fresh, r2)).toBe("p3_yields_to_priority_day");
    expect(PILLAR_RULES).toBeTruthy();
  });
});

describe("check-in emocional ligado à compra", () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    id: `h${i}`, amount: 20 + i * 5, occurred_at: `2026-11-${String(i + 1).padStart(2, "0")}`, created_at: `2026-11-${String(i + 1).padStart(2, "0")}T15:00:00Z`, label: "x",
  }));
  const today = (amount: number, over: Record<string, string> = {}) => ({ id: `t${amount}`, amount, occurred_at: "2026-12-01", created_at: "2026-12-01T14:00:00Z", label: "Restaurante", ...over });
  it("compra grande registrada hoje pede o check-in da compra (a maior)", () => {
    const plan = planEmotionalCheckin({ now, purchases: [...history, today(150), today(300)], checkinDates: [] });
    expect(plan).toMatchObject({ kind: EMOTIONAL_EVENT_KIND, transaction: { id: "t300" } });
  });
  it("compra pequena, lançamento retroativo ou check-in já feito: nada", () => {
    expect(planEmotionalCheckin({ now, purchases: [...history, today(40)], checkinDates: [] })).toBeNull();
    expect(planEmotionalCheckin({ now, purchases: [...history, today(300, { occurred_at: "2026-11-28" })], checkinDates: [] })).toBeNull();
    expect(planEmotionalCheckin({ now, purchases: [...history, today(300)], checkinDates: ["2026-12-01T12:00:00Z"] })).toBeNull();
    expect(planEmotionalCheckin({ now, purchases: [...history, today(300)], checkinDates: [], enabled: false })).toBeNull();
  });
  it("sem histórico suficiente não dispara por evento", () => {
    expect(planEmotionalCheckin({ now, purchases: [today(300)], checkinDates: [] })).toBeNull();
  });
  it("reflexão semanal no domingo à noite sem check-in na semana", () => {
    const sunday = new Date("2026-12-06T22:00:00Z"); // 19h em São Paulo
    expect(planEmotionalCheckin({ now: sunday, purchases: [], checkinDates: [] })).toMatchObject({ kind: EMOTIONAL_WEEKLY_KIND, localDate: "2026-12-06" });
    expect(planEmotionalCheckin({ now: sunday, purchases: [], checkinDates: ["2026-12-03T12:00:00Z"] })).toBeNull();
    expect(planEmotionalCheckin({ now: new Date("2026-12-06T15:00:00Z"), purchases: [], checkinDates: [] })).toBeNull();
  });
});

describe("check-ins retroativos ficam fora da análise", () => {
  it("reconhece a versão retro", () => {
    expect(isRetroCheckin({ measurement_version: "money_mood.retro.v1" })).toBe(true);
    expect(isRetroCheckin({ measurement_version: "money_mood.v1" })).toBe(false);
    expect(isRetroCheckin({})).toBe(false);
  });
  it("retroativos não entram nos episódios", () => {
    const episodes = buildEmotionEpisodes({
      txs: [], period: { from: "2026-11-01", to: "2026-11-30" } as never,
      checkins: [
        { occurred_at: "2026-11-10T12:00:00Z", mood: 2, emotion_key: "ansioso", measurement_version: "money_mood.retro.v1" },
        { occurred_at: "2026-11-12T12:00:00Z", mood: 2, emotion_key: "ansioso", measurement_version: "money_mood.v1" },
      ],
    });
    expect(episodes.map((e) => e.day)).not.toContain("2026-11-10");
    expect(episodes).toHaveLength(1);
  });
});
