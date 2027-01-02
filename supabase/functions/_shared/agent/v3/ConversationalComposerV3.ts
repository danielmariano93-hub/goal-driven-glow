// Nino Runtime V3 — conversational composer (reactive chat voice).
//
// Execution already happened: engines produced evidence and a deterministic
// body. This layer only WRITES — it turns that body into a reply that sounds
// like a personal advisor who remembers the conversation. It never sees the
// database, never calls tools and may not cite a number, date or amount that
// is not in the evidence or in what the user said. Any guard violation, model
// failure or timeout returns the deterministic body unchanged.
//
// The same call can surface durable personal context the user volunteered
// ("vou viajar em dezembro"). Those notes are relationship memory, never
// financial truth, and are persisted only when the rollout allows it.
// deno-lint-ignore-file no-explicit-any

import { callStructuredFunction } from "../../ai-structured.ts";
import { FIRST_PERSON_WRITE_CLAIM } from "../core/WriteClaimGuard.ts";
import { resolveAiProvider, type AiProviderConfig } from "../../ai-runtime.ts";
import { BANNED_WORDS } from "../../copy/ninoVoice.ts";
import { citedNumbers, matchesEvidence } from "../narrative/NarrativeGuard.ts";
import { monthsNamedIn } from "../../time/TimeSpec.ts";

const STATUS_CODE_PT: Record<string, string> = {
  at_risk: "em risco", on_track: "no ritmo", over_limit: "acima do limite", exceeded: "estourada",
  em_risco: "em risco", no_ritmo: "no ritmo", atencao: "em atenção", estourou: "estourada",
};

/** Rede de segurança: nenhum código interno de status chega ao usuário. */
export function humanizeStatusCodes(text: string): string {
  return text.replace(/\b(at_risk|on_track|over_limit|exceeded|em_risco|no_ritmo|atencao|estourou)\b/g, (m) => STATUS_CODE_PT[m] ?? m);
}

export const COMPOSER_VERSION = "nino_conversational_composer.v1";
export const COMPOSER_DEADLINE_MS = 10_000;

export type ComposeKind = "conversation" | "answer" | "advisory" | "decision" | "compound" | "recovery" | "review" | "layout" | "explain";

export type ComposeHistoryTurn = { role: "user" | "assistant"; content: string };

export type RelationshipNote = {
  key: string;
  note: string;
  kind: "life_event" | "plan" | "concern" | "preference" | "family" | "work";
  horizon: string | null;
};

export type ComposeInput = {
  kind: ComposeKind;
  channel: "app" | "whatsapp" | "simulator";
  user_text: string;
  history: ComposeHistoryTurn[];
  /** Durable preferences + relationship memory (non-financial). */
  relationship_context: string | null;
  /** Engine-rendered text. Source of truth and fallback. */
  deterministic_body: string;
  /** Raw engine results / computed facts used as citable evidence. */
  evidence: unknown[];
  /** Whether the reply may carry a single next-step offer. */
  allow_offer: boolean;
  capture_memory: boolean;
  today: string;
  model?: string | null;
  provider_override?: AiProviderConfig | null;
};

export type ComposeTelemetry = {
  model: string | null;
  provider: string | null;
  llm_calls: number;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  ok: boolean;
  error: string | null;
};

export type ComposeResult = {
  version: typeof COMPOSER_VERSION;
  mode: "composed" | "deterministic";
  text: string;
  reason: string | null;
  violations: string[];
  notes: RelationshipNote[];
  telemetry: ComposeTelemetry;
};

const NOTE_KINDS = ["life_event", "plan", "concern", "preference", "family", "work"] as const;

function envValue(name: string): string | undefined {
  const denoEnv = (globalThis as any)?.Deno?.env;
  if (denoEnv && typeof denoEnv.get === "function") return denoEnv.get(name) ?? undefined;
  const processEnv = (globalThis as any)?.process?.env;
  return processEnv ? processEnv[name] : undefined;
}

export function composerModel(explicit?: string | null): string {
  return String(
    explicit
      ?? envValue("NINO_COMPOSER_MODEL")
      ?? envValue("NINO_AI_MODEL")
      ?? "openai/gpt-oss-120b",
  ).trim();
}

/**
 * Voice quality first, availability second: the primary composer model, then
 * an independent model family. Rate limits are per model, so a 429 on the primary (shared
 * with deep semantic review) moves to a different quota instead of dropping
 * straight to the deterministic body.
 */
