// Vigia operacional: a cada 5 minutos confere se o Nino está funcionando e avisa o admin quando algo cai.
// Canais: painel (sempre), push ntfy (independe do WhatsApp) e WhatsApp (só para falhas que não são do próprio WhatsApp).
// deno-lint-ignore-file no-explicit-any
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { corsHeaders } from "../_shared/cors.ts";
import { httpContext } from "../_shared/http.ts";
import { writeJobHeartbeat } from "../_shared/heartbeats.ts";
import { getWahaAccess, loadWahaConfig } from "../_shared/messaging/waha.ts";
import { safeEqual } from "../_shared/security/secrets.ts";
import { opsNoticeRows } from "../_shared/messaging/opsAppNotice.ts";
import { wahaCheckHours } from "../_shared/messaging/opsWahaCheck.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const INTERNAL_SECRET = Deno.env.get("INTERNAL_CRON_SECRET") ?? Deno.env.get("CRON_SECRET") ?? "";

type Active = { key: string; severity: "critical" | "warning"; title: string; detail: string };
type Notify = { id: string; kind: "new" | "reminder" | "recovered"; key: string; severity: string; title: string; detail: string; since?: string };

/** O servidor do WAHA responde e a sessão do WhatsApp está conectada? */
async function checkWaha(sb: any): Promise<Active[]> {
  await loadWahaConfig(sb);
  const { api_url, api_key, session } = getWahaAccess();
  if (!api_url || !api_key) return [];
  try {
    const res = await fetch(`${api_url.replace(/\/$/, "")}/api/sessions/${encodeURIComponent(session)}`, {
      headers: { "X-Api-Key": api_key }, signal: AbortSignal.timeout(8_000),
    });
    if (res.status === 401 || res.status === 403) {
      return [{ key: "waha_auth", severity: "critical", title: "O WAHA recusou a chave de acesso do Nino", detail: `Resposta ${res.status}. A chave guardada no cofre pode estar desatualizada.` }];
    }
    if (!res.ok) {
      return [{ key: "waha_unreachable", severity: "critical", title: "O servidor do WhatsApp (WAHA) está com erro", detail: `Resposta ${res.status} em ${new URL(api_url).host}.` }];
    }
    const body = await res.json().catch(() => ({}));
    const status = String(body?.status ?? "").toUpperCase();
    if (status && status !== "WORKING") {
      return [{ key: "waha_session_down", severity: "critical", title: "A sessão do WhatsApp não está conectada", detail: `Estado atual: ${status}. Pode ser preciso ler o QR code de novo.` }];
    }
    return [];
  } catch (e) {
    const host = (() => { try { return new URL(api_url).host; } catch { return "WAHA"; } })();
    return [{ key: "waha_unreachable", severity: "critical", title: "O servidor do WhatsApp (WAHA) não responde", detail: `Não foi possível conectar em ${host}: ${String((e as Error)?.message ?? e).slice(0, 100)}. Pode ser domínio, DNS ou servidor fora do ar.` }];
  }
}

function messageFor(n: Notify): { title: string; body: string } {
  const icon = n.kind === "recovered" ? "✅" : n.severity === "critical" ? "🚨" : "⚠️";
  const prefix = n.kind === "recovered" ? "Resolvido: " : n.kind === "reminder" ? "Ainda ativo: " : "";
  const since = n.since ? ` (desde ${new Date(n.since).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })})` : "";
  return { title: `${icon} Nino: ${prefix}${n.title}`, body: `${n.detail}${since}`.trim() };
}

async function sendNtfy(topic: string, n: Notify): Promise<boolean> {
  const m = messageFor(n);
  try {
    const res = await fetch("https://ntfy.sh/", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({ topic, title: m.title, message: m.body || m.title, priority: n.kind === "recovered" ? 3 : n.severity === "critical" ? 5 : 4, tags: [n.kind === "recovered" ? "white_check_mark" : "rotating_light"] }),
    });
    return res.ok;
  } catch { return false; }
}


