// Mensagem para número da lista de não-contato (whatsapp_blocklist) não é falha de entrega.
// Antes: ~25 alertas críticos falsos "O Nino não está conseguindo enviar mensagens no WhatsApp" em 14 dias.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("vigia: envio de WhatsApp ignora a lista de não-contato", () => {
  it("o alerta de falha de envio não conta mensagens bloqueadas de propósito", () => {
    const sql = readFileSync(`${root}/supabase/migrations/20261214190000_ops_alerts_ignore_blocklist.sql`, "utf8");
    expect(sql).toContain("pg_get_functiondef('public.ops_alerts_evaluate()'::regprocedure)");
    expect(sql).toContain("coalesce(o.last_error, '''') not like ''blocklist:%''");
    // trava: se o texto da função mudou e o patch não entrou, a migração falha em vez de passar em silêncio
    expect(sql).toContain("raise exception 'patch_not_applied: ops_alerts_evaluate'");
  });

  it("o worker de envio não marca o bloqueio como falha (sem incidente nem batimento vermelho)", () => {
    const src = readFileSync(`${root}/supabase/functions/whatsapp-send/index.ts`, "utf8");
    expect(src).toContain('suppressed.push({ id: m.id, ok: true, skipped: "blocklist:whatsapp" })');
    expect(src).not.toContain('suppressed.push({ id: m.id, ok: false');
    // a mensagem continua sem sair: status dead com o motivo gravado
    expect(src).toContain('last_error: "blocklist:whatsapp"');
  });
});
