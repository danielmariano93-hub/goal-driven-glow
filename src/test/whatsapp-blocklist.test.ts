// Trava de não-contato por WhatsApp (pedido do dono: parar WhatsApp para Lucas).
// O worker whatsapp-send é o único ponto por onde o WhatsApp sai; a trava compara por dígitos, então casa
// formatos diferentes do mesmo número e vale para cadastro novo com o mesmo telefone.
import { describe, expect, it } from "vitest";
import { isWhatsappBlocked, phoneDigits } from "../../supabase/functions/whatsapp-send/blocklist.ts";

describe("whatsapp blocklist", () => {
  const blocked = new Set([phoneDigits("+5511977079909")]);
  it("bloqueia o número do Lucas em qualquer formato", () => {
    for (const p of ["+5511977079909", "5511977079909", "55 11 97707-9909", "+55 (11) 97707-9909"]) {
      expect(isWhatsappBlocked(p, blocked), p).toBe(true);
    }
  });
  it("não bloqueia outros números nem vazio", () => {
    for (const p of ["+5511999992569", "+551133334444", "", null, undefined]) {
      expect(isWhatsappBlocked(p as any, blocked), String(p)).toBe(false);
    }
  });
  it("lista vazia não bloqueia ninguém", () => {
    expect(isWhatsappBlocked("+5511977079909", new Set())).toBe(false);
  });
});
