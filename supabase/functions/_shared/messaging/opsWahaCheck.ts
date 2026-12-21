// Intervalo da checagem de rede do servidor do WhatsApp (ops-alerts-tick).
// 0 = a cada ciclo do ops-alerts-tick (5 min), o padrão desde 21/12.
// Valor ausente ou inválido também vira 0: na dúvida, conferir mais, não menos.
export function wahaCheckHours(raw: unknown): number {
  const n = Number(raw);
  if (raw === null || raw === undefined || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(168, Math.trunc(n)));
}
