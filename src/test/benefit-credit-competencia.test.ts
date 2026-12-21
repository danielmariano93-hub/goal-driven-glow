// Ticket Alimentação: recarga que cai antes do dia previsto pertence ao ciclo que ela paga (benefit_wallet.v2).
// Caso real de 21/12/2026: a empresa antecipou a recarga de 27/12 para 18/12. O saldo do ciclo de dezembro não pode
// ficar inflado com ela, e em 27/12 ela não pode ser contada de novo.
import { describe, expect, it } from "vitest";
import {
  computeBalance, computeBenefitState, creditAssignments, ticketCycles, type BenefitEntry, type BenefitWalletConfig,
} from "@/lib/engine/benefitWallet";
import { todayLine } from "@/lib/ticket/todayLine";
import { semanticBlockText } from "../../supabase/functions/_shared/agent/core/SemanticAnswerFormatter";
import { benefitSituations } from "../../supabase/functions/_shared/proactive/benefitSituations";

const W: BenefitWalletConfig = { monthly_credit: 1200, credit_day: 27, carries_over: true };
let n = 0;
const e = (kind: BenefitEntry["kind"], amount: number, occurred_on: string, reference_on: string | null = null): BenefitEntry =>
  ({ id: `e${++n}`, kind, amount, occurred_on, merchant: null, reference_on });
const brl = (v: number) => `R$ ${v.toFixed(2).replace(".", ",")}`;
const dm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

// Leitura de 300 em 01/12 (ciclo que começou em 27/11), gastos de 30 por dia útil e a recarga de 27/12 caindo em 18/12.
const base = () => [
  e("balance_reading", 300, "2026-12-01"),
  e("spend", 30, "2026-12-05"), e("spend", 30, "2026-12-10"), e("spend", 30, "2026-12-15"),
  e("credit", 1200, "2026-12-18"),
  e("spend", 30, "2026-12-20"),
];