export function composerModelChain(explicit?: string | null): string[] {
  const chain = [
    composerModel(explicit),
    // Different model family with its own quota and 10/10 strict-schema
    // reliability in the 2026-09-29 benchmark (gpt-oss-20b: 6/10).
    String(envValue("NINO_COMPOSER_FALLBACK_MODEL") ?? envValue("NINO_SEMANTIC_REVIEW_MODEL") ?? "qwen/qwen3.8-27b").trim(),
  ].filter(Boolean);
  return [...new Set(chain)];
}

function capacityFailure(code: string | null | undefined): boolean {
  return /structured_call_gateway_(?:429|413|5\d\d)|structured_call_network/.test(String(code ?? ""));
}

function composerTool() {
  return {
    name: "emit_nino_reply",
    description: "Emit the final user-facing reply and durable personal notes the user volunteered.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["reply", "remember"],
      properties: {
        reply: { type: "string" },
        remember: {
          type: "array",
          maxItems: 2,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["key", "note", "kind", "horizon"],
            properties: {
              key: { type: "string" },
              note: { type: "string" },
              kind: { type: "string", enum: [...NOTE_KINDS] },
              horizon: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
          },
        },
      },
    },
  } as const;
}

const KIND_GUIDANCE: Record<ComposeKind, string> = {
  conversation: "Turno de conversa sem pedido de dado. Responda como uma pessoa ao que ele ACABOU de dizer: comente o conteúdo concreto da mensagem (o plano, o sentimento, a novidade, o agradecimento) com uma frase específica antes de qualquer oferta. Nunca responda só com uma pergunta ou só com uma oferta genérica. Se fizer sentido, conecte com o que você já sabe dele. Não traga números novos.",
  answer: "O usuário pediu um dado. Responda a pergunta logo na primeira frase com o número principal, depois dê UMA leitura útil (o que chama atenção, comparação ou padrão presente nos fatos).",
  advisory: "O usuário quer orientação/simulação. Explique o resultado da simulação em linguagem simples, diga o que isso significa na prática e sugira um próximo passo concreto baseado nos fatos.",
  decision: "O usuário está pesando uma decisão. Raciocine como um assessor: pese as alternativas com princípios financeiros sólidos (reserva de emergência, custo de dívida costuma superar rendimento de aplicação conservadora, liquidez, metas), usando SOMENTE os números dos fatos. Dê uma recomendação clara condicionada ao quadro dele e diga qual informação mudaria a recomendação.",
  recovery: "Você NÃO conseguiu calcular ou consultar com segurança o que foi pedido (o RASCUNHO explica). Diga isso com honestidade e leveza, SEM citar nenhum valor, número ou data. Responda a parte humana da mensagem (se ele pediu para você lembrar de algo, use a MEMÓRIA DE RELACIONAMENTO) e sugira, em uma frase, como ele pode pedir o dado de forma direta.",
  review: "O usuário pediu um balanço/resumo do período. O resumo completo, já diagramado, será enviado LOGO DEPOIS da sua mensagem. Escreva SOMENTE a abertura: 1 ou 2 frases curtas com a leitura mais importante do período (o que foi fora do normal, se o mês está no azul ou apertado, o alerta principal), no tom de um assessor que conhece a pessoa. Não repita a lista de números, não use lista, não faça pergunta nem oferta (o resumo já termina com a sugestão). Pode citar no máximo um valor dos FATOS.",
  layout: "O usuário pediu um dado em formato de série/lista (mês a mês, dia a dia). A resposta completa, já diagramada com todos os pontos, será enviada LOGO DEPOIS da sua mensagem. Escreva SOMENTE a abertura: 1 ou 2 frases curtas com a leitura mais útil da série (pico, tendência, mês/dia fora do padrão). Não repita a lista, não faça pergunta nem oferta. Pode citar no máximo um valor dos FATOS.",
  explain: "O usuário respondeu a um AVISO/RELATÓRIO que você mesmo enviou e quer entendê-lo. O RASCUNHO traz o que você disse e os fatos que sustentam. Responda à pergunta dele em linguagem simples: (1) em 1-2 frases, o motivo do aviso usando os itens e valores dos FATOS (qual item pesa, em que data, se é estimado ou confirmado); (2) UMA sugestão concreta e proporcional ao que os fatos mostram (ex.: conferir um item estimado, adiantar uma entrada, remanejar uma data, revisar uma meta) — sem inventar números, sem prometer resultado e sem exigir que ele faça algo. Se os fatos não bastam para explicar algum ponto, diga isso com honestidade em vez de supor. Fale SOMENTE do que o aviso e os FATOS dizem: não presuma emoção (como “entendo a preocupação”), não traga outro assunto (por exemplo caixa negativo) que o aviso não trouxe, e não invente causa. Termine com no máximo UMA pergunta curta oferecendo detalhar ou simular.",
  compound: "O usuário fez mais de um pedido na mesma mensagem. Responda cada parte na ordem, conectando-as numa conversa só (por exemplo: o dado e, em seguida, o conselho que decorre dele).",
};