/** Cria a notificação no app para os admins ativos. Devolve true se ao menos uma ficou registrada (ou já existia). */
async function notifyAdminsInApp(sb: any, n: Notify): Promise<boolean> {
  try {
    const { data: admins } = await sb.from("platform_admins").select("user_id").eq("active", true);
    const ids = ((admins as Array<{ user_id: string }>) ?? []).map((a) => a.user_id);
    if (!ids.length) return false;
    const rows = opsNoticeRows(ids, n, messageFor(n), Date.now());
    const { error } = await sb.from("notifications").upsert(rows, { onConflict: "user_id,dedup_key", ignoreDuplicates: true });
    if (error) { console.warn("ops-alerts in-app", String(error.message).slice(0, 160)); return false; }
    return true;
  } catch (e) {
    console.warn("ops-alerts in-app", String((e as Error)?.message ?? e).slice(0, 160));
    return false;
  }
}

const MAX_EVENT_LINES = 12;

/** Eventos do painel (novos cadastros, exclusões, lista de espera, feedback…) numa única mensagem para o admin. */
async function notifyEvents(sb: any): Promise<number> {
  const { data, error } = await sb.rpc("ops_events_collect");
  if (error) { console.error("ops-events-collect", String(error.message).slice(0, 160)); return 0; }
  const res = data as { enabled?: boolean; lines?: { type: string; text: string }[]; until?: string; admin_phone?: string | null; notify_whatsapp?: boolean; ntfy_topic?: string | null };
  const lines = res?.lines ?? [];
  if (!res?.enabled || !lines.length) {
    if (res?.enabled && res.until) await sb.rpc("ops_events_ack", { _until: res.until });
    return 0;
  }
  const shown = lines.slice(0, MAX_EVENT_LINES).map((l) => l.text);
  if (lines.length > MAX_EVENT_LINES) shown.push(`… e mais ${lines.length - MAX_EVENT_LINES} evento(s)`);
  const body = `📣 Nino · painel admin\n${shown.join("\n")}`;

  let delivered = false;
  if (res.ntfy_topic) {
    try {
      const r = await fetch("https://ntfy.sh/", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ topic: res.ntfy_topic, title: "Nino · painel admin", message: shown.join("\n"), priority: 3, tags: ["bell"] }),
      });
      delivered = r.ok || delivered;
    } catch { /* tenta os demais canais */ }
  }
  if (res.notify_whatsapp && res.admin_phone) {
    const { error: insErr } = await sb.from("outbound_messages").insert({ to_phone: res.admin_phone, body, kind: "system" });
    delivered = !insErr || delivered;
  }
  const externalConfigured = Boolean(res.ntfy_topic) || Boolean(res.notify_whatsapp && res.admin_phone);
  // Sem canal externo, os eventos ficam só no painel; com canal, a marca d'água só avança se algum entregou.
  if (!externalConfigured || delivered) {
    await sb.rpc("ops_events_ack", { _until: res.until });
    return delivered ? lines.length : 0;
  }
  return 0;
}

