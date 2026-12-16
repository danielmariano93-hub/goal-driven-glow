import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callStructuredFunction } from "../../supabase/functions/_shared/ai-structured.ts";
import { diagnoseStructuredFailure, schemaIssues } from "../../supabase/functions/_shared/ai-schema-diagnosis.ts";
import type { AiProviderConfig } from "../../supabase/functions/_shared/ai-runtime.ts";

// 16/12/2026: "Nino, me diga também como está minhas metas" — as duas leituras da IA foram recusadas
// pelo provedor (json_validate_failed). O Nino guardava só "gateway_400" e marcava o turno como sucesso.

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "read"],
  properties: {
    kind: { type: "string", enum: ["read", "conversation"] },
    read: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["metric", "limit"],
          properties: {
            metric: { type: "string", enum: ["goal_progress", "expense_amount"] },
            limit: { type: ["integer", "null"], minimum: 1 },
          },
        },
      ],
    },
    tags: { type: "array", maxItems: 2, items: { type: "string" } },
  },
};

const failedBody = (generation: string) => JSON.stringify({
  error: {
    type: "invalid_request_error",
    code: "json_validate_failed",
    message: "Failed to generate JSON. Please adjust your prompt. See 'failed_generation' for more details.",
    failed_generation: generation,
  },
});

describe("diagnóstico da saída recusada pela IA", () => {
  it("aponta o campo com valor fora da lista, sem copiar texto livre", () => {
    const diag = diagnoseStructuredFailure(schema, failedBody(JSON.stringify({
      kind: "read", read: { metric: "goals_overview", limit: null },
    })));
    expect(diag).toBe("enum:read.metric=goals_overview");
  });

  it("troca por <texto> um valor que pode ser a fala da pessoa", () => {
    const diag = diagnoseStructuredFailure(schema, failedBody(JSON.stringify({
      kind: "Nino, me diga também como está minhas metas", read: null,
    })));
    expect(diag).toBe("enum:kind=<texto>");
    expect(diag).not.toContain("metas");
  });

  it("lista campo faltando, campo a mais e tipo errado", () => {
    const issues = schemaIssues(schema, { kind: "read", read: { metric: "goal_progress", limit: "3" }, extra: 1 });
    expect(issues).toEqual(expect.arrayContaining(["extra:extra"]));
    const diag = diagnoseStructuredFailure(schema, failedBody(JSON.stringify({ kind: "conversation" })));
    expect(diag).toBe("required:read");
    const typed = diagnoseStructuredFailure(schema, failedBody(JSON.stringify({ kind: "read", read: null, tags: [1] })));
    expect(typed).toBe("type:tags[0]:string<-integer");
  });

  it("anyOf aceita qualquer ramo válido e mostra o ramo mais próximo quando nenhum serve", () => {
    expect(schemaIssues(schema, { kind: "read", read: null })).toEqual([]);
    expect(schemaIssues(schema, { kind: "read", read: { metric: "goal_progress", limit: 0 } })).toEqual(["minimum:read.limit"]);
  });

  it("reconhece JSON cortado ou que não é JSON, com o tamanho e o ponto do corte", () => {
    expect(diagnoseStructuredFailure(schema, failedBody('{"kind":"read","read":{"metric":"goal'))).toBe("json_truncated:len=37:at=read.metric:str");
    expect(diagnoseStructuredFailure(schema, failedBody("Claro! Aqui está"))).toBe("json_not_json:len=16");
  });

  it("sem a saída gerada na resposta de erro, não inventa diagnóstico", () => {
    expect(diagnoseStructuredFailure(schema, JSON.stringify({ error: { message: "bad request" } }))).toBeNull();
    expect(diagnoseStructuredFailure(schema, "not json")).toBeNull();
  });
});

const groq: AiProviderConfig = {
  provider: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  apiKey: "test-key",
  headers: { Authorization: "Bearer test-key" },
  modelOverride: "qwen/qwen3.6-27b",
};

afterEach(() => vi.unstubAllGlobals());

describe("chamada estruturada recusada pelo provedor", () => {
  it("devolve o diagnóstico junto do código de erro", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(failedBody(JSON.stringify({
      kind: "read", read: { metric: "goals_overview", limit: null },
    })), { status: 400 })));
    const result = await callStructuredFunction({
      provider: groq, model: "qwen/qwen3.6-27b", system: "s", user: "u",
      tool: { name: "emit_test", strict: true, parameters: schema },
      max_attempts: 1, disable_failover: true,
    });
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe("structured_call_gateway_400");
    expect(result.schema_diagnosis).toBe("enum:read.metric=goals_overview");
  });
});

describe("turno que termina no 'não consegui processar' conta como falha", () => {
  const core = readFileSync("supabase/functions/_shared/agent/core/AgentCoreV2.ts", "utf8");
  const authority = readFileSync("supabase/functions/_shared/agent/core/ConversationAuthority.ts", "utf8");
  const interpreter = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");

  it("a resposta técnica vem de uma constante única", () => {
    expect(authority).toContain("direct_reply: TECHNICAL_FALLBACK_REPLY");
  });

  it("o registro do turno recebe o motivo quando a resposta é a técnica e nada a recuperou", () => {
    expect(core).toContain("brain.contract?.direct_reply === TECHNICAL_FALLBACK_REPLY");
    expect(core).toContain("error: merged.error ?? semanticTechnicalFailure");
    expect(core).toMatch(/!narrowContract && !semanticProviderRecovery/);
  });

  it("o interpretador leva o diagnóstico para o motivo e para o log", () => {
    expect(interpreter).toContain("schema: structured.schema_diagnosis ?? null");
    expect(interpreter).toContain("[schema=${structured.schema_diagnosis.slice(0, 110)}]");
  });
});
