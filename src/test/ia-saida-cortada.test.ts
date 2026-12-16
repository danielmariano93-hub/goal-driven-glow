// Investigação de 16/12/2026: ~4% das conversas sintéticas falharam porque a resposta da
// IA chegou cortada ("json_truncated") nas duas tentativas. Estes testes cobrem:
// 1) o registro de ONDE a resposta foi cortada (só nomes de campos, nunca texto);
// 2) o teste controlado do modo de pensamento do Qwen 3.8, ligado só por variável de ambiente.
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

describe("modo de pensamento do Qwen 3.8 só muda com a variável ligada", () => {
  it("sem a variável, nada muda", () => {
    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b")).toBeNull();
  });

  it("com a variável, vale só para o Qwen 3.8 no Groq", () => {
    vi.stubGlobal("Deno", { env: { get: (k: string) => (k === "NINO_QWEN38_REASONING_EFFORT" ? " None " : undefined) } });
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b")).toBe("none");
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.6-27b")).toBeNull();
    expect(groqQwen38ReasoningEffort("openai", "qwen/qwen3.8-27b")).toBeNull();
  });

  it("valor desconhecido é ignorado", () => {
    vi.stubGlobal("Deno", { env: { get: () => "turbo" } });
    expect(groqQwen38ReasoningEffort("groq", "qwen/qwen3.8-27b")).toBeNull();
  });

  it("a chamada leva reasoning_effort só quando a variável está ligada", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const call = () => callStructuredFunction({
      provider: groq, model: "qwen/qwen3.8-27b", system: "s", user: "u",
      tool: { name: "emit_test", strict: true, parameters: { type: "object" } },
      max_attempts: 1, disable_failover: true,
    });

    vi.stubGlobal("Deno", { env: { get: () => undefined } });
    await call();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning_effort).toBeUndefined();

    vi.stubGlobal("Deno", { env: { get: () => "none" } });
    await call();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).reasoning_effort).toBe("none");
  });
});