Deno.serve(async (req) => {
  const h = httpContext("ops-alerts-tick", req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const auth = req.headers.get("Authorization") ?? "";
  const provided = req.headers.get("x-internal-secret") ?? req.headers.get("x-cron-secret") ?? "";
  const authorized = auth === `Bearer ${SERVICE_ROLE}` || (INTERNAL_SECRET.length > 0 && safeEqual(provided, INTERNAL_SECRET));
  if (!authorized) return h.fail("unauthorized", 401);

  const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const { data: fromDb, error: evalErr } = await sb.rpc("ops_alerts_evaluate");
    if (evalErr) throw new Error(`evaluate:${evalErr.message}`);
    // Saúde das features (resultado, não infraestrutura): entra no mesmo fluxo de popup, WhatsApp e ntfy.
    // Falha aqui nunca derruba os alertas de infraestrutura.
    let featureAlerts: Active[] = [];
    try {
      const { data: fh, error: fhErr } = await sb.rpc("ops_feature_health_alerts");
      if (fhErr) console.warn("ops-feature-health", String(fhErr.message).slice(0, 160));
      else featureAlerts = (fh as Active[]) ?? [];
    } catch (e) { console.warn("ops-feature-health", String((e as Error)?.message ?? e).slice(0, 160)); }
    // A checagem de rede do WhatsApp roda no intervalo configurado em horas; 0 (o padrão desde 21/12) = a cada ciclo de 5 min,
    // porque a queda de 16/12 só apareceu 5 h depois com o intervalo de 12 h. Com aviso do WhatsApp aberto, roda sempre a cada
    // ciclo para perceber a volta rápido. As checagens de banco acima são baratas e seguem a cada ciclo.
    let wahaAlerts: Active[] = [];
    try {
      const { data: st } = await sb.rpc("ops_waha_check_state");
      const state = (st ?? {}) as { hours?: number; last_check_at?: string | null; open?: boolean };
      const hours = wahaCheckHours(state.hours);
      const last = state.last_check_at ? Date.parse(state.last_check_at) : 0;
      const due = hours === 0 || Boolean(state.open) || !last || Date.now() - last >= hours * 3_600_000;
      if (due) {
        wahaAlerts = await checkWaha(sb);
        await sb.rpc("ops_waha_check_mark");
      }
    } catch (e) {
      console.warn("ops-waha-check", String((e as Error)?.message ?? e).slice(0, 160));
      wahaAlerts = await checkWaha(sb);
    }
    const active: Active[] = [...((fromDb as Active[]) ?? []), ...featureAlerts, ...wahaAlerts];

    const { data: synced, error: syncErr } = await sb.rpc("ops_alerts_sync", { _active: active });
    if (syncErr) throw new Error(`sync:${syncErr.message}`);
    const notify: Notify[] = (synced as any)?.notify ?? [];
    const settings = (synced as any)?.settings ?? {};
    const adminPhone: string | null = (synced as any)?.admin_phone ?? null;

    let sent = 0;
    if (settings.enabled !== false) {
      for (const n of notify) {
        const externalConfigured = Boolean(settings.ntfy_topic) || Boolean(settings.notify_whatsapp && adminPhone);
        let delivered = false;
        // Canal que não depende de nada externo (nem do WhatsApp): notificação dentro do app para cada admin ativo.
        delivered = (await notifyAdminsInApp(sb, n)) || delivered;
        if (settings.ntfy_topic) delivered = (await sendNtfy(String(settings.ntfy_topic), n)) || delivered;
        // WhatsApp só serve de canal quando a falha não é do próprio WhatsApp.
        const whatsappIsTheProblem = /^(whatsapp|waha|inbound)/.test(n.key) || n.key.startsWith("cron_whatsapp");
        if (settings.notify_whatsapp && adminPhone && !whatsappIsTheProblem) {
          const m = messageFor(n);
          const { error } = await sb.from("outbound_messages").insert({ to_phone: adminPhone, body: `${m.title}\n${m.body}`, kind: "system" });
          delivered = !error || delivered;
        }
        // Sem canal externo configurado, o aviso fica só no painel; com canal, só marca como avisado se algum entregou.
        if (!externalConfigured || delivered) {
          await sb.rpc("ops_alerts_ack", { _id: n.id, _kind: n.kind });
          if (delivered) sent++;
        }
      }
    }
    const eventsSent = await notifyEvents(sb);
    await writeJobHeartbeat({ jobKey: "ops-alerts-tick", ok: true, processed: notify.length + eventsSent, failed: 0 }).catch(() => {});
    return h.ok({ ok: true, active: active.map((a) => a.key), notified: sent, events: eventsSent });
  } catch (e) {
    await writeJobHeartbeat({ jobKey: "ops-alerts-tick", ok: false, processed: 0, failed: 1 }).catch(() => {});
    console.error("ops-alerts-tick", String((e as Error)?.message ?? e).slice(0, 200));
    return h.fail("ops_alerts_failed", 500);
  }
});
