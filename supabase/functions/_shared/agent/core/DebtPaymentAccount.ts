// DebtPaymentAccount (`debt_payment_account.v1`)
//
// O pagamento de uma dívida sempre sai de uma CONTA: o banco recusa o lançamento sem
// conta ("account_id required"). Antes, o rascunho que nasce do lembrete de parcela
// ("responda sim que eu registro") ia sem conta e o "sim" falhava; no chat, com mais de
// uma conta, o rascunho também ia sem conta. Esta regra única escolhe a conta antes do
// rascunho existir e é conferida de novo na hora de executar:
//  1. a conta que a pessoa disse;
//  2. a conta do último pagamento DESTA dívida (se ainda ativa);
//  3. a única conta ativa;
//  4. várias contas e nenhum histórico → perguntar qual (nunca chutar).
// deno-lint-ignore-file no-explicit-any
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

export const DEBT_PAYMENT_ACCOUNT_VERSION = "debt_payment_account.v1";

export type PaymentAccount = { id: string; name: string };
export type DebtPaymentAccountResolution =
  | { kind: "one"; account: PaymentAccount; source: "named" | "last_payment" | "only_account" }
  | { kind: "many"; accounts: PaymentAccount[] }
  | { kind: "none" };

const norm = (v: unknown) => String(v ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "").trim();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Regra pura: recebe as contas ativas e a conta do último pagamento da dívida. */
export function chooseDebtPaymentAccount(args: {
  accounts: PaymentAccount[];
  hint?: unknown;
  last_payment_account_id?: string | null;
}): DebtPaymentAccountResolution {
  const accounts = args.accounts.filter((a) => a?.id);
  if (!accounts.length) return { kind: "none" };
  const hint = String(args.hint ?? "").trim();
  if (hint) {
    if (UUID.test(hint)) {
      const byId = accounts.find((a) => a.id === hint);
      return byId ? { kind: "one", account: byId, source: "named" } : { kind: "many", accounts };
    }
    const h = norm(hint);
    const exact = accounts.filter((a) => norm(a.name) === h);
    const partial = exact.length ? exact : accounts.filter((a) => norm(a.name).includes(h) || h.includes(norm(a.name)));
    if (partial.length === 1) return { kind: "one", account: partial[0], source: "named" };
    return { kind: "many", accounts: partial.length ? partial : accounts };
  }
  const last = args.last_payment_account_id ? accounts.find((a) => a.id === args.last_payment_account_id) : null;
  if (last) return { kind: "one", account: last, source: "last_payment" };
  if (accounts.length === 1) return { kind: "one", account: accounts[0], source: "only_account" };
  return { kind: "many", accounts };
}

export async function resolveDebtPaymentAccount(
  sb: SupabaseClient,
  args: { user_id: string; debt_id: string | null; hint?: unknown },
): Promise<DebtPaymentAccountResolution> {
  const [{ data: accounts, error }, last] = await Promise.all([
    sb.from("accounts").select("id,name").eq("user_id", args.user_id).eq("active", true).order("name"),
    args.debt_id
      ? sb.from("debt_payments").select("account_id,paid_at").eq("user_id", args.user_id).eq("debt_id", args.debt_id)
        .not("account_id", "is", null).order("paid_at", { ascending: false }).limit(1)
      : Promise.resolve({ data: [] as any[] }),
  ]);
  if (error) throw new Error(error.message);
  return chooseDebtPaymentAccount({
    accounts: ((accounts ?? []) as any[]).map((a) => ({ id: String(a.id), name: String(a.name ?? "Conta") })),
    hint: args.hint,
    last_payment_account_id: ((last as any)?.data?.[0]?.account_id as string | undefined) ?? null,
  });
}
