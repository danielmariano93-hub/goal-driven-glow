import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const sql = readFileSync("supabase/migrations/20261201220000_nino_undo_activity.sql", "utf8");

// Comportamento validado no banco real em 01/12/2026 (transação com ROLLBACK): categoria desfeita fica para revisão sem
// voltar à fila do motor; segundo clique = already_undone; lançamento criado pelo Nino é removido e o tipo volta para A1.
describe("desfazer pelo id do que o Nino fez (B2)", () => {
  it("só a própria pessoa, sem acesso anônimo, search_path explícito", () => {
    expect(sql).toMatch(/v_user uuid := auth\.uid\(\)/);
    expect(sql).toMatch(/SET search_path TO 'public'/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.nino_undo_activity\(text\) FROM PUBLIC, anon/);
  });
  it("janela de 24 h e versão da entidade conferida (falha fechada)", () => {
    expect(sql).toMatch(/applied_at <= now\(\) - interval '24 hours'[\s\S]{0,80}window_closed/);
    expect(sql).toMatch(/t\.category_decision_id IS DISTINCT FROM d\.id/);
    expect(sql).toMatch(/a\.undo_until <= now\(\)[\s\S]{0,80}window_closed/);
  });
  it("categoria sem anterior fica 'revisar até evidência nova' (os gatilhos não reenfileiram o mesmo palpite)", () => {
    expect(sql).toMatch(/category_review_status = 'needs_review_until_new_evidence'/);
  });
  it("o desfazer vira uma decisão da pessoa (rastro), não apaga a decisão do motor", () => {
    expect(sql).toMatch(/INSERT INTO public\.category_decisions[\s\S]{0,400}'user_undo'/);
    expect(sql).not.toMatch(/DELETE FROM public\.category_decisions/);
  });
  it("lançamento: só o simples (sem parcela, transferência ou divisão), mesma regra do desfazer do chat", () => {
    expect(sql).toMatch(/a\.action_kind <> 'transaction\.create'[\s\S]{0,80}not_reversible/);
    expect(sql).toMatch(/purchase_group_id IS NOT NULL OR t\.transfer_group_id IS NOT NULL OR t\.shared_expense_id IS NOT NULL/);
  });
  it("desfazer volta o tipo de ação para pedir confirmação (mesma regra do applyOutcome)", () => {
    expect(sql).toMatch(/level = CASE WHEN public\.autonomy_grants\.level IN \('A2', 'A3'\) THEN 'A1'/);
    const catalog = readFileSync("src/lib/engine/autonomyCatalog.ts", "utf8");
    expect(catalog).toMatch(/level: RANK\[base\.level\] > 1 \? "A1" : base\.level/);
  });
});
