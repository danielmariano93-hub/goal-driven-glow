// Outbound worker. Uses claim_outbound_batch (SKIP LOCKED) with lease-only
// semantics: rows go queued → processing, then only after the provider
// accepts do we call mark_outbound_sent. If the send fails, we requeue
// with exponential backoff. Expired leases are recovered by the watchdog.
import { isWhatsappBlocked } from "./blocklist.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { corsHeaders, json } from "../_shared/cors.ts";
import { httpContext } from "../_shared/http.ts";
import { getProvider, loadWahaConfig } from "../_shared/messaging/waha.ts";
import { writeJobHeartbeat } from "../_shared/heartbeats.ts";
import { recordWhatsappPipelineEvent } from "../_shared/messaging/pipelineTelemetry.ts";
import { safeEqual } from "../_shared/security/secrets.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

async function requireAdmin(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return { ok: false as const, status: 401 };
  const supabase = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? "", {
    global: { headers: { Authorization: auth } },
  });
  const { data: userRes } = await supabase.auth.getUser();
  if (!userRes.user) return { ok: false as const, status: 401 };
  const { data: adm } = await supabase.rpc("is_current_user_admin");
  if (adm !== true) return { ok: false as const, status: 403 };
  return { ok: true as const };
}

const RENDER_TIMEOUT_MS = 25_000;
// Aceita todos os nomes já usados pelo cron/vault: um nome faltando fazia o
// worker devolver 401 e a fila de WhatsApp nunca ser drenada.
const CRON_SECRET = Deno.env.get("INTERNAL_CRON_SECRET")
  ?? Deno.env.get("CRON_SECRET")
  ?? Deno.env.get("NOCONTROLE_CRON_SECRET")
  ?? "";

