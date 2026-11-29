import { describe, expect, it } from "vitest";
import { classifyBatch } from "../../supabase/functions/_shared/import/dedupe";

describe("Importação × aluguel previsto", () => {
  const item = { type: "expense", amount: 3657.41, occurred_at: "2026-11-30", description: "Aluguel (previsto)" } as any;
  it("o previsto planejado do Nino não absorve o aluguel real importado", () => {
    const planned = { id: "p", type: "expense", amount: 3657.41, occurred_at: "2026-11-30", description: "Aluguel (previsto)", status: "planned", external_id: "fixed_bill:x:2026-11" };
    expect(classifyBatch([item], [planned])[0].status).toBe("new");
  });
  it("um lançamento planejado comum continua participando da checagem", () => {
    const planned = { id: "q", type: "expense", amount: 3657.41, occurred_at: "2026-11-30", description: "Aluguel (previsto)", status: "planned", external_id: null };
    expect(classifyBatch([item], [planned])[0].status).not.toBe("new");
  });
});
