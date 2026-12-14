// Número sem conta vinculada: no máximo um aviso a cada 12 h, e a mensagem recebida fica marcada como tratada.
// Caso real (09/12/2026): 13 mensagens em 40 s de um número desconhecido geraram 11 avisos iguais, e as mensagens
// sem marca dispararam o alerta crítico "Mensagens recebidas não estão sendo processadas" 85 vezes em 30 dias.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  UNLINKED_IGNORED_REASON,
  UNLINKED_NOTICE_WINDOW_MS,
  unlinkedNoticeKey,
} from "../../supabase/functions/_shared/messaging/unlinkedNotice.ts";

const H = 60 * 60 * 1000;

describe("aviso para número sem conta vinculada", () => {
  it("rajada de mensagens do mesmo número gera uma chave só (um aviso)", () => {
    const t0 = Date.parse("2026-12-09T13:43:06Z");
    const keys = new Set(Array.from({ length: 13 }, (_, i) => unlinkedNoticeKey("hashA", t0 + i * 3_000)));
    expect(keys.size).toBe(1);
  });

  it("números diferentes não se bloqueiam entre si", () => {
    const t = Date.parse("2026-12-09T13:43:06Z");
    expect(unlinkedNoticeKey("hashA", t)).not.toBe(unlinkedNoticeKey("hashB", t));
  });

  it("depois de 12 h a pessoa volta a receber o aviso", () => {
    const t = Date.parse("2026-12-09T13:43:06Z");
    expect(UNLINKED_NOTICE_WINDOW_MS).toBe(12 * H);
    expect(unlinkedNoticeKey("hashA", t + 12 * H)).not.toBe(unlinkedNoticeKey("hashA", t));
  });

  it("em 24 h de mensagens seguidas, no máximo 3 avisos", () => {
    const t0 = Date.parse("2026-12-09T00:00:01Z");
    const keys = new Set(Array.from({ length: 24 * 60 }, (_, m) => unlinkedNoticeKey("hashA", t0 + m * 60_000)));
    expect(keys.size).toBeLessThanOrEqual(3);
  });

  it("o webhook usa a chave de idempotência e marca a mensagem recebida como tratada", () => {
    const src = readFileSync(`${process.cwd()}/supabase/functions/whatsapp-webhook/index.ts`, "utf8");
    const branch = src.slice(src.indexOf("if (!link) {"), src.indexOf("const conversationId = await ensureConversation"));
    expect(branch).toContain("idempotency_key: unlinkedNoticeKey(phone_hash");
    expect(branch).toContain("ignored_reason: UNLINKED_IGNORED_REASON");
    expect(branch).toContain("isUniqueViolation(noticeErr)");
    expect(UNLINKED_IGNORED_REASON).toBe("unlinked_number");
  });
});
