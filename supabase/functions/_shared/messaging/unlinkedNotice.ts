// Aviso para número que ainda não tem conta vinculada ("Este número ainda não está vinculado…").
//
// Antes: cada mensagem de um número desconhecido gerava um aviso novo. Em 09/12/2026 uma pessoa mandou
// 13 mensagens em 40 s e recebeu o mesmo aviso 11 vezes — primeira impressão ruim e padrão de envio
// repetido que aumenta o risco de o número do Nino ser marcado como spam no WhatsApp.
// Agora: no máximo UM aviso por número a cada janela (12 h). A trava é a chave de idempotência da fila
// (índice único `om_idem_uniq`), então mensagens que chegam ao mesmo tempo também não duplicam.
// Puro (sem Deno/rede) para dar para testar.

export const UNLINKED_NOTICE_WINDOW_MS = 12 * 60 * 60 * 1000;

export const UNLINKED_NOTICE_BODY =
  "Olá! Este número ainda não está vinculado a uma conta do MeuNino. Abra o app, gere um código de verificação e me envie por aqui — te espero. 💛";

/** Motivo gravado em inbound_messages: a mensagem foi tratada (aviso enviado ou já avisado na janela). */
export const UNLINKED_IGNORED_REASON = "unlinked_number";

/** Chave de idempotência do aviso: mesmo número + mesma janela de 12 h = mesma chave (o 2º insert é recusado). */
export function unlinkedNoticeKey(phoneHash: string, nowMs: number, windowMs = UNLINKED_NOTICE_WINDOW_MS): string {
  const bucket = Math.floor(nowMs / windowMs);
  return `unlinked-notice:${phoneHash}:${bucket}`;
}
