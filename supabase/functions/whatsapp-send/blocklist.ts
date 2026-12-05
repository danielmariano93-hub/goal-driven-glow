// Helpers puros da lista de não-contato por WhatsApp (sem Deno/rede, para dar para testar).
/** Só dígitos de um telefone — casa formatos diferentes do mesmo número (+55 11 9..., 5511..., etc.). */
export function phoneDigits(phone: string | null | undefined): string {
  return String(phone ?? "").replace(/\D/g, "");
}
/** O número está na lista de não-contato por WhatsApp? Compara por dígitos. */
export function isWhatsappBlocked(toPhone: string | null | undefined, blockedDigits: Set<string>): boolean {
  const d = phoneDigits(toPhone);
  return d.length > 0 && blockedDigits.has(d);
}
