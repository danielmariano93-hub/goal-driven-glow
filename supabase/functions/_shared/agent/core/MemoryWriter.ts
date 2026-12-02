// MemoryWriter (`nino_memory_writer.v1`)
//
// Single write boundary for durable relationship memory. It never stores live
// financial truth; MemoryStore recursively strips volatile money/state before
// persistence. Callers express the relationship fact, not raw conversation.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { SENSITIVE_MEMORY } from "../../finance-core/memoryProfile.ts";
import {
  normalizeKey,
  remember,
  stripVolatileFinancialState,
  type MemoryFact,
  type MemoryRecord,
} from "./MemoryStore.ts";

export type MemoryWriteResult = {
  version: "nino_memory_writer.v1";
  fact: MemoryFact | null;
  dropped_financial_fields: string[];
  skipped?: "sensitive";
};

export async function writeDurableMemory(
  sb: SupabaseClient,
  record: MemoryRecord,
): Promise<MemoryWriteResult> {
  const sanitized = stripVolatileFinancialState(record.value ?? {});
  const value = { ...(sanitized.value as Record<string, unknown>) };
  // memory_layers.v1 (C2): dado sensível nunca é gravado, venha de onde vier (defesa além do compositor).
  const note = typeof value.note === "string" ? value.note : "";
  if (note && SENSITIVE_MEMORY.test(note)) {
    return { version: "nino_memory_writer.v1", fact: null, dropped_financial_fields: sanitized.dropped, skipped: "sensitive" };
  }
  // Inferido conta observações: só aparece no perfil depois de INFERRED_MIN_OBSERVATIONS (o que a pessoa disse entra direto).
  if ((record.source ?? "inferred") === "inferred") {
    const { data: existing } = await sb.from("agent_memory")
      .select("value").eq("user_id", record.user_id).eq("kind", record.kind).eq("key", normalizeKey(record.key)).maybeSingle();
    const previous = Number(((existing as { value?: Record<string, unknown> } | null)?.value ?? {}).observations ?? 0);
    value.observations = (Number.isFinite(previous) ? previous : 0) + 1;
  }
  const fact = await remember(sb, { ...record, value });
  return {
    version: "nino_memory_writer.v1",
    fact,
    dropped_financial_fields: sanitized.dropped,
  };
}
