/* eslint-disable @typescript-eslint/no-explicit-any */
import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/context/AuthContext";
import { supabase } from "@/integrations/supabase/client";

// Valor do mês de uma conta fixa que ainda não foi lançada, confirmado pelo usuário. Não cria lançamento:
// serve só como valor esperado. Quando o lançamento real chega, ele é que vale (regra do motor).
export function useConfirmFixedBill(month: string) {
  const { user } = useAuth();
  const qc = useQueryClient();
  return useCallback(async (categoryId: string, amount: number) => {
    if (!user || !(amount > 0)) return false;
    const { error } = await (supabase as any).from("fixed_bill_confirmations").upsert({
      user_id: user.id, category_id: categoryId, month: `${month}-01`, amount: Math.round(amount * 100) / 100, confirmed_at: new Date().toISOString(),
    }, { onConflict: "user_id,category_id,month" });
    if (error) return false;
    await qc.invalidateQueries({ queryKey: ["report-v2"] });
    return true;
  }, [user, month, qc]);
}

// Tirar uma categoria das contas fixas ou incluir outra. Vale para todos os meses (uma linha por categoria).
export function useFixedBillPreference() {
  const { user } = useAuth();
  const qc = useQueryClient();
  return useCallback(async (categoryId: string, mode: "include" | "exclude") => {
    if (!user) return false;
    const { error } = await (supabase as any).from("fixed_bill_preferences").upsert({
      user_id: user.id, category_id: categoryId, mode, updated_at: new Date().toISOString(),
    }, { onConflict: "user_id,category_id" });
    if (error) return false;
    await qc.invalidateQueries({ queryKey: ["report-v2"] });
    return true;
  }, [user, qc]);
}