describe("recarga antecipada (antes do dia previsto)", () => {
  it("é lida como a recarga do próximo ciclo, sem gravar nada", () => {
    const a = creditAssignments(W, base()).find((x) => x.received_on === "2026-12-18")!;
    expect(a).toMatchObject({ role: "early", reference_on: "2026-12-27", manual: false });
  });

  it("não entra no saldo do ciclo atual; o cartão mostra o total", () => {
    const s = computeBenefitState(W, base(), "2026-12-21");
    expect(s.cycle).toMatchObject({ start: "2026-11-27", next: "2026-12-27", days_left: 6 });
    expect(s.balance).toBe(180); // 300 − 4 × 30
    expect(s.card_balance).toBe(1380);
    expect(s.ideal_per_day).toBe(30); // 180 ÷ 6, e não 1380 ÷ 6
    expect(s.next_cycle_funded).toEqual({ amount: 1200, reference_on: "2026-12-27", received_on: ["2026-12-18"], cycle_end: "2027-01-26" });
    expect(s.borrowed_from_next).toBe(0);
  });

  it("no dia previsto ela passa para o ciclo e não é contada duas vezes", () => {
    const s = computeBenefitState(W, base(), "2026-12-27");
    expect(s.cycle).toMatchObject({ start: "2026-12-27", next: "2027-01-27" });
    expect(s.balance).toBe(1380); // sobra 180 + recarga 1200 (antes: 2580, com a recarga prevista somada de novo)
    expect(s.card_balance).toBe(1380);
    expect(s.carry_in).toBe(180);
    expect(s.next_cycle_funded).toBeNull();
  });

  it("gastar além do saldo do ciclo mostra quanto saiu da recarga guardada (não é inconsistência)", () => {
    const entries = [...base(), e("spend", 200, "2026-12-21")];
    const b = computeBalance(W, entries, "2026-12-21");
    expect(b.balance).toBe(0);
    expect(b.card_balance).toBe(1180);
    expect(b.borrowed_from_next).toBe(20);
    expect(b.inconsistent).toBe(false);
    expect(computeBenefitState(W, entries, "2026-12-27").balance).toBe(1180);
  });

  it("leitura de saldo feita depois da antecipação separa o que é do próximo ciclo", () => {
    const entries = [...base(), e("balance_reading", 1340, "2026-12-22")];
    const s = computeBenefitState(W, entries, "2026-12-22");
    expect(s.card_balance).toBe(1340);
    expect(s.balance).toBe(140);
    expect(computeBenefitState(W, entries, "2026-12-27").balance).toBe(1340);
  });

  it("se a recarga do dia previsto também cair, ela fica com o ciclo e a antecipada vira crédito extra", () => {
    const entries = [...base(), e("credit", 1200, "2026-12-27")];
    const roles = creditAssignments(W, entries).map((x) => [x.received_on, x.role]);
    expect(roles).toEqual([["2026-12-18", "extra"], ["2026-12-27", "on_time"]]);
    expect(computeBenefitState(W, entries, "2026-12-21").balance).toBe(1380);
  });

  it("crédito pequeno fora de data é extra e conta no dia em que entrou", () => {
    const entries = [e("balance_reading", 300, "2026-12-01"), e("credit", 80, "2026-12-18")];
    expect(creditAssignments(W, entries)[0].role).toBe("extra");
    expect(computeBenefitState(W, entries, "2026-12-21").balance).toBe(380);
  });

  it("recarga com 1 a 3 dias de diferença continua sendo a do ciclo (fim de semana, feriado)", () => {
    const entries = [e("balance_reading", 50, "2026-09-20"), e("credit", 1173.26, "2026-09-25"), e("credit", 107.8, "2026-09-25")];
    expect(creditAssignments(W, entries).every((x) => x.role === "on_time" && x.reference_on === "2026-09-27")).toBe(true);
    const s = computeBenefitState(W, entries, "2026-09-28");
    expect(s.balance).toBe(1331.06); // nada de recarga prevista extra em 27/09
    expect(s.next_cycle_funded).toBeNull();
  });

  it("a escolha da pessoa vale mais que a dedução", () => {
    // "Esse crédito é deste ciclo": a recarga de 27/11 atrasou e só caiu em 18/12.
    const entries = [e("balance_reading", 300, "2026-11-20"), e("credit", 1200, "2026-12-18", "2026-11-27")];
    const a = creditAssignments(W, entries)[0];
    expect(a).toMatchObject({ role: "late", reference_on: "2026-11-27", manual: true });
    const s = computeBenefitState(W, entries, "2026-12-21");
    expect(s.balance).toBe(1500); // sem a recarga prevista de 27/11 somada à parte
    expect(s.next_cycle_funded).toBeNull();
    // "É crédito extra": fora de qualquer dia previsto, conta no dia e não cobre ciclo nenhum.
    const extra = [e("balance_reading", 300, "2026-12-01"), e("credit", 1200, "2026-12-18", "2026-12-18")];
    expect(creditAssignments(W, extra)[0]).toMatchObject({ role: "extra", manual: true });
    expect(computeBenefitState(W, extra, "2026-12-27").balance).toBe(2700);
  });

  it("carteira sem acúmulo: a sobra do ciclo expira e a recarga guardada vira o saldo do ciclo novo", () => {
    const w = { ...W, carries_over: false };
    expect(computeBenefitState(w, base(), "2026-12-21").balance).toBe(180);
    expect(computeBenefitState(w, base(), "2026-12-27").balance).toBe(1200);
  });

  it("os ciclos continuam começando no dia previsto; a recarga conta para o ciclo que ela paga", () => {
    const entries = [e("credit", 1200, "2026-10-27"), e("spend", 10, "2026-11-02"), ...base()];
    const cycles = ticketCycles(W, entries, "2026-12-21");
    expect(cycles.map((c) => c.start)).toEqual(["2026-10-27", "2026-11-27"]);
    expect(cycles[1].has_credit).toBe(false); // o crédito de 18/12 não é deste ciclo
  });
});

describe("o que a pessoa lê", () => {
  const s = computeBenefitState(W, base(), "2026-12-21");

  it("app: a frase do dia fala do fim do ciclo, não de um crédito que já caiu", () => {
    expect(todayLine(s, brl, dm)).toBe("Hoje cabem R$ 30,00 para fechar o ciclo até 26/12.");
  });

  it("Nino: separa o saldo do ciclo da recarga guardada", () => {
    const text = semanticBlockText("get_benefit_status", {
      engine: "get_benefit_status", enabled: true, configured: true, today: s.today, cycle: s.cycle, balance: s.balance,
      card_balance: s.card_balance, next_cycle_funded: s.next_cycle_funded, borrowed_from_next: s.borrowed_from_next,
      estimated: s.estimated, needs_reading: false, inconsistent: false, rate_per_day: s.rate.per_day, ideal_per_day: s.ideal_per_day, projection: s.projection,
    })!;
    expect(text).toMatch(/O saldo deste ciclo do Ticket Alimentação é \*R\$\s180,00\*/);
    expect(text).toMatch(/A recarga de 27\/12 já entrou em 18\/12: \*R\$\s1\.200,00\* guardados para o ciclo de 27\/12 a 26\/01/);
    expect(text).toMatch(/no cartão aparecem \*R\$\s1\.380,00\*/);
    expect(text).toMatch(/Este ciclo vai até 26\/12/);
    expect(text).toMatch(/até \*R\$\s30,00\/dia\*/);
    expect(text).not.toMatch(/próximo crédito \(27\/12\)/);
  });

  it("alerta: o que faltar sai da recarga guardada, não do bolso", () => {
    const tight = computeBenefitState(W, [...base(), e("spend", 60, "2026-12-19"), e("spend", 60, "2026-12-20")], "2026-12-21");
    const out = benefitSituations(tight, { as_of: "2026-12-21", snapshot_ref: null } as never, new Date("2026-12-21T15:00:00Z"));
    const alert = out.find((x) => x.type === "benefit_projection");
    expect(alert?.body).toMatch(/sairiam da recarga de 27\/12, que já entrou e precisa durar até 26\/01/);
    expect(alert?.body).not.toMatch(/sai do seu bolso/);
  });
});

