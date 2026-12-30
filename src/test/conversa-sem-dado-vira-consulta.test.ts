import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  interpretWithSingleSemanticAuthorityV3,
  isGroundedReadOnly,
} from "../../supabase/functions/_shared/agent/v3/SemanticAuthorityV3";

// 30/12/2026, bateria A02: "meu salário já caiu" (sem "?") virou conversa: "Que bom que o salário já
// entrou", sem olhar os dados. A segunda leitura, que já roda em paralelo, achou a consulta.

const provider = {
  provider: "groq" as const,
  baseUrl: "https://groq.invalid/openai/v1",
  apiKey: "test-key",
  headers: { Authorization: "Bearer test-key" },
  modelOverride: null as unknown as string,
};

const PRIMARY = "qwen/qwen3.6-27b";
const REVIEW = "qwen/qwen3.8-27b";

function structured(obj: unknown) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(obj) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200, headers: { "Content-Type": "application/json" } });
}

const chat = (reply: string) => ({
  version: "nino_turn_spec.v3", kind: "conversation", act: "conversational", canonical_request: "Conversa.",
  inherit_topic: false, references: [], tasks: [], direct_reply: reply, clarification_question: null,
});

const salaryRead = {
  version: "nino_turn_spec.v3", kind: "task", act: "new_request", canonical_request: "Conferir se o salário entrou neste mês.",
  inherit_topic: false, references: [],
  tasks: [{
    kind: "financial_query",
    financial: { metric: "income_amount", operation: "value", group_by: [], filters: [], periods: [], limit: null, comparison: null, unavailable_dimension: null, combine: null },
    goal: null, advisory: null, write: null,
  }],
  direct_reply: null, clarification_question: null,
};

const write = {
  version: "nino_turn_spec.v3", kind: "task", act: "new_request", canonical_request: "Registrar salário.",
  inherit_topic: false, references: [],
  tasks: [{ kind: "financial_write", financial: null, goal: null, advisory: null, write: { action: "transaction.create", slots: [{ key: "amount", value: "5000" }] } }],
  direct_reply: null, clarification_question: null,
};

function byModel(answers: Record<string, unknown>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const model = JSON.parse(String((init as RequestInit).body)).model as string;
    return structured(answers[model]);
  });
}

function run(text: string) {
  process.env.NINO_SEMANTIC_REVIEW_MODEL = REVIEW;
  return interpretWithSingleSemanticAuthorityV3({ text, deep_model: PRIMARY, provider_override: provider });
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.NINO_SEMANTIC_REVIEW_MODEL;
  delete process.env.NINO_CONVERSATION_READ_OVERRIDE;
});

describe("conversa que confirmaria um fato sem dado perde para a consulta", () => {
  it("\"meu salário já caiu\": a leitura paralela que consulta os dados vence a conversa", async () => {
    byModel({ [PRIMARY]: chat("Que bom que o salário já entrou!"), [REVIEW]: salaryRead });
    const out = await run("meu salário já caiu");
    expect(out.turn?.kind).toBe("task");
    expect(out.review_reasons).toEqual(["conversation_overruled_by_grounded_read"]);
  });

  it("as duas leituras dizem conversa: segue conversa", async () => {
    byModel({ [PRIMARY]: chat("De nada!"), [REVIEW]: chat("Por nada!") });
    const out = await run("valeu");
    expect(out.turn?.kind).toBe("conversation");
    expect(out.review_reasons).toEqual([]);
  });

  it("a outra leitura propõe gravar: a conversa fica (escrita nunca entra por esse caminho)", async () => {
    byModel({ [PRIMARY]: chat("Que bom!"), [REVIEW]: write });
    const out = await run("meu salário caiu");
    expect(out.turn?.kind).toBe("conversation");
  });

  it("chave de desligar: NINO_CONVERSATION_READ_OVERRIDE=false mantém a conversa", async () => {
    process.env.NINO_CONVERSATION_READ_OVERRIDE = "false";
    byModel({ [PRIMARY]: chat("Que bom que o salário já entrou!"), [REVIEW]: salaryRead });
    const out = await run("meu salário já caiu");
    expect(out.turn?.kind).toBe("conversation");
  });

  it("só consulta conta como leitura segura", () => {
    expect(isGroundedReadOnly(null)).toBe(false);
  });

  it("o interpretador tem a regra de pergunta sem \"?\" sobre o próprio dinheiro", () => {
    const src = readFileSync("supabase/functions/_shared/agent/v3/SemanticInterpreterV3.ts", "utf8");
    expect(src).toContain("meu salário já caiu");
    expect(src).toMatch(/nunca kind=conversation confirmando o fato/i);
  });
});
