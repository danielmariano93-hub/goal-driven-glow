import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { flagOnForUser, type ActivityRow } from "@/lib/nino/activityFeed";

const FEED_COLUMNS = "id,at,origin,action_kind,label,amount,status,can_undo,entity_ref";

/** Piloto: a tela e o cartão só existem com `autonomy_v1` ligada para a pessoa. */
export function useAutonomyEnabled() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["flag", "autonomy_v1", user?.id],
    enabled: Boolean(user?.id),
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const { data } = await supabase.from("agent_runtime_flags" as never)
        .select("enabled,rollout_percent,pilot_user_ids")
        .eq("flag_name", "autonomy_v1")
        .maybeSingle();
      return flagOnForUser(data as never, user?.id);
    },
  });
}

export function useNinoActivity(days = 30) {
  const { user } = useAuth();
  const flag = useAutonomyEnabled();
  const query = useQuery({
    queryKey: ["nino-activity", user?.id, days],
    enabled: Boolean(user?.id) && flag.data === true,
    staleTime: 60_000,
    queryFn: async (): Promise<ActivityRow[]> => {
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const { data, error } = await supabase.from("nino_activity_feed" as never)
        .select(FEED_COLUMNS)
        .gte("at", since)
        .order("at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return (data ?? []) as unknown as ActivityRow[];
    },
  });
  return { ...query, enabledForUser: flag.data === true, flagLoading: flag.isLoading };
}

export function useUndoActivity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<{ ok: boolean; error?: string }> => {
      const { data, error } = await supabase.rpc("nino_undo_activity" as never, { _id: id } as never);
      if (error) return { ok: false, error: "rpc_failed" };
      return (data ?? { ok: false }) as { ok: boolean; error?: string };
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["nino-activity"] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
    },
  });
}
