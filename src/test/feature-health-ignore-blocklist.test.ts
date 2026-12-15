// Entrega barrada pela lista de não-contato (whatsapp_blocklist) não é falha de entrega.
// Antes: alerta "Falhas de entrega" com 8 de 29 em 7 dias, as 8 por bloqueio; o dono foi acordado de madrugada.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const sql = readFileSync(`${root}/supabase/migrations/20261215090000_feature_health_ignore_blocklist.sql`, "utf8");

describe("saúde das features: taxa de falha das mensagens proativas ignora bloqueios", () => {
  it("o patch mira só a conta de falhas de 7 dias e exclui reason blocklist", () => {
    expect(sql).toContain("pg_get_functiondef('public.feature_health_snapshot()'::regprocedure)");
    expect(sql).toContain(
      "'failed7, wa7 from public.communication_deliveries where channel = ''whatsapp'' and created_at > now() - interval ''7 days''',",
    );
    expect(sql).toContain("and coalesce(reason, '''') not like ''blocklist:%''");
  });

  it("é idempotente e falha alto se o texto da função mudou", () => {
    expect(sql).toMatch(/if d like '%coalesce\(reason, ''''\) not like ''blocklist:%%''%' then\s+return;/);
    expect(sql).toContain("raise exception 'patch_not_applied: feature_health_snapshot'");
  });

  it("o texto-alvo existe na definição original da função", () => {
    const original = readFileSync(`${root}/supabase/migrations/20261106120000_feature_health.sql`, "utf8");
    expect(original).toContain(
      "failed7, wa7 from public.communication_deliveries where channel = 'whatsapp' and created_at > now() - interval '7 days'",
    );
  });
});
