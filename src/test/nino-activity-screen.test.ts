import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { flagOnForUser, groupActivity, recentSummary, toActivityItem, undoErrorMessage, type ActivityRow } from "@/lib/nino/activityFeed";

const now = new Date("2026-12-01T18:00:00Z"); // 15h em São Paulo
const row = (over: Partial<ActivityRow> = {}): ActivityRow => ({
  id: "category:1", at: "2026-12-01T12:42:00Z", origin: "background", action_kind: "background.categorize",
  label: "Padaria Real → Alimentação", amount: 23.5, status: "executed", can_undo: true, entity_ref: { id: "tx1" }, ...over,
});

describe("O que o Nino fez — apresentação", () => {
  it("categorização feita sozinha: título, horário de São Paulo, desfazer disponível", () => {
    const item = toActivityItem(row());
    expect(item).toMatchObject({ icon: "category", title: "Categorizou um gasto", alone: true, canUndo: true, amount: 23.5, noUndoReason: null });
    expect(item.meta).toBe("09:42 · sozinho");
  });
  it("pagamento confirmado por aviso: sem desfazer e com o motivo", () => {
    const item = toActivityItem(row({ id: "action:2", origin: "proactive", action_kind: "debt.pay", can_undo: false, label: "Registrar o pagamento…", amount: "1316.16" }));
    expect(item).toMatchObject({ icon: "money", alone: false, canUndo: false, amount: 1316.16 });
    expect(item.meta).toContain("você respondeu a um aviso");
    expect(item.meta).toContain("pagamento não se desfaz por aqui");
  });
  it("aluguel previsto e aporte de folha mostram onde ajustar", () => {
    expect(toActivityItem(row({ action_kind: "background.fixed_bill_rent", can_undo: false })).meta).toContain("Contas fixas");
    expect(toActivityItem(row({ action_kind: "background.payroll_contribution", can_undo: false })).meta).toContain("investimento");
  });
  it("desfeito: sem botão, riscado, e categoria oferece escolher a certa", () => {
    const item = toActivityItem(row({ status: "undone", can_undo: true }));
    expect(item).toMatchObject({ undone: true, canUndo: false, pickCategoryTxId: "tx1" });
    expect(item.meta).toContain("desfeito por você");
  });
  it("tipo desconhecido não quebra", () => {
    expect(toActivityItem(row({ action_kind: "algo.novo", label: null, amount: null })).title).toBe("Fez uma ação");
  });
  it("agrupa por dia de São Paulo (Hoje, Ontem, data) e filtra sozinho/com você", () => {
    const rows = [
      row({ id: "a", at: "2026-12-01T12:00:00Z" }),
      row({ id: "b", at: "2026-12-01T02:30:00Z", origin: "user_request", action_kind: "transaction.create" }), // 30/11 23:30 em SP
      row({ id: "c", at: "2026-11-28T15:00:00Z" }),
    ];
    const groups = groupActivity(rows, now);
    expect(groups.map((g) => g.label)).toEqual(["Hoje", "Ontem", "28 de novembro"]);
    expect(groupActivity(rows, now, "asked").flatMap((g) => g.items.map((i) => i.id))).toEqual(["b"]);
    expect(groupActivity(rows, now, "alone").flatMap((g) => g.items.map((i) => i.id))).toEqual(["a", "c"]);
  });
  it("cartão da Home: só as últimas 24 h e nada desfeito; some sem novidade", () => {
    const s = recentSummary([row({ id: "a" }), row({ id: "b", origin: "user_request" }), row({ id: "c", at: "2026-11-29T12:00:00Z" }), row({ id: "d", status: "undone" })], now);
    expect(s).toMatchObject({ total: 2, alone: 1, asked: 1 });
    expect(recentSummary([row({ at: "2026-11-29T12:00:00Z" })], now)).toBeNull();
  });
  it("mensagens de erro do desfazer em português simples", () => {
    expect(undoErrorMessage("window_closed")).toMatch(/24 h/);
    expect(undoErrorMessage("entity_changed")).toMatch(/mudou depois/);
    expect(undoErrorMessage("x")).toMatch(/Tente de novo/);
  });
  it("bandeira no app: piloto ou 100%; parcial fica só com o piloto", () => {
    expect(flagOnForUser({ enabled: true, rollout_percent: 0, pilot_user_ids: ["u"] }, "u")).toBe(true);
    expect(flagOnForUser({ enabled: true, rollout_percent: 50, pilot_user_ids: [] }, "u")).toBe(false);
    expect(flagOnForUser({ enabled: true, rollout_percent: 100, pilot_user_ids: [] }, "u")).toBe(true);
    expect(flagOnForUser({ enabled: false, rollout_percent: 100, pilot_user_ids: ["u"] }, "u")).toBe(false);
    expect(flagOnForUser(null, "u")).toBe(false);
  });
});

describe("ligações da tela (contrato estático)", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  it("rota, cartão na Home e desfazer pela RPC", () => {
    expect(read("src/App.tsx")).toMatch(/path="nino-fez" element=\{<NinoFez \/>\}/);
    expect(read("src/pages/Index.tsx")).toMatch(/<NinoFezCard \/>/);
    const hook = read("src/lib/nino/useNinoActivity.ts");
    expect(hook).toMatch(/rpc\("nino_undo_activity"/);
    expect(hook).toMatch(/from\("nino_activity_feed"/);
    expect(hook).toMatch(/eq\("flag_name", "autonomy_v1"\)/);
  });
  it("sem a bandeira a tela volta para a Home", () => {
    expect(read("src/pages/NinoFez.tsx")).toMatch(/!feed\.enabledForUser\) return <Navigate to="\/app" replace \/>/);
  });
});
