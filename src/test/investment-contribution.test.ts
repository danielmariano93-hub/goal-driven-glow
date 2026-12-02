import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ASK_WHICH_MARKER, detectInvestmentContribution, matchInvestment, parseAmount } from "@/lib/engine/investmentIntent";
import { AUTONOMY_CATALOG } from "@/lib/engine/autonomyCatalog";
import { actionKindFromConfirmation } from "@/lib/engine/actionLedger";

const investments = [
  { id: "f", name: "Fundo de Investimentos" },
  { id: "c", name: "CDB DI Itaú" },
  { id: "p", name: "Previdência Privada" },
];
const OFFER = "No total, a economia frente à sua referência foi de R$ 1.984,77.\n\nQuer direcionar esse valor para uma reserva, um investimento ou para reduzir uma dívida?";

describe("aporte em investimento — incidente 02/12", () => {
  it("a frase real, depois do aviso de fechamento, vira aporte (e pergunta qual investimento)", () => {
    const intent = detectInvestmentContribution({ text: "Sim! Quero direcionar 1.500 para investimento", previousNinoText: OFFER, investments });
    expect(intent).toMatchObject({ amount: 1500, investment: null, source: "month_close_offer" });
  });
  it("com o investimento no texto já sai o rascunho", () => {
    expect(detectInvestmentContribution({ text: "aplica 1.500 no CDB", investments })).toMatchObject({ amount: 1500, investment: { id: "c" } });
    expect(detectInvestmentContribution({ text: "quero aportar R$ 300,50 na previdência", investments })).toMatchObject({ amount: 300.5, investment: { id: "p" } });
  });
  it("tolera erro de digitação em \"investimento\" (simulação de 02/12)", () => {
    for (const t of ["quero direcionar 1.500 para investmiento", "quero direcionar 1.500 para invetimento", "quero direcionar 1.500 para investimeto", "quero direcinar 1.500 para invvestimento", "quero direcionar 1.500 para investiimento", "quero diercionar 1.500 para investimento"]) {
      expect(detectInvestmentContribution({ text: t, investments }), t).toMatchObject({ amount: 1500, investment: null });
    }
  });
  it("resposta curta à pergunta 'em qual?' recupera o valor da pergunta", () => {
    const asked = `${ASK_WHICH_MARKER} *R$ 1.500,00*?\n\n• Fundo de Investimentos\n• CDB DI Itaú`;
    expect(detectInvestmentContribution({ text: "no fundo", previousNinoText: asked, investments })).toMatchObject({ amount: 1500, investment: { id: "f" }, source: "ask_which_reply" });
  });
  it("o valor vem da linha da pergunta, mesmo com outros números antes (aviso) e com a pergunta guardada na memória", () => {
    const aviso = "Você economizou R$ 521,04 em novembro. Quer direcionar para investimento?";
    const asked = `${ASK_WHICH_MARKER} *R$ 1.500,00*?`;
    expect(detectInvestmentContribution({ text: "no fundo", previousNinoText: `${aviso}\n${asked}`, investments })).toMatchObject({ amount: 1500 });
    // Forma da memória da conversa (sem a mensagem de saída no histórico).
    expect(detectInvestmentContribution({ text: "CDB", previousNinoText: `${aviso}\n\n${ASK_WHICH_MARKER} R$ 1500?`, investments })).toMatchObject({ amount: 1500, source: "ask_which_reply" });
  });
  it("não confunde com resgate, com lançamento comum nem com pergunta sem valor", () => {
    expect(detectInvestmentContribution({ text: "resgatar 1.000 do CDB", investments })).toBeNull();
    expect(detectInvestmentContribution({ text: "gastei 50 no mercado", investments })).toBeNull();
    expect(detectInvestmentContribution({ text: "quanto tenho investido?", investments })).toBeNull();
    expect(detectInvestmentContribution({ text: "aplica 1.500 no CDB", investments: [] })).toBeNull();
  });
  it("valores em português", () => {
    expect(parseAmount("1.500")).toBe(1500);
    expect(parseAmount("R$ 1.500,00")).toBe(1500);
    expect(parseAmount("2 mil")).toBe(2000);
    expect(parseAmount("1,5 mil")).toBe(1500);
    expect(parseAmount("sem valor")).toBeNull();
  });
  it("nome ambíguo não escolhe sozinho", () => {
    expect(matchInvestment("investimento", investments)).toBeNull();
    expect(matchInvestment("cdb", investments)?.id).toBe("c");
  });
  it("é mover dinheiro: sempre com confirmação e registrado como investment.contribute", () => {
    expect(AUTONOMY_CATALOG["investment.contribute"]).toMatchObject({ max_level: "A1", money_movement: true });
    expect(actionKindFromConfirmation("investment_contribution")).toBe("investment.contribute");
  });
});

describe("ligações (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("executor no banco, prova de gravação e recibo", () => {
    expect(read("supabase/functions/_shared/agent/core/PendingConfirmations.ts")).toMatch(/investment_contribution"\) return "agent_execute_investment_contribution_v1"/);
    expect(read("supabase/functions/_shared/agent/core/PersistenceProof.ts")).toMatch(/investment_contribution: "transactions"/);
    expect(read("supabase/functions/_shared/agent/core/ReceiptBuilder.ts")).toMatch(/Aporte registrado/);
    const sql = read("supabase/migrations/20261202030000_investment_contribution.sql");
    expect(sql).toMatch(/movement_kind[\s\S]*'investment_application'/);
    expect(sql).toMatch(/v_ext := 'nino-confirmation:' \|\| c\.id::text/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.agent_execute_investment_contribution_v1\(uuid, uuid\) FROM PUBLIC, anon, authenticated/);
  });
  it("na conversa: atrás da bandeira, nunca por cima de outra pendência", () => {
    const core = read("supabase/functions/_shared/agent/core/AgentCoreV2.ts");
    expect(core).toMatch(/if \(!pending && await isEnabled\("investment_contribution_v1", input\.user_id\)/);
    expect(core).toMatch(/Confirma\? Responda \*sim\* ou \*não\*\./);
  });
});
