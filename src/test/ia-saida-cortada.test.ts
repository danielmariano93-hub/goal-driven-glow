// Investigação de 16/12/2026: ~4% das conversas sintéticas falharam porque a resposta da
// IA chegou cortada ("json_truncated") nas duas tentativas. Estes testes cobrem:
// 1) o registro de ONDE a resposta foi cortada (só nomes de campos, nunca texto);
// 2) o teste controlado do modo de pensamento do Qwen 3.8, ligado só por variável de ambiente.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callStructuredFunction, groqQwen38ReasoningEffort } from "../../supabase/functions/_shared/ai-structured.ts";
import { diagnoseStructuredFailure, truncationPoint } from "../../supabase/functions/_shared/ai-schema-diagnosis.ts";
import type { AiProviderConfig } from "../../supabase/functions/_shared/ai-runtime.ts";

describe("ponto do corte numa resposta JSON incompleta", () => {
  it.each([
    ['{"versi', "$:key"],
    ['{"version":"nino_tu', "version:str"],
    ['{"version":"nino_turn_spec.v3","kind":"task","tasks":[{"kind":"financial_query","financial":{"metric":"ex', "tasks[0].financial.metric:str"],
    ['{"version":"v","tasks":[{"kind":"a"},{"kind":"b","goal":null', "tasks[1].goal"],
    ['{"version":"v","canonical_request":"quanto gastei com \\"mercado\\" e', "canonical_request:str"],
    ['{"a":[1,2,', "a[2]"],
  ])("%s → %s", (text, expected) => {
    expect(truncationPoint(text)).toBe(expected);
  });

  it("nunca copia texto da pessoa, só nomes de campos", () => {
    const point = truncationPoint('{"canonical_request":"meu cpf 123.456.789-00 e o salário de R$ 9.000');
    expect(point).toBe("canonical_request:str");
  });

  it("entra no diagnóstico do erro do provedor", () => {
    const body = JSON.stringify({ error: { message: "json_validate_failed", failed_generation: '{"version":"nino_tu' } });
    expect(diagnoseStructuredFailure({ type: "object" }, body)).toBe("json_truncated:len=19:at=version:str");
  });
});

const groq: AiProviderConfig = {
  provider: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  apiKey: "test-key",
  headers: { Authorization: "Bearer test-key" },
  modelOverride: null,
} as any;

function okResponse() {
  return new Response(JSON.stringify({
    choices: [{ message: { content: '{"ok":true}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const envWith = (vars: Record<string, string>) => ({ env: { get: (k: string) => vars[k] } });

describe("modo de pensamento do Qwen 3.8: experimento só nos usuários sintéticos", () => {
  it("sem variável, os sintéticos usam 'none' e clientes reais não mudam", () => {
    vi.stubGlobal("Deno", envWith({}));
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "simulator")).toBe("none");
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "whatsapp")).toBeNull();
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "app")).toBeNull();
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", null)).toBeNull();
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.6-27b", "simulator")).toBeNull();
    expect(groqQwen38ReasoningEffort("openai", "qwen/qwen3.8-27b", "simulator")).toBeNull();
  });

  it("a variável troca o valor nos sintéticos ('default' desliga o experimento)", () => {
    vi.stubGlobal("Deno", envWith({ NINO_QWEN38_REASONING_EFFORT: " Default " }));
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "simulator")).toBe("default");
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "whatsapp")).toBeNull();
  });

  it("clientes reais só entram com valor e escopo 'all' definidos", () => {
    vi.stubGlobal("Deno", envWith({ NINO_QWEN38_REASONING_EFFORT_SCOPE: "all" }));
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "whatsapp")).toBeNull();
    vi.stubGlobal("Deno", envWith({ NINO_QWEN38_REASONING_EFFORT: "none", NINO_QWEN38_REASONING_EFFORT_SCOPE: "all" }));
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "whatsapp")).toBe("none");
  });

  it("valor desconhecido volta ao padrão do experimento", () => {
    vi.stubGlobal("Deno", envWith({ NINO_QWEN38_REASONING_EFFORT: "turbo" }));
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "simulator")).toBe("none");
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b", "whatsapp")).toBeNull();
  });

  it("a chamada leva reasoning_effort só no canal de teste", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => okResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("Deno", envWith({}));
    const call = (channel: string) => callStructuredFunction({
      provider: groq, model: "qwen/qwen3.8-27b", system: "s", user: "u",
      tool: { name: "emit_test", strict: true, parameters: { type: "object" } },
      max_attempts: 1, disable_failover: true, channel,
    });
    const sent = (i: number) => JSON.parse(fetchMock.mock.calls[i][1].body).reasoning_effort;
    await call("simulator");
    expect(sent(0)).toBe("none");
    await call("whatsapp");
    expect(sent(1)).toBeUndefined();
  });

  it("o canal da conversa chega até a chamada da IA", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (f: string) => readFileSync(`supabase/functions/_shared/${f}`, "utf8");
    expect(read("agent/core/AgentCoreV2.ts").match(/channel: input\.channel,\n\s*\}\) as any/g)?.length).toBe(1);
    expect(read("agent/core/AgentCoreV2.ts")).toMatch(/channel: input\.channel,\n\s*\} as any\) as Promise<any>/);
    expect(read("agent/core/ConversationAuthority.ts")).toMatch(/channel: input\.channel \?\? null/);
    expect(read("agent/v3/SemanticAuthorityV3.ts")).toMatch(/channel: input\.channel \?\? null/);
    expect(read("agent/v3/SemanticInterpreterV3.ts")).toMatch(/channel: input\.channel \?\? null/);
  });
});

