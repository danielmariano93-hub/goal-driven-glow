import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  PROFILE_MAX_CHARS, buildProfile, buildRelationshipContext, eligibleForProfile, layerOf, profileLine, selectEpisodes,
  type MemoryFactLike,
} from "@/lib/engine/memoryProfile";

const now = new Date("2026-12-02T12:00:00Z");
const ctx = (topic: string, note: string, noted_at = "2026-10-29", over: Partial<MemoryFactLike> = {}): MemoryFactLike => ({
  kind: "context", key: `life:${topic}:${note}`, value: { note, topic, horizon: null, noted_at }, source: "user",
  created_at: `${noted_at}T10:00:00Z`, updated_at: "2026-12-02T01:12:06Z", ...over,
});
// Espelho da memória real da conta dona depois da consolidação (02/12/2026).
const facts: MemoryFactLike[] = [
  { kind: "response_preference", key: "explicit_communication_style", value: { verbosity: "detailed" }, source: "user", updated_at: "2026-10-29T11:49:32Z" },
  { kind: "advisor_preference", key: "rolling_30d", value: { preferred_comparison_mode: "ROLLING_30D" }, source: "user", updated_at: "2026-09-02T12:08:32Z" },
  { kind: "advisor_preference", key: "mtd_equivalent", value: { preferred_comparison_mode: "MTD_EQUIVALENT" }, source: "user", updated_at: "2026-11-18T10:16:36Z" },
  { kind: "correction", key: "correction:unknown", value: { text: "Não foi isso que eu perguntei" }, source: "correction" },
  ctx("concern", "Sentiu preocupação em relação ao dinheiro", "2026-10-28"),
  ctx("concern", "Expressou preocupação sobre caixa negativo"),
  ctx("preference", "Prefere explicação detalhada sobre o caixa negativo"),
  ctx("plan", "Solicitou gasto mensal com assinaturas de junho a setembro"),
  ctx("plan", "Quer entender melhor os gastos recentes por categoria", "2026-12-01"),
  ctx("plan", "Solicitou gráfico mês a mês dos gastos no Thales", "2026-10-02"),
];

describe("perfil curto em toda resposta (C3)", () => {
  it("camadas: preferência/preocupação = perfil; pedido/plano = episódio; correção fica com o cérebro", () => {
    expect(layerOf(facts[0])).toBe("profile");
    expect(layerOf(facts[4])).toBe("profile");
    expect(layerOf(facts[7])).toBe("episode");
    expect(layerOf(facts[3])).toBe("none");
  });
  it("perfil legível, sem repetição e dentro de 600 caracteres", () => {
    const profile = buildProfile(facts, now);
    expect(profile).toContain("Prefere respostas detalhadas, com o porquê");
    expect(profile).toContain("Costuma olhar os últimos 30 dias");
    expect(profile).toContain("Sentiu preocupação em relação ao dinheiro");
    expect(profile.join(" • ").length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(profile.some((l) => /Solicitou/.test(l))).toBe(false);
  });
  it("nunca carrega número financeiro nem dado sensível", () => {
    expect(profileLine(ctx("concern", "Preocupado com R$ 4.000 de fatura"))).toBeNull();
    expect(profileLine(ctx("concern", "Está tratando uma doença"))).toBeNull();
  });
  it("limite respeitado mesmo com muita memória", () => {
    const many = Array.from({ length: 40 }, (_, i) => ctx("preference", `Gosta de coisa número ${"x".repeat(i)} bem descrita e longa para testar o limite`));
    expect(buildProfile(many, now).join(" • ").length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
  });
  it("episódio só entra quando o assunto bate e é recente", () => {
    expect(selectEpisodes(facts, "quanto gastei com assinaturas esse ano?", now)).toEqual(["Solicitou gasto mensal com assinaturas de junho a setembro"]);
    expect(selectEpisodes(facts, "registra 30 no mercado", now)).toEqual([]);
    // O pedido de gráfico é de 02/10: fora da janela de 60 dias? (61 dias) → não entra mesmo com o assunto batendo.
    expect(selectEpisodes(facts, "me mostra o gráfico do Thales", now)).toEqual([]);
  });
  it("texto final: perfil sempre, episódios só do assunto; nada quando não há memória", () => {
    const text = buildRelationshipContext(facts, "e as assinaturas?", now)!;
    expect(text).toMatch(/^PERFIL:\n• /);
    expect(text).toMatch(/LEMBRA DESTE ASSUNTO:\n• Solicitou gasto mensal com assinaturas/);
    expect(buildRelationshipContext(facts, "oi", now)).not.toMatch(/LEMBRA DESTE ASSUNTO/);
    expect(buildRelationshipContext([], "oi", now)).toBeNull();
    expect(text.length).toBeLessThan(1000);
  });
});

describe("regra de entrada no perfil (C2)", () => {
  it("o que a pessoa disse entra direto; inferido só depois de 3 observações", () => {
    expect(eligibleForProfile(ctx("preference", "x"))).toBe(true);
    expect(eligibleForProfile({ kind: "context", key: "k", value: { note: "x", topic: "preference", observations: 2 }, source: "inferred" })).toBe(false);
    expect(eligibleForProfile({ kind: "context", key: "k", value: { note: "x", topic: "preference", observations: 3 }, source: "inferred" })).toBe(true);
    const inferred = { kind: "context", key: "k", value: { note: "Prefere metas curtas", topic: "preference", observations: 1 }, source: "inferred" };
    expect(buildProfile([inferred], now)).toEqual([]);
  });
});

describe("ligações (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("porta única: só MemoryStore/MemoryWriter chamam remember() diretamente", () => {
    const core = read("supabase/functions/_shared/agent/core/AgentCoreV2.ts");
    expect(core).not.toMatch(/\bremember\(/);
    expect(core).toMatch(/await writeDurableMemory\(sb, \{/);
  });
  it("gravador barra dado sensível e conta observações do que é inferido", () => {
    const w = read("supabase/functions/_shared/agent/core/MemoryWriter.ts");
    expect(w).toMatch(/SENSITIVE_MEMORY\.test\(note\)/);
    expect(w).toMatch(/value\.observations = /);
  });
  it("compositor recebe o perfil em camadas só com memory_v2; cérebro segue com o JSON", () => {
    const core = read("supabase/functions/_shared/agent/core/AgentCoreV2.ts");
    expect(core).toMatch(/isEnabled\("memory_v2", input\.user_id\)/);
    expect(core).toMatch(/relationship_context: composeKind === "explain" \? null : relationshipContext/);
    expect(core).toMatch(/buildRelationshipContext\(memoryFacts, input\.text, new Date\(\)\)/);
  });
});