describe("bateria sintética: persona com recarga antecipada", async () => {
  const { contextFor, refDate } = await import("../../supabase/functions/_shared/synthetic/plan.mjs");
  const { SCENARIOS } = await import("../../supabase/functions/_shared/synthetic/scenarios.mjs");
  const days = ["2026-12-21", "2026-11-30", "2026-12-01", "2027-01-24", "2027-01-26", "2028-02-23", "2026-12-31"];
  for (const day of days) {
    it(`o motor bate com o gabarito tirado das linhas semeadas (hoje ${day})`, () => {
      const c = contextFor("clt_estavel", refDate(day))!;
      const b = (c.spec as any).benefit;
      const entries = b.entries.map((x: any, i: number) => ({ id: `b${i}`, merchant: null, reference_on: null, ...x }));
      const s = computeBenefitState(b.wallet, entries, day);
      expect(s.balance).toBe(c.truth["ben:cycle"]);
      expect(s.card_balance).toBe(c.truth["ben:card"]);
      expect(s.next_cycle_funded?.amount).toBe(c.truth["ben:funded"]);
      expect(s.next_cycle_funded?.reference_on).toBe(b.truth.next);
      expect(s.cycle.next).toBe(b.truth.next);
    });
  }
  it("as perguntas novas valem só para quem tem Ticket", () => {
    const ids = ["B01", "B02", "B03"];
    const sc = (SCENARIOS as any[]).filter((x) => ids.includes(x.id));
    expect(sc).toHaveLength(3);
    const marina = contextFor("clt_estavel", refDate("2026-12-21"))!.ctx;
    const rafael = contextFor("autonomo_irregular", refDate("2026-12-21"))!.ctx;
    expect(sc.every((x) => x.applies(marina))).toBe(true);
    expect(sc.some((x) => x.applies(rafael))).toBe(false);
  });
});

describe("Nino na voz da conversa: a recarga guardada não some", async () => {
  const { guardComposedReply } = await import("../../supabase/functions/_shared/agent/v3/ConversationalComposerV3");
  const evidence = [{ engine: "get_benefit_status", balance: 935, card_balance: 1835, next_cycle_funded: { amount: 900, reference_on: "2026-12-27", received_on: ["2026-12-18"], cycle_end: "2027-01-26" } }];
  const body = "O saldo deste ciclo do Ticket Alimentação é *R$ 935,00*.\nA recarga de 27/12 já entrou em 18/12: *R$ 900,00* guardados para o ciclo de 27/12 a 26/01 (no cartão aparecem *R$ 1.835,00*).";
  const input = { kind: "answer", user_text: "a recarga do ticket do mês que vem já caiu?", deterministic_body: body, evidence, history: [], channel: "whatsapp", relationship_context: null, allow_offer: false, capture_memory: false, today: "2026-12-21" } as never;
  it("resposta só com o saldo do ciclo volta para o texto determinístico", () => {
    const g = guardComposedReply({ text: "Você tem R$ 935,00 no ciclo atual do Ticket Alimentação.", input });
    expect(g.violations).toContain("benefit_next_cycle_funded_missing");
  });
  it("resposta que cita a recarga guardada passa", () => {
    const g = guardComposedReply({ text: "Sim: a recarga de R$ 900,00 já entrou em 18/12 e está guardada para o ciclo de 27/12 a 26/01. Neste ciclo você tem R$ 935,00.", input });
    expect(g.violations).not.toContain("benefit_next_cycle_funded_missing");
  });
});
