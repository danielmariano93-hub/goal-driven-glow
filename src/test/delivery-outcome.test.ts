import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { classifyDeliveryOutcome, outcomeToPriorityEvent, type DeliveryOutcomeInput } from "@/lib/engine/deliveryOutcome";
import { learnFromPriorityEvents } from "../../supabase/functions/_shared/proactive/priorityLearning";

const now = new Date("2026-12-04T12:00:00Z");
const row = (over: Partial<DeliveryOutcomeInput> = {}): DeliveryOutcomeInput => ({
  channel: "whatsapp", status: "delivered", delivered_at: "2026-12-01T12:00:00Z",
  acted_at: null, interacted_at: null, ...over,
});

describe("resultado de uma entrega", () => {
  it("sem reação depois de 48 h = ignorou", () => {
    expect(classifyDeliveryOutcome(row(), now)).toEqual({ outcome: "ignored", at: "2026-12-03T12:00:00.000Z" });
  });
  it("ainda no prazo e sem sinal forte: fica aberta", () => {
    expect(classifyDeliveryOutcome(row({ delivered_at: "2026-12-04T00:00:00Z" }), now)).toBeNull();
    expect(classifyDeliveryOutcome(row({ delivered_at: "2026-12-04T00:00:00Z", interacted_at: "2026-12-04T01:00:00Z" }), now)).toBeNull();
  });
  it("respondeu no WhatsApp = interagiu", () => {
    expect(classifyDeliveryOutcome(row({ interacted_at: "2026-12-01T13:00:00Z" }), now)?.outcome).toBe("engaged");
  });
  it("aceitou o convite = agiu, mesmo dentro do prazo", () => {
    expect(classifyDeliveryOutcome(row({ delivered_at: "2026-12-04T00:00:00Z", acted_at: "2026-12-04T01:00:00Z", action_taken: "topo" }), now)?.outcome).toBe("acted");
  });
  it("ação do registro: executada = agiu; desfeita = desfez (vence tudo)", () => {
    expect(classifyDeliveryOutcome(row({ linked_action_status: "executed" }), now)?.outcome).toBe("acted");
    expect(classifyDeliveryOutcome(row({ linked_action_status: "undone", acted_at: "2026-12-01T13:00:00Z" }), now)?.outcome).toBe("undone");
  });
  it("feedback negativo, falso positivo ou dispensa = dispensou", () => {
    expect(classifyDeliveryOutcome(row({ user_feedback: "not_useful" }), now)?.outcome).toBe("dismissed");
    expect(classifyDeliveryOutcome(row({ false_positive: true, acted_at: "2026-12-01T13:00:00Z" }), now)?.outcome).toBe("dismissed");
    expect(classifyDeliveryOutcome(row({ channel: "app", status: "dismissed", app_feedback_action: "dismiss" }), now)?.outcome).toBe("dismissed");
  });
  it("app: abrir = interagiu; seguir o atalho = agiu (o RPC marca os dois como acted)", () => {
    const open = row({ channel: "app", status: "acted", acted_at: "2026-12-01T14:00:00Z", app_feedback_action: "open" });
    expect(classifyDeliveryOutcome(open, now)?.outcome).toBe("engaged");
    const click = row({ channel: "app", status: "acted", acted_at: "2026-12-01T14:00:00Z", app_feedback_action: "click" });
    expect(classifyDeliveryOutcome(click, now)?.outcome).toBe("acted");
  });
  it("entrega sem data de envio não é classificada", () => {
    expect(classifyDeliveryOutcome(row({ delivered_at: null }), now)).toBeNull();
  });
});

describe("resultado no aprendizado de prioridade", () => {
  it("tradução para eventos", () => {
    expect(outcomeToPriorityEvent("acted")).toBe("acted");
    expect(outcomeToPriorityEvent("undone")).toBe("dismissed");
    expect(outcomeToPriorityEvent("dismissed")).toBe("dismissed");
    expect(outcomeToPriorityEvent("ignored")).toBe("impression");
    expect(outcomeToPriorityEvent("engaged")).toBeNull();
  });
  it("5 entregas ignoradas de um tipo baixam a nota; uma ação anula", () => {
    const at = "2026-12-03T12:00:00.000Z";
    const ignored = Array.from({ length: 5 }, (_, i) => ({ kind: "hb_cue_reminder", fingerprint: `delivery:${i}`, event: "impression", created_at: at }));
    expect(learnFromPriorityEvents(ignored, now).adjustment.hb_cue_reminder).toBeLessThan(0);
    const withAction = [...ignored, { kind: "hb_cue_reminder", fingerprint: "delivery:9", event: "acted", created_at: at }];
    expect(learnFromPriorityEvents(withAction, now).adjustment.hb_cue_reminder).toBeUndefined();
  });
});

describe("ligações (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("o tick fecha os resultados uma vez por dia, atrás da bandeira, sem derrubar a rodada", () => {
    const src = read("supabase/functions/agent-proactive-tick/index.ts");
    expect(src).toMatch(/getUTCHours\(\) === 7/);
    expect(src).toMatch(/isEnabled\("delivery_outcomes_v1"\)/);
    expect(src).toMatch(/catch \(error\) \{\s*deliveryOutcomes = \{ error/);
  });
  it("o pipeline soma os resultados ao aprendizado só com a bandeira da pessoa", () => {
    expect(read("supabase/functions/_shared/proactive/pipeline.ts")).toMatch(/isEnabled\("delivery_outcomes_v1", userId\)[\s\S]{0,80}loadDeliveryOutcomeEvents/);
  });
  it("a migração restringe os valores de resultado aos mesmos do código", () => {
    const sql = read("supabase/migrations/20261201190000_delivery_outcomes.sql");
    expect(sql).toMatch(/'undone', 'acted', 'dismissed', 'engaged', 'ignored'/);
  });
});
