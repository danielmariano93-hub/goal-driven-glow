import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { coveredByHomeFeed } from "../../supabase/functions/_shared/agent/core/CommunicationDispatcherV3";

describe("aviso já no card da Home não vira notificação no sino (A5)", () => {
  const feed = new Set(["proactive_multifinance.v1:debt_overdue:x"]);
  it("cobre pela impressão digital da situação (ou pela chave de dedup)", () => {
    expect(coveredByHomeFeed({ dedup_key: "outra", evidence: { situation_fingerprint: "proactive_multifinance.v1:debt_overdue:x" } }, feed)).toBe(true);
    expect(coveredByHomeFeed({ dedup_key: "proactive_multifinance.v1:debt_overdue:x", evidence: {} }, feed)).toBe(true);
  });
  it("o que não está no card segue para o sino; card vazio não bloqueia nada", () => {
    expect(coveredByHomeFeed({ dedup_key: "y", evidence: { situation_fingerprint: "y" } }, feed)).toBe(false);
    expect(coveredByHomeFeed({ dedup_key: "proactive_multifinance.v1:debt_overdue:x" }, new Set())).toBe(false);
  });
  it("só o canal app é afetado, atrás da bandeira; o WhatsApp não muda", () => {
    const src = readFileSync("supabase/functions/_shared/agent/core/CommunicationDispatcherV3.ts", "utf8");
    expect(src).toMatch(/target === "app" && coveredByHomeFeed\(candidate, homeFeed\)\s*\? "covered_by_home_feed"/);
    expect(src).toMatch(/isEnabled\("home_feed_dedupe_v1", userId\)/);
  });
});
