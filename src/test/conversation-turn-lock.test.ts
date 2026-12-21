import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  acquireConversationTurn,
  backoffMs,
  type TurnLockRpc,
} from "../../supabase/functions/_shared/messaging/conversationTurnLock";
import { wahaCheckHours } from "../../supabase/functions/_shared/messaging/opsWahaCheck";

/** Banco falso com a mesma regra do SQL: pega a vez se está livre, vencida ou já é sua. */
function fakeDb(clock: { t: number }) {
  const locks = new Map<string, { holder: string; until: number }>();
  const calls: string[] = [];
  const sb: TurnLockRpc = {
    rpc: async (fn, args) => {
      calls.push(fn);
      const conv = String(args.p_conversation_id);
      const holder = String(args.p_holder);
      if (fn === "conversation_turn_lock_acquire") {
        const cur = locks.get(conv);
        if (!cur || cur.holder === holder || cur.until < clock.t) {
          locks.set(conv, { holder, until: clock.t + Number(args.p_lease_seconds) * 1000 });
          return { data: true, error: null };
        }
        return { data: false, error: null };
      }
      if (fn === "conversation_turn_lock_release") {
        if (locks.get(conv)?.holder === holder) locks.delete(conv);
        return { data: null, error: null };
      }
      return { data: null, error: { message: "unknown" } };
    },
  };
  return { sb, locks, calls };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("um turno por conversa (conversation_turn_lock.v1)", () => {
  it("conversa livre: pega a vez na hora e devolve no fim", async () => {
    const clock = { t: 0 };
    const db = fakeDb(clock);
    const h = await acquireConversationTurn(db.sb, "c1", "m1", { now: () => clock.t, log: () => {} });
    expect(h).toMatchObject({ acquired: true, reason: "acquired", waitedMs: 0 });
    expect(db.locks.get("c1")?.holder).toBe("m1");
    await h.release();
    expect(db.locks.has("c1")).toBe(false);
  });

  it("segunda mensagem da mesma pessoa espera a primeira terminar", async () => {
    const clock = { t: 0 };
    const db = fakeDb(clock);
    const first = await acquireConversationTurn(db.sb, "c1", "m1", { now: () => clock.t, log: () => {} });
    let releaseFirst: () => void = () => {};
    const sleep = (ms: number) => { clock.t += ms; return new Promise<void>((r) => { releaseFirst = r; }); };
    const secondP = acquireConversationTurn(db.sb, "c1", "m2", { now: () => clock.t, sleep, log: () => {} });
    await tick();
    expect(db.locks.get("c1")?.holder).toBe("m1");
    await first.release();
    releaseFirst();
    const second = await secondP;
    expect(second.acquired).toBe(true);
    expect(db.locks.get("c1")?.holder).toBe("m2");
    await second.release();
  });

  it("outra conversa não espera", async () => {
    const clock = { t: 0 };
    const db = fakeDb(clock);
    await acquireConversationTurn(db.sb, "c1", "m1", { now: () => clock.t, log: () => {} });
    const other = await acquireConversationTurn(db.sb, "c2", "m9", { now: () => clock.t, log: () => {} });
    expect(other.acquired).toBe(true);
  });

  it("turno que morreu sem devolver não trava a conversa: o aluguel vence", async () => {
    const clock = { t: 0 };
    const db = fakeDb(clock);
    await acquireConversationTurn(db.sb, "c1", "morto", { now: () => clock.t, leaseSeconds: 60, log: () => {} });
    const sleep = async (ms: number) => { clock.t += ms; };
    const h = await acquireConversationTurn(db.sb, "c1", "m2", { now: () => clock.t, sleep, maxWaitMs: 90_000, log: () => {} });
    expect(h.acquired).toBe(true);
    expect(h.waitedMs).toBeGreaterThan(60_000);
  });

  it("fail-open: espera passou do teto, o turno roda mesmo assim", async () => {
    const clock = { t: 0 };
    const db = fakeDb(clock);
    await acquireConversationTurn(db.sb, "c1", "m1", { now: () => clock.t, leaseSeconds: 300, log: () => {} });
    const events: Array<Record<string, unknown>> = [];
    const sleep = async (ms: number) => { clock.t += ms; };
    const h = await acquireConversationTurn(db.sb, "c1", "m2", { now: () => clock.t, sleep, maxWaitMs: 5_000, log: (e) => events.push(e) });
    expect(h).toMatchObject({ acquired: false, reason: "wait_timeout" });
    expect(events.some((e) => e.event === "turn_lock_wait_timeout")).toBe(true);
    await h.release(); // não faz nada e não lança
  });

  it("fail-open: erro do banco (função ainda não aplicada) não bloqueia o turno", async () => {
    const sb: TurnLockRpc = { rpc: async () => ({ data: null, error: { message: "function does not exist" } }) };
    const h = await acquireConversationTurn(sb, "c1", "m1", { log: () => {} });
    expect(h).toMatchObject({ acquired: false, reason: "rpc_error" });
    const thrower: TurnLockRpc = { rpc: () => { throw new Error("rede"); } };
    expect((await acquireConversationTurn(thrower, "c1", "m1", { log: () => {} })).reason).toBe("rpc_error");
  });

  it("espera cresce de leve e para em 1 s", () => {
    expect(backoffMs(0)).toBe(150);
    expect(backoffMs(1)).toBe(225);
    expect(backoffMs(20)).toBe(1000);
  });

  it("caso real de 21/12: 19 gastos da mesma pessoa chegando juntos viram 19 lançamentos", async () => {
    // Rascunho único por conversa, como o índice pc_one_pending_per_conv.
    const clock = { t: 0 };
    const db = fakeDb(clock);
    let pending: string | null = null;
    const registered: string[] = [];
    const failures: string[] = [];
    const runTurn = async (id: string) => {
      const sleep = async (_ms: number) => { await tick(); };
      const h = await acquireConversationTurn(db.sb, "lucas", id, { now: () => clock.t, sleep, log: () => {} });
      try {
        if (pending) { failures.push(id); return; } // duplicate key
        pending = id;
        await tick(); // gravar rascunho → confirmar
        if (pending !== id) { failures.push(id); return; }
        registered.push(id);
        pending = null;
      } finally {
        await h.release();
      }
    };
    await Promise.all(Array.from({ length: 19 }, (_, i) => runTurn(`m${i}`)));
    expect(failures).toEqual([]);
    expect(registered).toHaveLength(19);
  });
});

describe("webhook usa a vez da conversa", () => {
  const src = readFileSync("supabase/functions/whatsapp-webhook/index.ts", "utf8");
  it("pega a vez depois de decidir a rajada e antes de rodar o agente", () => {
    const follower = src.indexOf('turn.role === "follower"');
    const lock = src.indexOf("acquireConversationTurn(sb, conversationId, inbound_message_id)");
    const orch = src.indexOf("runOrchestrator({");
    expect(follower).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(follower);
    expect(orch).toBeGreaterThan(lock);
  });
  it("devolve a vez no finally e pode ser desligado pela chave", () => {
    expect(src).toMatch(/finally \{\n\s+await turnLock\?\.release\(\);/);
    expect(src).toContain('isEnabled("conversation_turn_lock_v1")');
  });
});

describe("checagem do servidor do WhatsApp", () => {
  it("0 = a cada ciclo; ausente ou inválido também vira a cada ciclo", () => {
    expect(wahaCheckHours(0)).toBe(0);
    expect(wahaCheckHours(null)).toBe(0);
    expect(wahaCheckHours(undefined)).toBe(0);
    expect(wahaCheckHours("abc")).toBe(0);
    expect(wahaCheckHours(12)).toBe(12);
    expect(wahaCheckHours(999)).toBe(168);
    expect(wahaCheckHours(-3)).toBe(0);
  });
  it("migração deixa 0 como padrão e libera a trava por conversa só para o servidor", () => {
    const sql = readFileSync("supabase/migrations/20261221100000_whatsapp_turno_por_conversa.sql", "utf8");
    expect(sql).toMatch(/check \(waha_check_hours between 0 and 168\)/);
    expect(sql).toMatch(/alter column waha_check_hours set default 0/);
    expect(sql).toMatch(/update public\.ops_alert_settings set waha_check_hours = 0 where id = 1/);
    expect(sql).toMatch(/grant execute on function public\.conversation_turn_lock_acquire\(uuid, text, integer\) to service_role/);
    expect(sql).not.toMatch(/conversation_turn_lock_acquire\(uuid, text, integer\) to authenticated/);
  });
  it("ops-alerts-tick roda a checagem quando o intervalo é 0", () => {
    const src = readFileSync("supabase/functions/ops-alerts-tick/index.ts", "utf8");
    expect(src).toContain("const due = hours === 0 ||");
  });
});