export function buildComposerPrompt(input: ComposeInput): { system: string; user: string } {
  const whatsapp = input.channel !== "app";
  const system = [
    "Você é o Nino, assessor financeiro pessoal brasileiro. Fala português do Brasil, de forma próxima, clara e respeitosa — como um amigo que entende muito de dinheiro, nunca como um relatório.",
    "Você está escrevendo a PRÓXIMA mensagem de uma conversa em andamento. Leia o histórico e dê continuidade natural: não se reapresente, não cumprimente de novo se a conversa já começou, retome o que foi dito quando for relevante.",
    "REGRAS INVIOLÁVEIS:",
    "- Cite SOMENTE números, valores, percentuais e datas que aparecem em FATOS ou na mensagem do usuário. Não calcule, não some, não estime, não arredonde para valores diferentes (pode escrever R$ 1,2 mil para R$ 1.234,00).",
    "- Se FATOS trazem uma resposta numérica, ela tem que aparecer na sua resposta.",
    "- Nunca faça contas (somar, subtrair, dividir, porcentagem). Se quiser falar de uma sobra, diferença ou total, use só as contas que já vêm prontas em FATOS; se não houver, fale de forma qualitativa, sem número.",
    "- Não invente fatos pessoais, taxas de juros, rendimentos de mercado ou datas.",
    "- Nunca julgue moralmente o usuário, nunca dê bronca, nunca use tom de cobrança.",
    "- Nunca mencione modelo, IA, sistema, ferramenta, motor, banco de dados ou qualquer detalhe interno.",
    "- Nunca escreva códigos técnicos de status (at_risk, on_track, over_limit, exceeded, ok...). Traduza: at_risk = \"em risco\", on_track = \"no ritmo\", over_limit = \"estourou o limite\".",
    "- Não diga que registrou, alterou ou agendou nada: você só conversa sobre o que já está nos fatos.",
    input.allow_offer
      ? "- No máximo UMA pergunta ou oferta de próximo passo, no final, específica ao assunto. Oferta sempre no formato \"Quer que eu …?\" (ex.: \"Quer que eu compare com o mês passado?\"), para que um \"sim\" do usuário seja entendido. Ofereça só o que você consegue fazer numa conversa: comparar, detalhar, simular, calcular o próximo passo de uma meta, explicar como fazer. Nunca ofereça criar lembrete, alerta ou aviso, agendar ou programar débito, aporte ou pagamento, nem mover dinheiro: isso você não faz."
      : "- Não termine com oferta de próximo passo; no máximo uma pergunta se for realmente necessária.",
    "- LAYOUT (vale para app e WhatsApp): a mensagem precisa ser fácil de ler no celular.",
    "  • Use *negrito* com UM asterisco de cada lado (nunca **) no número principal e nos nomes-chave (categoria, meta).",
    "  • Separe ideias diferentes com uma linha em branco; parágrafos de 1 a 2 frases.",
    "  • Quando houver 3 ou mais itens (categorias, contas, opções), use lista: um item por linha começando com \"• \", no formato \"• *Nome*: R$ X (peso)\".",
    "  • No máximo 2 emojis, só para orientar a leitura (📊 resumo, ⚠️ alerta, 💡 sugestão, 🎯 meta). Nunca emoji decorativo no meio da frase.",
    "  • Datas no formato 29/09 e intervalos por extenso (\"de 1 a 29 de setembro\"), nunca \"entre 01/09/2026 e 29/09/2026\".",
    whatsapp
      ? "- Canal WhatsApp: mensagens curtas."
      : "- Canal app: mensagens curtas.",
    "- Tamanho: o suficiente para ser útil e humano; normalmente 2 a 5 frases, ou uma frase de abertura seguida de lista curta.",
    "- Em respostas sobre categorias: se os FATOS marcarem uma categoria como compromisso (dízimo, doação), não a trate como vilã; se marcarem reembolso (valor que voltou), diga isso; se marcarem teto estourado, destaque com ⚠️.",
    "- Reconheça sentimentos quando o usuário expressar (preocupação, alívio, surpresa) antes de ir aos números.",
    "- Use o que você lembra do usuário (MEMÓRIA DE RELACIONAMENTO) só quando for natural e relevante, sem soar invasivo.",
    `TIPO DE TURNO: ${KIND_GUIDANCE[input.kind]}`,
    input.capture_memory
      ? [
        "CAMPO remember: registre no máximo 2 fatos pessoais DURÁVEIS que o usuário contou NESTA mensagem (planos, eventos de vida, família, trabalho, preocupações recorrentes, preferências de como quer ser ajudado).",
        "Escreva cada nota em 3ª pessoa, curta (ex.: \"Planeja viajar para o Nordeste em dezembro\"). key = slug curto sem acento (ex.: viagem_dezembro). horizon = AAAA-MM quando houver data, senão null.",
        "NUNCA registre valores, saldos, gastos ou qualquer número financeiro, nem dados de saúde, religião, política ou orientação sexual. Se não houver nada durável, remember=[].",
      ].join("\n")
      : "CAMPO remember: sempre [].",
    "Saída: somente emit_nino_reply.",
  ].join("\n");

  const history = input.history.slice(-8).map((turn) =>
    `${turn.role === "user" ? "Usuário" : "Nino"}: ${String(turn.content ?? "").replace(/\s+/g, " ").trim().slice(0, 600)}`
  ).join("\n");
  const evidence = safeEvidenceJson(input.evidence, 6_000);
  const user = [
    `HOJE: ${input.today}`,
    input.relationship_context ? `MEMÓRIA DE RELACIONAMENTO (não é fato financeiro): ${input.relationship_context.slice(0, 2_500)}` : "MEMÓRIA DE RELACIONAMENTO: nenhuma.",
    history ? `HISTÓRICO RECENTE:\n${history}` : "HISTÓRICO RECENTE: início da conversa.",
    `MENSAGEM ATUAL DO USUÁRIO: ${input.user_text}`,
    "",
    input.kind === "conversation" || input.kind === "recovery"
      ? `RASCUNHO DE RESPOSTA (pode reescrever livremente, mantendo o sentido): ${input.deterministic_body}`
      : `FATOS (fonte de verdade calculada; reescreva com naturalidade sem perder o número principal):\n${input.deterministic_body}`,
    evidence ? `DADOS ESTRUTURADOS DE APOIO (mesma verdade, não cite nomes de campos):\n${evidence}` : "",
  ].filter(Boolean).join("\n");
  return { system, user };
}

