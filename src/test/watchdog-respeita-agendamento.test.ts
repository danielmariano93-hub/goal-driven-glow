import { describe, expect, it } from "vitest";
import { isStuckOutbound } from "../../supabase/functions/whatsapp-ack-watchdog/stuck";

const now = new Date("2026-11-30T12:20:01Z");
describe("Watchdog de envio não antecipa mensagem agendada", () => {
  it("agendada para 10:00 (13:00 UTC), parada há 30 min, não é travada", () => {
    expect(isStuckOutbound({ status: "queued", next_attempt_at: "2026-11-30T13:00:00Z", updated_at: "2026-11-30T11:50:00Z" }, now)).toBe(false);
  });
  it("na fila, já vencida e parada há mais de 30 min, é travada", () => {
    expect(isStuckOutbound({ status: "queued", next_attempt_at: "2026-11-30T11:40:00Z", updated_at: "2026-11-30T11:40:00Z" }, now)).toBe(true);
  });
  it("processando com lease antiga é travada; mexida há pouco não é", () => {
    expect(isStuckOutbound({ status: "processing", next_attempt_at: "2026-11-30T13:00:00Z", updated_at: "2026-11-30T11:00:00Z" }, now)).toBe(true);
    expect(isStuckOutbound({ status: "queued", next_attempt_at: null, updated_at: "2026-11-30T12:10:00Z" }, now)).toBe(false);
  });
  it("enviada não é travada", () => {
    expect(isStuckOutbound({ status: "sent", next_attempt_at: null, updated_at: "2026-11-30T10:00:00Z" }, now)).toBe(false);
  });
});
