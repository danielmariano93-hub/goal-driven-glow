// Lembrete "Ainda ativo": no máximo 1 vez por dia e nunca entre 22h e 8h (São Paulo). Alerta novo continua na hora.
// Antes: "Ainda ativo: Falhas de entrega" a cada 2 h, de madrugada, no WhatsApp do dono (18 a 23/12/2026).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const sql = readFileSync(`${root}/supabase/migrations/20261223110000_ops_alert_reminder_daily_quiet.sql`, "utf8");
const original = readFileSync(`${root}/supabase/migrations/20261026140000_ops_alerts.sql`, "utf8");

// Espelho da regra SQL ops_reminder_quiet_now para conferir os limites da janela.
function quiet(start: number | null, end: number | null, hourSp: number): boolean {
  if (start == null || end == null || start === end) return false;
  return start < end ? hourSp >= start && hourSp < end : hourSp >= start || hourSp < end;
}

describe("vigia: lembrete de alerta aberto 1 vez por dia, fora da madrugada", () => {
  it("só o ramo do lembrete ganha a trava de horário; alerta novo e resolvido não mudam", () => {
    const target = "elsif s.renotify_minutes > 0 and o.notified_at < now() - make_interval(mins => s.renotify_minutes) then";
    expect(original).toContain(target);
    expect(sql).toContain(`'${target}',`);
    expect(sql).toContain("and not public.ops_reminder_quiet_now(s.reminder_quiet_start_hour, s.reminder_quiet_end_hour) then");
    expect(sql).not.toMatch(/'kind', 'new'/);
    expect(sql).toContain("raise exception 'patch_not_applied: ops_alerts_sync'");
  });

  it("configura 1 vez por dia e silêncio 22h–8h, com reversão simples", () => {
    expect(sql).toContain("renotify_minutes = 1440");
    expect(sql).toContain("reminder_quiet_start_hour = coalesce(reminder_quiet_start_hour, 22)");
    expect(sql).toContain("reminder_quiet_end_hour = coalesce(reminder_quiet_end_hour, 8)");
    expect(sql).toContain("at time zone 'America/Sao_Paulo'");
    expect(sql).toContain("Reverter: update ops_alert_settings set renotify_minutes = 120, reminder_quiet_start_hour = null");
  });

  it("a janela 22h–8h cobre a madrugada e libera o dia", () => {
    for (const h of [22, 23, 0, 3, 7]) expect(quiet(22, 8, h)).toBe(true);
    for (const h of [8, 9, 12, 18, 21]) expect(quiet(22, 8, h)).toBe(false);
    expect(quiet(null, 8, 3)).toBe(false);
  });
});