describe("experimento de 17/12: Qwen 3.8 sem pensamento como principal só nos sintéticos", () => {
  const prod = { NINO_SEMANTIC_PRIMARY_MODEL: "qwen/qwen3.6-27b", NINO_SEMANTIC_REVIEW_MODEL: "qwen/qwen3.8-27b" };

  it("sintéticos trocam a ordem; clientes reais não mudam", async () => {
    const { semanticModelsFor } = await import("../../supabase/functions/_shared/agent/v3/SemanticAuthorityV3.ts");
    vi.stubGlobal("Deno", envWith(prod));
    expect(semanticModelsFor("simulator", null)).toEqual({ primary: "qwen/qwen3.8-27b", review: "qwen/qwen3.6-27b" });
    expect(semanticModelsFor("whatsapp", null)).toEqual({ primary: "qwen/qwen3.6-27b", review: "qwen/qwen3.8-27b" });
    expect(semanticModelsFor("app", null)).toEqual({ primary: "qwen/qwen3.6-27b", review: "qwen/qwen3.8-27b" });
    expect(semanticModelsFor(null, null)).toEqual({ primary: "qwen/qwen3.6-27b", review: "qwen/qwen3.8-27b" });
  });

  it("modelo explícito, chave desligada ou revisor diferente não trocam", async () => {
    const { semanticModelsFor } = await import("../../supabase/functions/_shared/agent/v3/SemanticAuthorityV3.ts");
    vi.stubGlobal("Deno", envWith(prod));
    expect(semanticModelsFor("simulator", "qwen/qwen3.6-27b").primary).toBe("qwen/qwen3.6-27b");
    vi.stubGlobal("Deno", envWith({ ...prod, NINO_SEMANTIC_SYNTHETIC_SWAP: "false" }));
    expect(semanticModelsFor("simulator", null).primary).toBe("qwen/qwen3.6-27b");
    vi.stubGlobal("Deno", envWith({ ...prod, NINO_SEMANTIC_REVIEW_MODEL: "openai/gpt-oss-120b" }));
    expect(semanticModelsFor("simulator", null).primary).toBe("qwen/qwen3.6-27b");
  });

  it("a leitura usa a ordem do canal", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticAuthorityV3.ts", "utf8");
    expect(src).toContain("semanticModelsFor(input.channel, input.deep_model)");
  });
});