Deno.serve(async (req) => {
  const h = httpContext("whatsapp-send", req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const auth = req.headers.get("Authorization") ?? "";
  const isService = auth === `Bearer ${SERVICE_ROLE}`;
  const cronSecret = req.headers.get("x-cron-secret") ?? "";
  const isCron = !!CRON_SECRET && safeEqual(cronSecret, CRON_SECRET);
  if (!isService && !isCron) {
    const gate = await requireAdmin(req);
    if (!gate.ok) return h.fail(gate.status === 401 ? "unauthorized" : "forbidden", gate.status);
  }
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  await loadWahaConfig(sb);
  const provider = getProvider();
  if (!provider.configured) return h.fail("not_configured", 503);

  // Best-effort lease recovery on every tick
  await sb.rpc("recover_expired_outbound_leases");

  const { data: claimed, error } = await sb.rpc("claim_outbound_batch", { p_limit: 10 });
  if (error) return h.fail("internal", 500, { details: { reason: String(error.message).slice(0, 200) } });
  const allRows = (claimed as Array<{ id: string; to_phone: string; body: string; attempts: number }> | null) ?? [];

  // Lista de não-contato por WhatsApp: todo envio passa por aqui, então esta é a trava que cobre lembrete de rolê,
  // proativo e resposta à própria pessoa — e vale para número que se cadastra de novo. Compara só por dígitos.
  const { data: blockRows } = await sb.from("whatsapp_blocklist").select("phone_digits");
  const blocked = new Set<string>(((blockRows as Array<{ phone_digits: string }> | null) ?? []).map((r) => r.phone_digits));
  const rows: typeof allRows = [];
  // Bloqueio é decisão do dono, não falha de entrega: não conta como erro (nem no batimento do job, nem no
  // incidente "outbound_delivery_failed"), senão vira alarme crítico falso a cada mensagem para o número bloqueado.
  const suppressed: Array<{ id: string; ok: boolean; error?: string; skipped?: string }> = [];
  for (const m of allRows) {
    if (isWhatsappBlocked(m.to_phone, blocked)) {
      await sb.from("outbound_messages").update({
        status: "dead",
        last_error: "blocklist:whatsapp",
      }).eq("id", m.id);
      suppressed.push({ id: m.id, ok: true, skipped: "blocklist:whatsapp" });
    } else {
      rows.push(m);
    }
  }

  const results: Array<{ id: string; ok: boolean; error?: string; skipped?: string }> = [...suppressed];
  let mediaFailures = 0;
  for (const m of rows) {
    let isSummaryPdf = false;
    try {
      // Verifica se a linha carrega artefato para envio como imagem
      const { data: extra } = await sb.from("outbound_messages")
        .select("artifact_id,media_url,media_mime,user_id,inbound_message_id,metadata").eq("id", m.id).maybeSingle();
      let providerId: string | null = null;
      let mediaUrl: string | null = extra?.media_url ?? null;
      // Texto de fallback vindo do artefato (números do motor, nunca recalculado)
      let artifactFallbackText: string | null = null;
      // Nota: schema atual restringe media_status a
      // ('pending','sent','failed','fallback_text'). Não adicionamos
      // 'failed_fallback_text' aqui — distinguimos via last_error + heartbeat.
      let mediaStatus: "none" | "sent" | "failed" | "fallback_text" = "none";
      let mediaError: string | null = null;

      if (extra?.artifact_id) {
        // AbortController + 1 retry: se o render travar >25s cai no fallback
        // textual em vez de congelar o worker inteiro.
        for (let attempt = 0; attempt < 2 && !mediaUrl; attempt++) {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), RENDER_TIMEOUT_MS);
          try {
            const rr = await fetch(`${SUPABASE_URL}/functions/v1/artifact-render`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_ROLE}` },
              body: JSON.stringify({ artifact_id: extra.artifact_id }),
              signal: ac.signal,
            });
            const j = await rr.json().catch(() => ({}));
            if (j?.ok) {
              if (!mediaUrl && j?.media_url) mediaUrl = j.media_url as string;
              if (typeof j?.fallback_text === "string" && j.fallback_text.trim()) {
                artifactFallbackText = j.fallback_text as string;
              }
              mediaError = null;
              break;
            } else {
              mediaError = `render_failed:${String(j?.error ?? "unknown").slice(0, 80)}`;
            }
          } catch (e) {
            const err = e as Error;
            mediaError = err.name === "AbortError"
              ? `render_timeout:${RENDER_TIMEOUT_MS}ms`
              : `render_exception:${String(err.message).slice(0, 80)}`;
          } finally {
            clearTimeout(timer);
          }
        }
      }

      // Corpo textual: quando há artefato, prefere o fallback_text determinístico
      // (mantém EXATAMENTE os números do motor) sobre o body do LLM.
      const textBody = artifactFallbackText ?? m.body;

      const meta = ((extra as any)?.metadata ?? {}) as Record<string, unknown>;
      isSummaryPdf = extra?.media_mime === "application/pdf" && typeof meta.storage_path === "string";
      if (isSummaryPdf) {
        // Resumo em PDF: link assinado curto gerado agora (o arquivo fica privado) e envio como documento.
        // Sem fallback em texto: o resumo não vai sem o PDF; a linha volta para a fila com espera crescente.
        if (!provider.sendFile) throw new Error("provider_without_send_file");
        const bucket = typeof meta.storage_bucket === "string" ? meta.storage_bucket : "financial-summaries";
        const signed = await sb.storage.from(bucket).createSignedUrl(String(meta.storage_path), 15 * 60);
        if (signed.error || !signed.data?.signedUrl) throw new Error(`summary_sign_failed:${String(signed.error?.message ?? "none").slice(0, 60)}`);
        const r = await provider.sendFile(m.to_phone, { url: signed.data.signedUrl, mimetype: "application/pdf", filename: typeof meta.filename === "string" ? meta.filename : "Nino-resumo.pdf" }, m.body);
        providerId = r.provider_message_id;
        await sb.from("outbound_messages").update({ media_status: "sent" }).eq("id", m.id);
      } else if (mediaUrl && provider.sendImage) {
        try {
          const r = await provider.sendImage(m.to_phone, mediaUrl, textBody);
          providerId = r.provider_message_id;
          mediaStatus = "sent";
        } catch (e) {
          mediaError = mediaError ?? `send_image_failed:${String((e as Error).message).slice(0, 80)}`;
          console.error("[whatsapp-send] media_send_failed", { id: m.id, artifact_id: extra?.artifact_id, err: mediaError });
          const r = await provider.sendText(m.to_phone, textBody);
          providerId = r.provider_message_id;
          mediaStatus = "fallback_text";
          mediaFailures += 1;
        }
      } else {
        const r = await provider.sendText(m.to_phone, textBody);
        providerId = r.provider_message_id;
        if (extra?.artifact_id) {
          // artefato existia mas não conseguimos render nem enviar como imagem
          mediaStatus = "fallback_text";
          mediaFailures += 1;
          console.error("[whatsapp-send] media_send_failed", { id: m.id, artifact_id: extra.artifact_id, err: mediaError ?? "no_media_url" });
        } else {
          mediaStatus = "none";
        }
      }

      const { error: markErr } = await sb.rpc("mark_outbound_sent", {
        p_id: m.id, p_provider_message_id: providerId ?? null,
      });
      if (markErr) throw new Error(markErr.message);
      await recordWhatsappPipelineEvent(sb, {
        stage: "provider_sent",
        user_id: (extra as any)?.user_id ?? null,
        inbound_message_id: (extra as any)?.inbound_message_id ?? null,
        outbound_message_id: m.id, provider_message_id: providerId,
      });
      if (extra?.artifact_id) {
        await sb.from("outbound_messages").update({
          media_status: mediaStatus,
          media_url: mediaUrl,
          last_error: mediaStatus === "fallback_text" ? (mediaError ?? "media_fallback") : null,
        }).eq("id", m.id);
        await sb.from("agent_artifacts").update({
          delivered_at: mediaStatus === "sent" ? new Date().toISOString() : null,
          delivery_status: mediaStatus === "sent" ? "delivered" : mediaStatus,
        }).eq("id", extra.artifact_id).then(() => {}, () => {});
        // Fecha o loop de observabilidade: agent_turn_events sai de
        // 'generated' → 'delivered'|'failed' conforme a entrega real.
        const turnStatus = mediaStatus === "sent" ? "delivered"
          : mediaStatus === "fallback_text" ? "failed" : null;
        if (turnStatus) {
          await sb.from("agent_turn_events")
            .update({ artifact_status: turnStatus })
            .eq("artifact_id", extra.artifact_id)
            .then(() => {}, () => {});
        }
      }
      results.push({ id: m.id, ok: true });
    } catch (e) {
      // claim_outbound_batch já incrementou attempts antes de retornar a linha.
      const attempts = Number(m.attempts);
      // Resumo em PDF: 3 tentativas com espera exponencial e variação aleatória (evita rajadas).
      const backoffMs = isSummaryPdf
        ? Math.min(60_000 * Math.pow(2, attempts), 30 * 60_000) * (0.8 + Math.random() * 0.4)
        : Math.min(60_000 * Math.pow(2, attempts), 30 * 60_000);
      const dead = isSummaryPdf ? attempts >= 3 : attempts >= 6;
      await sb.from("outbound_messages").update({
        status: dead ? "dead" : "queued",
        next_attempt_at: new Date(Date.now() + backoffMs).toISOString(),
        last_error: String((e as Error).message).slice(0, 200),
        claimed_at: null,
        lease_expires_at: null,
      }).eq("id", m.id);
      await recordWhatsappPipelineEvent(sb, {
        stage: "failed", ok: false, outbound_message_id: m.id,
        error_code: String((e as Error).message).slice(0, 120),
        metadata: { component: "whatsapp-send", dead },
      });
      results.push({ id: m.id, ok: false, error: String((e as Error).message) });
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  await writeJobHeartbeat({
    jobKey: "whatsapp-send",
    ok: failed === 0 && mediaFailures === 0,
    processed: results.length,
    failed: failed + mediaFailures,
    sb,
  });
  // partial_success explícito: falha de entrega NUNCA vira ok:true.
  const failedItems = results.filter((r) => !r.ok);
  return h.partial({ processed: results.length, results, media_failures: mediaFailures }, failedItems, {
    errorCode: "outbound_delivery_failed",
  });
});
