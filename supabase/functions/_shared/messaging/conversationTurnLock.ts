// conversation_turn_lock.v1 — um turno por conversa no WhatsApp.
//
// Cada webhook roda o agente por conta própria. Quando várias mensagens da mesma
// pessoa chegam juntas (o servidor do WhatsApp voltando de uma queda e entregando
// a fila guardada, ou uma automação que manda vários gastos seguidos), os turnos
// rodavam em paralelo na mesma conversa. O rascunho de um lançamento é único por
// conversa (índice pc_one_pending_per_conv), então um turno expirava ou bloqueava
// o rascunho do outro e o gasto não era registrado (incidente de 21/12: 7 de 19).
//
// Aqui cada turno pega a vez da conversa antes de rodar e devolve no fim. A vez
// é um aluguel curto no banco (conversation_turn_locks), renovado enquanto o
// turno roda, para que um turno que morra no meio não trave a conversa.
// Fail-open: se o banco não responder ou a espera passar do teto, o turno roda
// como antes, e isso fica registrado no log.
// deno-lint-ignore-file no-explicit-any

export const DEFAULT_LEASE_SECONDS = 60;
// Teto da espera: a função tem limite de tempo total, e o turno ainda precisa rodar depois.
export const DEFAULT_MAX_WAIT_MS = 60_000;
const RENEW_EVERY_MS = 20_000;

export type TurnLockRpc = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export type TurnLockOptions = {
  leaseSeconds?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
};

export type TurnLockHandle = {
  /** true quando a vez foi obtida; false quando o turno segue sem a vez (fail-open). */
  acquired: boolean;
  waitedMs: number;
  reason: "acquired" | "wait_timeout" | "rpc_error";
  release: () => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Espera progressiva: começa rápido (turno curto) e cresce até 1 s. */
export function backoffMs(attempt: number): number {
  return Math.min(1_000, 150 * Math.pow(1.5, attempt));
}

export async function acquireConversationTurn(
  sb: TurnLockRpc,
  conversationId: string,
  holder: string,
  opts: TurnLockOptions = {},
): Promise<TurnLockHandle> {
  const lease = opts.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const maxWait = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((e) => console.log(JSON.stringify(e)));
  const started = now();
  const noop = async () => {};

  for (let attempt = 0; ; attempt++) {
    let got = false;
    try {
      const { data, error } = await sb.rpc("conversation_turn_lock_acquire", {
        p_conversation_id: conversationId, p_holder: holder, p_lease_seconds: lease,
      });
      if (error) {
        log({ event: "turn_lock_rpc_error", conversation_id: conversationId, error: String(error.message).slice(0, 160) });
        return { acquired: false, waitedMs: now() - started, reason: "rpc_error", release: noop };
      }
      got = data === true;
    } catch (e) {
      log({ event: "turn_lock_rpc_error", conversation_id: conversationId, error: String((e as Error)?.message ?? e).slice(0, 160) });
      return { acquired: false, waitedMs: now() - started, reason: "rpc_error", release: noop };
    }

    if (got) {
      const waitedMs = now() - started;
      if (waitedMs > 0) log({ event: "turn_lock_acquired_after_wait", conversation_id: conversationId, waited_ms: waitedMs });
      // Renova o aluguel enquanto o turno roda (turnos longos de IA passam de 60 s às vezes).
      const timer = setInterval(() => {
        Promise.resolve(sb.rpc("conversation_turn_lock_acquire", {
          p_conversation_id: conversationId, p_holder: holder, p_lease_seconds: lease,
        })).catch(() => {});
      }, RENEW_EVERY_MS);
      let released = false;
      return {
        acquired: true, waitedMs, reason: "acquired",
        release: async () => {
          if (released) return;
          released = true;
          clearInterval(timer);
          try {
            await sb.rpc("conversation_turn_lock_release", { p_conversation_id: conversationId, p_holder: holder });
          } catch (_e) { /* o aluguel expira sozinho */ }
        },
      };
    }

    const waited = now() - started;
    if (waited >= maxWait) {
      log({ event: "turn_lock_wait_timeout", conversation_id: conversationId, waited_ms: waited });
      return { acquired: false, waitedMs: waited, reason: "wait_timeout", release: noop };
    }
    await sleep(Math.min(backoffMs(attempt), Math.max(0, maxWait - waited)));
  }
}
