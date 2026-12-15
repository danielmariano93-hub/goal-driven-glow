import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_FUNCTION_REGION, functionRegionFromEnv, functionRegionHeaders, regionOfUrl, withFunctionRegion,
} from "../../supabase/functions/_shared/messaging/functionRegion";
import { compareWebhookIdentity, REQUIRED_WEBHOOK_EVENTS } from "../../supabase/functions/_shared/messaging/webhookIdentity";
import { decideSelfHeal } from "../../supabase/functions/_shared/messaging/webhookSelfHeal";
import { isDegraded, isProviderFailure, usedBackupModel } from "../../scripts/synthetic/governor.mjs";
import { executeConversation } from "../../scripts/synthetic/plan.mjs";

// Medição de 15/12/2026: o webhook do WhatsApp rodava nos EUA (a WAHA chama de lá) e o banco fica em São Paulo.
// Cada consulta custava 130–470 ms e um turno faz dezenas delas em sequência: ~20 s de espera para a pessoa,
// dos quais só ~2 s eram da IA.

const BASE = "https://proj.supabase.co/functions/v1/whatsapp-webhook";

describe("região das funções do WhatsApp", () => {
  it("padrão é São Paulo, a região do banco", () => {
    expect(DEFAULT_FUNCTION_REGION).toBe("sa-east-1");
    expect(functionRegionFromEnv(undefined)).toBe("sa-east-1");
    expect(functionRegionFromEnv("")).toBe("sa-east-1");
  });
  it("aceita outra região válida e permite voltar ao automático", () => {
    expect(functionRegionFromEnv("us-east-1")).toBe("us-east-1");
    expect(functionRegionFromEnv("auto")).toBeNull();
    expect(functionRegionFromEnv("off")).toBeNull();
    expect(functionRegionFromEnv("lixo;drop")).toBe("sa-east-1");
  });
  it("fixa a região na URL sem perder o token e sem duplicar o parâmetro", () => {
    const url = withFunctionRegion(BASE, "sa-east-1");
    expect(regionOfUrl(url)).toBe("sa-east-1");
    expect(new URL(url).pathname).toBe("/functions/v1/whatsapp-webhook");
    const again = withFunctionRegion(`${url}&t=abc`, "sa-east-1");
    expect(new URL(again).searchParams.getAll("forceFunctionRegion")).toEqual(["sa-east-1"]);
    expect(new URL(again).searchParams.get("t")).toBe("abc");
    expect(withFunctionRegion(BASE, null)).toBe(BASE);
  });
  it("chamadas função→função mandam o header x-region", () => {
    expect(functionRegionHeaders("sa-east-1")).toEqual({ "x-region": "sa-east-1" });
    expect(functionRegionHeaders(null)).toEqual({});
  });
});

describe("webhook registrado na WAHA precisa estar na região do banco", () => {
  const expected = withFunctionRegion(BASE, "sa-east-1");
  const hook = (url: string) => ({ url, events: [...REQUIRED_WEBHOOK_EVENTS], customHeaders: [{ name: "X-Webhook-Secret", value: "s" }] });

  it("webhook antigo, sem região, é divergente e o autorreparo age", () => {
    const id = compareWebhookIdentity(hook(`${BASE}?t=s`), expected, "s");
    expect(id).toMatchObject({ routeValid: true, authValid: true, eventsValid: true, regionValid: false });
    const decision = decideSelfHeal({
      configured: true, authOk: true, sessionExists: true, sessionStatus: "WORKING",
      webhookCode: "webhook_mismatch", lastRepairAt: null,
    });
    expect(decision.shouldRepair).toBe(true);
  });
  it("webhook com a região e o token fica ok", () => {
    const id = compareWebhookIdentity(hook(`${expected}&t=s`), expected, "s");
    expect(id).toEqual({ routeValid: true, authValid: true, eventsValid: true, regionValid: true });
  });
  it("sem região esperada (modo automático) nada muda", () => {
    expect(compareWebhookIdentity(hook(`${BASE}?t=s`), BASE, "s").regionValid).toBe(true);
  });
  it("o código usa a URL fixada no cadastro, no autorreparo e no disparo do envio", () => {
    const session = readFileSync("supabase/functions/whatsapp-session/index.ts", "utf8");
    const watchdog = readFileSync("supabase/functions/whatsapp-ack-watchdog/index.ts", "utf8");
    const webhook = readFileSync("supabase/functions/whatsapp-webhook/index.ts", "utf8");
    const waha = readFileSync("supabase/functions/_shared/messaging/waha.ts", "utf8");
    expect(session).toMatch(/withFunctionRegion\(\s*`\$\{SUPABASE_URL\}\/functions\/v1\/whatsapp-webhook`/);
    expect(watchdog).toMatch(/expectedWebhookUrl = withFunctionRegion\(/);
    expect(webhook).toMatch(/functions\/v1\/whatsapp-send[\s\S]{0,400}functionRegionHeaders\(/);
    expect(waha).toMatch(/id\.regionValid \? "ok" : "webhook_mismatch"/);
  });
});

describe("bateria sintética: lentidão e degradação medidas do jeito certo", () => {
  it("modelo reserva não é falha do provedor", () => {
    const backup = { run: { model: "v3-fallback:qwen->qwen" }, reply: "Você gastou R$ 10." };
    expect(usedBackupModel(backup)).toBe(true);
    expect(isProviderFailure(backup)).toBe(false);
    expect(isDegraded(backup)).toBe(true); // compatibilidade: segue contando como "não foi o caminho principal"
    expect(isProviderFailure({ status: 429 })).toBe(true);
    expect(isProviderFailure({ reply: "Não consegui processar isso com segurança agora." })).toBe(true);
    expect(isProviderFailure({ run: { model: "deterministic:provider_recover" } })).toBe(true);
  });

  afterEach(() => vi.useRealTimers());

  it("latency_ms conta só o tempo do Nino; paráfrase, abertura e limpeza ficam de fora", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-06T12:00:00Z"));
    const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const turns: string[] = [];
    const io = {
      newConversation: async () => { advance(5_000); return { conversation_id: "c1", since: "x" }; },
      paraphrase: async (t: string) => { advance(7_000); return t; },
      turn: async (_p: string, _c: unknown, text: string) => {
        turns.push(text); advance(1_500);
        return { reply: "Anotei R$ 12,00 em Alimentação. Confirma?", run: { model: "v3-fallback:qwen", tokens_in: 10, tokens_out: 5 } };
      },
      txs: async () => [],
      cleanup: async () => { advance(4_000); },
    };
    let waited = 0;
    const gov = { acquire: async () => { advance(20_000); waited++; }, release: () => {} };
    const r = (await executeConversation({
      desc: { scenario_id: "R10", persona_id: "clt_estavel", style: "neutro", rep: 1 },
      ref: new Date("2026-11-06T12:00:00Z"), io, gov,
    })) as { latency_ms: number; wall_ms: number; backup: number; degraded: number; layers: Record<string, string> };
    expect(turns.length).toBeGreaterThan(0);
    expect(r.latency_ms).toBe(1_500 * turns.length);
    expect(r.wall_ms).toBeGreaterThan(r.latency_ms + 20_000 * waited);
    expect(r.backup).toBe(turns.length);
    expect(r.degraded).toBe(0);
    expect(r.layers.ia).toBe("reserva");
    expect(r.layers.provedor).toBeUndefined();
  });
});
