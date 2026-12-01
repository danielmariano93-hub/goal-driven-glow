import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PROACTIVE_EVENT_SCENARIOS, evaluateProactiveEvent, seedRows } from "../../supabase/functions/_shared/synthetic/proactiveEvents";
import { chargeEventSituations } from "../../supabase/functions/_shared/proactive/chargeEventSituations";
import { pyramidLevelOf } from "../../supabase/functions/_shared/proactive/pillars";
import { proposeActionFor } from "@/lib/engine/proposedAction";

const now = new Date("2026-12-01T17:00:00Z");

describe("cenários de acontecimento (A4) — detector real, sem banco", () => {
  for (const scenario of PROACTIVE_EVENT_SCENARIOS) {
    it(`${scenario.id}: ${scenario.description}`, () => {
      const rows = seedRows(scenario, "u", "acc", now).map((r, i) => ({ ...r, id: `${scenario.id}-${i}`, merchant_name: null, version: 1, movement_kind: "transaction" }));
      const situations = chargeEventSituations(rows as never, { as_of: "2026-12-01" }, now).map((s) => ({
        kind: s.communication_kind, body: s.body, fingerprint: s.fingerprint,
        level: pyramidLevelOf(s),
        proposed_action: proposeActionFor({ kind: s.communication_kind, evidence: s.evidence }, "2026-12-01")?.confirm_text ?? null,
      }));
      expect(evaluateProactiveEvent(scenario, situations)).toMatchObject({ verdict: "pass" });
    });
  }
});

describe("avaliação dos cenários", () => {
  const dup = PROACTIVE_EVENT_SCENARIOS.find((s) => s.id === "dup_conversa_extrato")!;
  const none = PROACTIVE_EVENT_SCENARIOS.find((s) => s.id === "dois_pix_mesmo_extrato")!;
  it("reprova aviso que não saiu, nível errado, sem ação, ou dois avisos", () => {
    expect(evaluateProactiveEvent(dup, []).verdict).toBe("fail");
    expect(evaluateProactiveEvent(dup, [{ kind: "duplicate_charge", level: "P2", proposed_action: "responda *sim* que eu excluo" }]).why).toMatch(/nível/);
    expect(evaluateProactiveEvent(dup, [{ kind: "duplicate_charge", level: "P0", proposed_action: null }]).why).toMatch(/ação pronta/);
    expect(evaluateProactiveEvent(dup, [{ kind: "duplicate_charge", level: "P0" }, { kind: "duplicate_charge", level: "P0" }]).why).toMatch(/2 avisos/);
  });
  it("reprova aviso indevido", () => {
    expect(evaluateProactiveEvent(none, [{ kind: "duplicate_charge", body: "x" }]).verdict).toBe("fail");
    expect(evaluateProactiveEvent(none, [{ kind: "outro" }]).verdict).toBe("pass");
  });
  it("semeadura marca as linhas da rodada e usa o relógio injetado", () => {
    const rows = seedRows(dup, "u", "acc", now);
    expect(rows).toHaveLength(2);
    expect(rows[1].created_at).toBe("2026-12-01T16:55:00.000Z");
    expect(rows[0].notes).toBe("proactive_events.v1:dup_conversa_extrato");
    expect(rows[0].description).toBe(rows[1].description);
  });
});

describe("ligações do A4 (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("pipeline usa o relógio injetado em vez do horário real", () => {
    const src = read("supabase/functions/_shared/proactive/pipeline.ts");
    const body = src.slice(src.indexOf("export async function runMultiFinanceProactive("), src.indexOf("/** Fatos auxiliares do contexto de timing"));
    expect(body).toMatch(/const now = opts\.now \?\? new Date\(\)/);
    expect(body.match(/new Date\(\)/g)).toHaveLength(1);
  });
  it("cenário só em sandbox, simulação sem gravar e limpeza garantida", () => {
    const h = read("supabase/functions/nino-synthetic/handler.ts");
    expect(h).toMatch(/persist: false, channels: \["whatsapp", "app"\], now/);
    expect(h).toMatch(/finally \{\s*if \(ids\.length\) await sb\.from\("transactions"\)\.delete\(\)\.eq\("user_id", userId\)\.in\("id", ids\)/);
    expect(h).toMatch(/const userId = await personaUser\(sb, scenario\.persona\)/);
  });
});