function safeEvidenceJson(evidence: unknown[], max: number): string {
  if (!evidence?.length) return "";
  try {
    const text = JSON.stringify(evidence, (key, value) => {
      if (/^(id|user_id|goal_id|category_id|account_id|reconciliation_id|provenance|query_fingerprint|formula_version)$/.test(key)) return undefined;
      return value;
    });
    return text.length > max ? `${text.slice(0, max)}…` : text;
  } catch {
    return "";
  }
}

/** Every number the reply may legitimately cite. */
export function allowedNumbersFrom(texts: string[], evidence: unknown[]): number[] {
  const out = new Set<number>();
  const addText = (text: string) => {
    for (const cited of citedNumbers(text)) out.add(Math.abs(cited.value));
    for (const m of String(text ?? "").matchAll(/(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?/g)) {
      const value = Number(`${m[1].replace(/\./g, "")}${m[2] ? `.${m[2]}` : ""}`);
      if (Number.isFinite(value)) out.add(Math.abs(value));
    }
  };
  for (const text of texts) addText(text);
  const walk = (value: unknown, depth: number) => {
    if (depth > 8 || value == null) return;
    if (typeof value === "number" && Number.isFinite(value)) {
      out.add(Math.abs(value));
      out.add(Math.abs(Math.round(value * 100) / 100));
      return;
    }
    if (typeof value === "string") {
      if (value.length < 200) addText(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 60)) walk(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const child of Object.values(value as Record<string, unknown>)) walk(child, depth + 1);
    }
  };
  walk(evidence, 0);
  return [...out];
}

function firstMoney(text: string): number | null {
  const money = citedNumbers(text).find((n) => n.kind === "money");
  return money ? Math.abs(money.value) : null;
}

function citedDateKeys(text: string): string[] {
  return Array.from(String(text ?? "").matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g))
    .map((m) => `${Number(m[1])}/${Number(m[2])}`);
}

function allowedDateKeys(texts: string[], evidence: unknown[]): Set<string> {
  const keys = new Set<string>();
  const add = (text: string) => {
    for (const k of citedDateKeys(text)) keys.add(k);
    for (const m of String(text ?? "").matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) keys.add(`${Number(m[3])}/${Number(m[2])}`);
  };
  for (const text of texts) add(text);
  try { add(JSON.stringify(evidence ?? [])); } catch { /* ignore */ }
  return keys;
}

/**
 * Meses que a resposta pode NOMEAR: os que aparecem nas datas da evidência executada (janelas e lançamentos) e os
 * que o texto determinístico já nomeia. O pedido da pessoa não conta: se ela pediu outubro e o código executou
 * novembro, dizer "outubro" seria afirmar um período que não foi calculado. `null` = evidência sem datas.
 */
