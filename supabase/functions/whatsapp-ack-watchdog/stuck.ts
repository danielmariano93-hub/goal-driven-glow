/** Mensagem na fila "travada" = já devia ter saído e ninguém mexeu nela há mais de 30 min.
 *  `queued` com `next_attempt_at` no futuro é AGENDADA, não travada: nunca reenfileirar antes da hora. */
export function isStuckOutbound(
  m: { status: string; next_attempt_at?: string | null; updated_at?: string | null },
  now: Date,
  staleMs = 30 * 60_000,
): boolean {
  if (m.status !== "queued" && m.status !== "processing") return false;
  const updated = m.updated_at ? Date.parse(m.updated_at) : NaN;
  if (Number.isFinite(updated) && now.getTime() - updated < staleMs) return false;
  if (m.status === "queued" && m.next_attempt_at && Date.parse(m.next_attempt_at) > now.getTime()) return false;
  return true;
}
