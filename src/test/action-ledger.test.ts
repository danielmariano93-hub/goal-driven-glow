import { describe, expect, it } from "vitest";
import {
  actionKindFromConfirmation, buildConfirmedActionRecord, entityRefFrom, undoSourceOf,
} from "@/lib/engine/actionLedger";
import { AUTONOMY_CATALOG } from "@/lib/engine/autonomyCatalog";
import { readFileSync } from "node:fs";

const now = new Date("2026-12-01T15:00:00Z");

describe("registro do que o Nino fez", () => {
  it("todo tipo mapeado existe no catálogo de autonomia", () => {
    for (const kind of ["transaction", "goal_create", "goal_delete", "debt_payment", "shared_expense", "recurring_update", "spending_goal_plan", "split_receive", "category_delete"]) {
      expect(AUTONOMY_CATALOG[actionKindFromConfirmation(kind)], kind).toBeTruthy();
    }
    expect(actionKindFromConfirmation("algo_novo")).toBe("confirmation.algo_novo");
  });
  it("lançamento confirmado: A1, chave idempotente da confirmação e 24h para desfazer", () => {
    const row = buildConfirmedActionRecord({
      user_id: "u1", confirmation_id: "c1", confirmation_kind: "transaction",
      payload: { amount: 50 }, result: { transaction_id: "11111111-2222" }, summary: "Mercado R$ 50", now,
    });
    expect(row).toMatchObject({
      action_kind: "transaction.create", level: "A1", origin: "user_request", status: "executed",
      idempotency_key: "confirmation:c1", pending_confirmation_id: "c1",
      entity_ref: { table_hint: "transaction", id: "11111111-2222" },
      undo_until: "2026-12-02T15:00:00.000Z",
    });
  });
  it("mover dinheiro não ganha janela de desfazer automática", () => {
    const row = buildConfirmedActionRecord({ user_id: "u1", confirmation_id: "c2", confirmation_kind: "debt_payment", payload: {}, result: { debt_id: "dddddddd-1" }, now });
    expect(row.action_kind).toBe("debt.pay");
    expect(row.undo_until).toBeNull();
  });
  it("payload ou resultado estranhos não quebram o registro", () => {
    const row = buildConfirmedActionRecord({ user_id: "u1", confirmation_id: "c3", confirmation_kind: "transaction", payload: null, result: [1, 2], now });
    expect(row.payload).toEqual({});
    expect(row.result_snapshot).toBeNull();
    expect(entityRefFrom("x")).toBeNull();
  });
  it("desfazer aponta para a confirmação de origem", () => {
    expect(undoSourceOf({ undo_source_confirmation_id: "c1" })).toBe("c1");
    expect(undoSourceOf({})).toBeNull();
  });
});

describe("ligações do registro (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("o caminho único de confirmação grava a ação antes do recibo", () => {
    const src = read("supabase/functions/_shared/agent/core/ConfirmAndReceipt.ts");
    expect(src).toMatch(/await recordConfirmedAction\(sb, pending, execution\.result\)/);
  });
  it("todo cancelamento conta como recusa", () => {
    for (const p of [
      "supabase/functions/_shared/agent/core/ConfirmationFastPath.ts",
      "supabase/functions/_shared/agent/core/adapters/AppAdapter.ts",
      "supabase/functions/_shared/agent/tools.ts",
    ]) expect(read(p), p).toMatch(/recordRejectedConfirmation\(/);
  });
  it("o rascunho de desfazer leva a confirmação de origem", () => {
    expect(read("supabase/functions/_shared/agent/tools.ts")).toMatch(/undo_source_confirmation_id: \(args as any\)\.undo_source_confirmation_id/);
  });
  it("o registro é atrás de bandeira e com teto de tempo", () => {
    const src = read("supabase/functions/_shared/agent/core/ActionLedger.ts");
    expect(src).toMatch(/isEnabled\("autonomy_v1"/);
    expect(src).toMatch(/LEDGER_TIMEOUT_MS = 1500/);
  });
});