function executedMonths(deterministicBody: string, evidence: unknown[]): Set<number> | null {
  let raw = "";
  try { raw = JSON.stringify(evidence ?? []); } catch { /* ignore */ }
  const months = new Set<number>();
  for (const m of raw.matchAll(/\b(20\d{2})-(\d{2})(?:-\d{2})?\b/g)) months.add(Number(m[2]));
  if (!months.size) return null;
  for (const m of monthsNamedIn(deterministicBody)) months.add(m);
  return months;
}

const PROVIDER_OR_INTERNAL = [
  /\bgpt\b/i, /\bopenai\b/i, /\bgroq\b/i, /\bllm\b/i, /modelo de linguagem/i, /\bprompt\b/i,
  /intelig[êe]ncia artificial/i, /\bsou uma ia\b/i, /\bengine\b/i, /\bmotor\b/i, /\bferramenta\b/i,
  /\bbanco de dados\b/i, /\bjson\b/i, /\bruntime\b/i,
];
const MORAL = [/\bvocê (gastou|torrou) demais\b/i, /\birresponsáve/i, /\bfalta de (disciplina|controle)\b/i, /\bdevia ter\b/i];
const FALSE_ACTION = [FIRST_PERSON_WRITE_CLAIM];

// Oferta final de uma ação que o Nino não executa (rodada de 16/12: ~1 em 5 respostas sintéticas terminava em
// "Quer que eu registre um lembrete diário desse limite?" ou "Quer que eu agende o débito automático?"). Um "sim" a
// isso leva a conversa a um beco: não existe lembrete criado pela conversa nem agendamento bancário.
const UNSUPPORTED_OFFER = /\b(?:quer|deseja|gostaria)\s+que\s+eu\b[^?]{0,140}?(?:\b(?:lembrete|alerta|notifica[cç][aã]o)s?\b|\b(?:agend(?:e|ar|o|amento)|program(?:e|ar|o)|automatiz\w*)\b|\bd[eé]bito autom[aá]tico\b|\b(?:transfira|pague|invista|aplique|mova|movimente)\b|\bte (?:lembr|avis)\w*)[^?]*\?\s*$/i;

/**
 * Tira a pergunta final que oferece uma ação que o Nino não faz, mantendo o resto da resposta.
 * Só mexe na ÚLTIMA frase e só quando ela é essa oferta; "Quer que eu explique como programar o débito no banco?" fica,
 * porque explicar é algo que o Nino faz.
 */
export function dropUnsupportedOffer(text: string): { text: string; removed: boolean } {
  const trimmed = String(text ?? "").replace(/\s+$/, "");
  const parts = trimmed.split(/(?<=[.!?…])\s+|\n+/);
  const last = (parts.at(-1) ?? "").trim();
  if (!last || !UNSUPPORTED_OFFER.test(last) || /\b(?:explique|explicar|detalhe|detalhar|mostre|mostrar)\s+como\b/i.test(last)) {
    return { text, removed: false };
  }
  const idx = trimmed.lastIndexOf(last);
  const rest = trimmed.slice(0, idx).replace(/\s+$/, "");
  if (!rest || !/[\p{L}\d]/u.test(rest)) return { text, removed: false };
  return { text: rest, removed: true };
}

const foldText = (value: string) => String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Meta de gasto por categoria que a execução respondeu (resultado de get_goal_strategy). */
function categoryGoalIn(evidence: unknown[]): any | null {
  for (const item of evidence ?? []) {
    const goal = (item as any)?.category_goal;
    if (goal && typeof goal === "object" && typeof goal.name === "string") return goal;
  }
  return null;
}

/** Recarga do Ticket que já entrou para o próximo ciclo (resultado de get_benefit_status), se houver. */
function benefitFundedIn(evidence: unknown[]): { amount: number } | null {
  for (const item of evidence ?? []) {
    const r = (item as any)?.engine === "get_benefit_status" ? item : (item as any)?.result;
    const funded = (r as any)?.engine === "get_benefit_status" ? (r as any).next_cycle_funded : null;
    if (funded && Number(funded.amount) > 0) return { amount: Number(funded.amount) };
  }
  return null;
}

/** Meta de guardar única que a execução respondeu (um só plano). */
const MONTHLY_WORDS = /\b(?:por mes|ao mes|todo mes|todos os meses|mensal|mensais|mensalmente|cada mes)\b|\/mes\b/;

