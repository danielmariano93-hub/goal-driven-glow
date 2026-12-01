import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const sql = readFileSync("supabase/migrations/20261201210000_nino_activity_feed.sql", "utf8");

describe("O que o Nino fez — leitura única (B1)", () => {
  it("respeita o RLS de cada tabela de origem e não abre para anônimo", () => {
    expect(sql).toMatch(/WITH \(security_invoker = true\)/);
    expect(sql).toMatch(/REVOKE ALL ON public\.nino_activity_feed FROM anon/);
  });
  it("junta as três fontes do que o Nino faz sozinho, além do registro de ações", () => {
    expect(sql).toMatch(/FROM public\.agent_actions a/);
    expect(sql).toMatch(/FROM public\.category_decisions d[\s\S]*d\.actor = 'engine' AND d\.applied_at IS NOT NULL/);
    expect(sql).toMatch(/external_id LIKE 'payroll:%'/);
    expect(sql).toMatch(/external_id LIKE 'fixed_bill:%' AND t\.status::text = 'planned'/);
  });
  it("categoria só pode ser desfeita se ainda é a decisão vigente e dentro de 24 h", () => {
    expect(sql).toMatch(/\(t\.category_decision_id = d\.id AND d\.applied_at > now\(\) - interval '24 hours'\)/);
    expect(sql).toMatch(/'previous_category_id', d\.previous_category_id/);
  });
  it("aporte de folha e aluguel previsto não se desfazem por aqui (mexem em dinheiro/configuração)", () => {
    const txBranch = sql.slice(sql.lastIndexOf("UNION ALL"));
    expect(txBranch).toMatch(/\n\s+false,\n/);
  });
  it("não cria escrita nova (nenhum INSERT/UPDATE/trigger)", () => {
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE TRIGGER)\b/);
  });
});