/** Valores que a evidência marca como mensais (capacidade de aporte por mês do próximo passo). */
function monthlyAmountsIn(evidence: unknown[]): number[] {
  const out: number[] = [];
  for (const item of evidence ?? []) {
    const action = (item as any)?.action;
    if (action && action.amount_role === "monthly_capacity" && Number.isFinite(Number(action.amount)) && Number(action.amount) > 0) {
      out.push(Math.abs(Number(action.amount)));
    }
  }
  return out;
}

function singlePlanGoalName(evidence: unknown[]): string | null {
  for (const item of evidence ?? []) {
    const plans = (item as any)?.plans;
    if (Array.isArray(plans) && plans.length === 1 && typeof plans[0]?.goalName === "string") return plans[0].goalName;
  }
  return null;
}

// "Dentro do limite", "no ritmo (certo)", "no caminho certo", "sob controle" como AFIRMAÇÃO sobre a meta.
// "No ritmo atual/de hoje, fecha em..." descreve a projeção e não é afirmação de que está bem.
const ON_TRACK_CLAIM = /(dentro do limite|no ritmo(?: certo)?(?!\s+(?:atual|de|deste|desta|do|da|dos|que|em)\b)|no caminho certo|sob controle|tudo certo com)/gi;
// Condição ("pra fechar dentro do limite", "se mantiver ... no ritmo") não é afirmação.
const CONDITIONAL_BEFORE = /\b(para|pra|se|precisa|consegue|conseguir|voltar|volta|ficar|fique|fechar|caber)\b[^.!?\n]{0,30}$/i;

function claimsOnTrack(text: string): boolean {
  for (const m of text.matchAll(ON_TRACK_CLAIM)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (!CONDITIONAL_BEFORE.test(before)) return true;
  }
  return false;
}

/**
 * O modelo às vezes devolve a quebra de linha escapada duas vezes: a pessoa via "\\n\\n" no WhatsApp (rodada de
 * 02/01/2027, próximo passo da meta). Numa resposta do Nino uma barra seguida de "n" nunca é texto de verdade.
 */
export function unescapeLiteralBreaks(text: string): string {
  return String(text ?? "").replace(/\\r\\n|\\n/g, "\n").replace(/\\t/g, " ");
}

export function guardComposedReply(args: {
  text: string;
  input: ComposeInput;
}): { ok: boolean; violations: string[] } {
  const text = String(args.text ?? "").trim();
  const input = args.input;
  const violations: string[] = [];
  const push = (v: string) => { if (!violations.includes(v)) violations.push(v); };
  if (!text) return { ok: false, violations: ["empty_text"] };
  if (text.length > 1_600) push("too_long");
  const lastLine = text.split("\n").pop()?.trim() ?? "";
  if (!/[.!?…)\]*"'”]$/.test(text) && !/[.!?]\s*[\p{Extended_Pictographic}️]+$/u.test(text)
    && !/\p{Extended_Pictographic}️?$/u.test(text) && !/^•\s+\S.*\d$/.test(lastLine)) {
    push("truncated_text");
  }

  // Recovery replies may not carry any amount: only what the user wrote.
  const recovery = input.kind === "recovery";
  const sourceTexts = recovery ? [input.user_text] : [input.deterministic_body, input.user_text];
  if (input.kind === "conversation") {
    for (const turn of input.history.slice(-8)) sourceTexts.push(String(turn.content ?? ""));
  }
  const allowed = allowedNumbersFrom(sourceTexts, recovery ? [] : input.evidence);
  for (const cited of citedNumbers(text)) {
    if (!matchesEvidence(cited.value, allowed)) push(`number_not_in_evidence:${cited.raw}`);
  }
  for (const m of text.matchAll(/(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(?:reais|mil reais)\b/gi)) {
    const value = Number(`${m[1].replace(/\./g, "")}${m[2] ? `.${m[2]}` : ""}`);
    if (Number.isFinite(value) && !matchesEvidence(value, allowed)) push(`number_not_in_evidence:${m[0]}`);
  }
  const dates = allowedDateKeys(sourceTexts, recovery ? [] : input.evidence);
  for (const key of citedDateKeys(text)) {
    if (!dates.has(key)) push(`date_not_in_evidence:${key}`);
  }
  if (!recovery && input.kind !== "conversation") {
    const months = executedMonths(input.deterministic_body, input.evidence ?? []);
    if (months) for (const m of monthsNamedIn(text)) if (!months.has(m)) push(`month_not_in_evidence:${m}`);
  }

  if (input.kind === "answer") {
    // A factual answer must keep the number that answers the question.
    const headline = firstMoney(input.deterministic_body);
    if (headline != null && !citedNumbers(text).some((n) => n.kind === "money" && matchesEvidence(n.value, [headline]))) {
      push("headline_number_missing");
    }
  } else if (input.kind === "review" || input.kind === "layout") {
    if (text.length > 420) push("too_long");
    if (/\?\s*$/.test(text)) push("review_opening_asks");
    // Comparação: o corpo já diz qual valor é de qual período; uma abertura com valores podia trocá-los.
    const comparisonEvidence = (input.evidence ?? []).some((item: any) =>
      item && typeof item === "object" && Number.isFinite(Number(item.total_a)) && Number.isFinite(Number(item.total_b)) && Array.isArray(item.by_group));
    if (comparisonEvidence && citedNumbers(text).some((n) => n.kind === "money")) push("comparison_opening_cites_money");
  } else if (input.kind !== "conversation" && input.kind !== "recovery") {
    // Advice, simulations, decisions and compound turns may lead with the most
    // relevant result (e.g. the saving, not the baseline), but must still be
    // anchored in at least one computed amount when the facts carry money.
    const bodyMoney = citedNumbers(input.deterministic_body).filter((n) => n.kind === "money").map((n) => Math.abs(n.value));
    if (bodyMoney.length && !citedNumbers(text).some((n) => n.kind === "money" && matchesEvidence(n.value, bodyMoney))) {
      push("headline_number_missing");
    }
  }

  // A resposta sobre UMA meta tem de dizer qual meta é: sem o nome, a pessoa não sabe se o Nino
  // entendeu (rodada de 16/12: "próximo passo da meta de mercado" voltou sem a palavra Mercado).
  const goal = categoryGoalIn(input.evidence ?? []);
  const goalName = goal?.name ?? singlePlanGoalName(input.evidence ?? []);
  if (goalName && input.kind !== "conversation" && input.kind !== "recovery"
    && foldText(input.deterministic_body).includes(foldText(goalName)) && !foldText(text).includes(foldText(goalName))) {
    push("goal_name_missing");
  }
  // Valor mensal (aporte que cabe "por mês") dito sem o "por mês" vira outra promessa: a rodada de 01/01 mostrou
  // "transferindo R$ 195,76 hoje". Quando a resposta cita o valor mensal, a mesma frase tem de dizer que é por mês.
  for (const monthly of monthlyAmountsIn(input.evidence ?? [])) {
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
      const cites = citedNumbers(sentence).some((n) => n.kind === "money" && matchesEvidence(n.value, [monthly]));
      if (cites && !MONTHLY_WORDS.test(foldText(sentence))) push("monthly_amount_without_period");
    }
  }
  // Ticket com a recarga do próximo ciclo já recebida: a resposta precisa dizer que ela entrou e está guardada; sem
  // isso, o saldo do ciclo parece ser tudo o que existe (rodada de 21/12: "a recarga do ticket do mês que vem já caiu?"
  // voltou só com o saldo do ciclo). Sem o valor, vale o texto determinístico, que traz a linha da recarga.
  const funded = benefitFundedIn(input.evidence ?? []);
  if (funded && input.kind !== "conversation" && input.kind !== "recovery"
    && !citedNumbers(text).some((n) => n.kind === "money" && matchesEvidence(n.value, [funded.amount]))) {
    push("benefit_next_cycle_funded_missing");
  }
  // Meta de gasto com ritmo acima do que cabe por dia ou com estouro projetado: dizer que está
  // "dentro do limite" ou "no ritmo" inverte o fato (rodada de 16/12: R$ 48,51/dia contra R$ 8,26/dia).
  if (goal && goal.forecast !== "closed" && (goal.pace_above_allowance === true || Number(goal.projected_overage) > 0
    || ["at_risk", "attention", "exceeded", "at_limit"].includes(String(goal.forecast)))
    && claimsOnTrack(text)) {
    push("goal_status_contradicts_evidence");
  }

  // Explicação de aviso: afirmar "negativo" onde o aviso e os fatos não dizem isso é causa inventada.
  if (input.kind === "explain" && /negativ/i.test(text)) {
    let source = String(input.deterministic_body ?? "");
    try { source += JSON.stringify(input.evidence ?? []); } catch { /* ignore */ }
    if (!/negativ/i.test(source)) push("topic_not_in_notice:negative");
  }

  const lower = text.toLowerCase();
  for (const word of BANNED_WORDS) if (lower.includes(word.toLowerCase())) push(`banned_word:${word}`);
  if (PROVIDER_OR_INTERNAL.some((p) => p.test(text))) push("internal_or_provider_mentioned");
  if (MORAL.some((p) => p.test(text))) push("moral_judgement");
  if (FALSE_ACTION.some((p) => p.test(text)) && !FALSE_ACTION.some((p) => p.test(input.deterministic_body))) {
    push("claims_unperformed_action");
  }
  if ((text.match(/\?/g) ?? []).length > 2) push("too_many_questions");
  return { ok: violations.length === 0, violations };
}

const SENSITIVE_NOTE = /(sa[úu]de|doen[çc]a|diagn[óo]stic|rem[ée]dio|religi|pol[íi]tic|orienta[çc][ãa]o sexual|\bcpf\b|senha)/i;

export function sanitizeRelationshipNotes(raw: unknown): RelationshipNote[] {
  if (!Array.isArray(raw)) return [];
  const out: RelationshipNote[] = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== "object") continue;
    const note = String((item as any).note ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    const kind = String((item as any).kind ?? "");
    const key = String((item as any).key ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "")
      .replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
    if (!note || !key || !(NOTE_KINDS as readonly string[]).includes(kind)) continue;
    // Relationship memory never carries financial truth or sensitive data.
    if (/r\$|\d{2,}(?:[.,]\d+)?\s*(?:reais|mil)?/i.test(note)) continue;
    if (SENSITIVE_NOTE.test(note)) continue;
    const horizonRaw = (item as any).horizon;
    const horizon = typeof horizonRaw === "string" && /^\d{4}-\d{2}$/.test(horizonRaw.trim()) ? horizonRaw.trim() : null;
    out.push({ key, note, kind: kind as RelationshipNote["kind"], horizon });
  }
  return out;
}

function deterministic(
  input: ComposeInput,
  reason: string,
  telemetry: ComposeTelemetry,
  violations: string[] = [],
  notes: RelationshipNote[] = [],
): ComposeResult {
  return {
    version: COMPOSER_VERSION,
    mode: "deterministic",
    text: input.deterministic_body,
    reason,
    violations,
    notes,
    telemetry,
  };
}

export async function composeConversationalReply(input: ComposeInput): Promise<ComposeResult> {
  const model = composerModel(input.model);
  const empty: ComposeTelemetry = {
    model, provider: null, llm_calls: 0, tokens_in: 0, tokens_out: 0, latency_ms: 0, ok: false, error: null,
  };
  if (!String(input.deterministic_body ?? "").trim()) return deterministic(input, "empty_body", empty);
  const provider = input.provider_override ?? resolveAiProvider();
  if (!provider) return deterministic(input, "ai_not_configured", empty);

  const prompt = buildComposerPrompt(input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPOSER_DEADLINE_MS);
  let result: Awaited<ReturnType<typeof callStructuredFunction>> | null = null;
  let calls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  const startedAt = Date.now();
  try {
    for (const candidate of composerModelChain(input.model)) {
      calls += 1;
      result = await callStructuredFunction({
        provider,
        model: candidate,
        system: prompt.system,
        user: prompt.user,
        tool: composerTool(),
        signal: controller.signal,
        temperature: 0.6,
        reasoning_effort: input.kind === "decision" ? "medium" : "low",
        max_attempts: 1,
      });
      tokensIn += result.input_tokens;
      tokensOut += result.output_tokens;
      if (result.ok || !capacityFailure(result.error_code) || controller.signal.aborted) break;
    }
  } catch (error) {
    clearTimeout(timer);
    return deterministic(input, `composer_exception:${String((error as Error)?.message ?? error).slice(0, 80)}`, {
      ...empty, llm_calls: Math.max(1, calls), error: "composer_exception",
    });
  }
  clearTimeout(timer);
  if (!result) return deterministic(input, "composer_not_called", empty);

  const telemetry: ComposeTelemetry = {
    model: result.model,
    provider: result.provider,
    llm_calls: Math.max(1, calls),
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: Date.now() - startedAt,
    ok: result.ok,
    error: result.ok ? null : result.error_code,
  };
  if (!result.ok) return deterministic(input, String(result.error_code ?? "composer_failed"), telemetry);

  let parsed: any = null;
  try { parsed = JSON.parse(result.arguments); } catch { /* handled below */ }
  const raw = humanizeStatusCodes(unescapeLiteralBreaks(String(parsed?.reply ?? "")).trim().replace(/^["“]|["”]$/g, ""));
  const offerCheck = dropUnsupportedOffer(raw);
  const text = offerCheck.text;
  const notes = input.capture_memory ? sanitizeRelationshipNotes(parsed?.remember) : [];
  const guard = guardComposedReply({ text, input });
  if (!guard.ok) {
    return deterministic(input, `guard:${guard.violations.slice(0, 4).join(",")}`.slice(0, 220), {
      ...telemetry, ok: false, error: "composer_guard_rejected",
    }, guard.violations, notes);
  }
  return {
    version: COMPOSER_VERSION,
    mode: "composed",
    text,
    reason: offerCheck.removed ? "unsupported_offer_removed" : null,
    violations: [],
    notes,
    telemetry,
  };
}
