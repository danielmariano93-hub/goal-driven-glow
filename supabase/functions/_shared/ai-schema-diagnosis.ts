// Diagnóstico estrutural de uma saída de IA recusada pelo provedor por não seguir o schema
// (ex.: Groq "json_validate_failed"). Até 16/12/2026 o Nino descartava a saída recusada e
// guardava só "gateway_400": não dava para saber QUAL parte do formato quebrou.
//
// Privacidade: o diagnóstico nunca copia texto livre. Ele só cita caminhos do schema
// (nomes de campos que o próprio Nino definiu) e, num enum inválido, o valor apenas se ele
// tiver cara de código (letras minúsculas, números, "_", ".", ":" ou "-", até 40 caracteres).
// Qualquer outra coisa vira "<texto>". Nada da mensagem da pessoa entra no registro.
// deno-lint-ignore-file no-explicit-any

const MAX_ISSUES = 6;
const MAX_CHARS = 200;
const SAFE_TOKEN = /^[a-z0-9_.:-]{1,40}$/;
const SAFE_KEY = /^[A-Za-z0-9_]{1,40}$/;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  return expected === "number" && actual === "integer";
}

function safeValue(value: unknown): string {
  if (typeof value === "string") return SAFE_TOKEN.test(value) ? value : "<texto>";
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  return `<${typeOf(value)}>`;
}

function join(path: string, key: string): string {
  const safe = SAFE_KEY.test(key) ? key : "<campo>";
  return path ? `${path}.${safe}` : safe;
}

/** Lista de problemas de `value` contra `schema` (subconjunto usado pelos schemas do Nino). */
export function schemaIssues(schema: any, value: unknown, path = ""): string[] {
  if (!schema || typeof schema !== "object") return [];
  const at = path || "$";

  if (Array.isArray(schema.anyOf)) {
    // O ramo "mais próximo" é o do mesmo tipo do valor (ex.: objeto, e não null); só depois o de menos problemas.
    const score = (issues: string[]) => (issues.length === 1 && issues[0].startsWith(`type:${at}:`) ? 1_000 : 0) + issues.length;
    let best: string[] | null = null;
    for (const branch of schema.anyOf) {
      const issues = schemaIssues(branch, value, path);
      if (!issues.length) return [];
      if (!best || score(issues) < score(best)) best = issues;
    }
    return best ?? [`anyOf:${at}`];
  }

  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const allowed: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => typeMatches(String(t), actual))) {
      return [`type:${at}:${allowed.join("|")}<-${actual}`];
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option: unknown) => option === value)) {
    return [`enum:${at}=${safeValue(value)}`];
  }

  const issues: string[] = [];
  if (actual === "number" || actual === "integer") {
    if (typeof schema.minimum === "number" && (value as number) < schema.minimum) issues.push(`minimum:${at}`);
  }
  if (actual === "array") {
    const list = value as unknown[];
    if (typeof schema.maxItems === "number" && list.length > schema.maxItems) issues.push(`maxItems:${at}`);
    if (schema.items) list.forEach((item, index) => issues.push(...schemaIssues(schema.items, item, `${path}[${index}]`)));
  }
  if (actual === "object") {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in obj)) issues.push(`required:${join(path, String(key))}`);
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key in props) issues.push(...schemaIssues(props[key], child, join(path, key)));
      else if (schema.additionalProperties === false) issues.push(`extra:${join(path, key)}`);
    }
  }
  return issues;
}

/** Texto gerado que o provedor recusou, quando a resposta de erro o traz. */
export function failedGenerationOf(rawErrorBody: string): string | null {
  try {
    const parsed = JSON.parse(String(rawErrorBody ?? ""));
    const generation = parsed?.error?.failed_generation ?? parsed?.failed_generation;
    return typeof generation === "string" && generation.trim() ? generation : null;
  } catch {
    return null;
  }
}

/**
 * Onde uma saída JSON cortada parou: o caminho dos campos abertos e se o corte foi
 * dentro de um texto (":str"), de um nome de campo (":key") ou entre valores.
 * Só nomes de campos do schema entram; valores nunca. Ex.: "tasks[0].financial:str".
 */
export function truncationPoint(text: string): string | null {
  type Frame = { kind: "obj" | "arr"; key: string | null; index: number };
  const stack: Frame[] = [];
  let inString = false;
  let escaped = false;
  let buffer = "";
  let stringIsKey = false;
  let expectKey = false;
  for (const ch of String(text ?? "")) {
    if (inString) {
      if (escaped) { escaped = false; if (stringIsKey) buffer += ch; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') {
        inString = false;
        if (stringIsKey && stack.length) stack[stack.length - 1].key = buffer;
        continue;
      }
      if (stringIsKey) buffer += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringIsKey = expectKey && stack[stack.length - 1]?.kind === "obj";
      buffer = "";
      continue;
    }
    if (ch === "{") { stack.push({ kind: "obj", key: null, index: 0 }); expectKey = true; continue; }
    if (ch === "[") { stack.push({ kind: "arr", key: null, index: 0 }); expectKey = false; continue; }
    if (ch === "}" || ch === "]") { stack.pop(); expectKey = false; continue; }
    if (ch === ":") { expectKey = false; continue; }
    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.kind === "arr") top.index += 1;
      if (top?.kind === "obj") { top.key = null; expectKey = true; }
      continue;
    }
  }
  if (!stack.length) return null;
  let path = "";
  for (let i = 0; i < stack.length; i += 1) {
    const frame = stack[i];
    const parent = stack[i - 1];
    if (i > 0 && parent?.kind === "arr") path += `[${parent.index}]`;
    if (frame.kind === "obj" && frame.key !== null && (i < stack.length - 1 || !(inString && stringIsKey))) {
      path = join(path, frame.key);
    }
  }
  if (stack[stack.length - 1].kind === "arr") path += `[${stack[stack.length - 1].index}]`;
  const where = inString ? (stringIsKey ? ":key" : ":str") : "";
  return `${path || "$"}${where}`.slice(0, 80);
}

/**
 * Resumo curto e sem texto livre de por que a saída recusada não segue o schema.
 * Retorna null quando a resposta de erro não traz a saída gerada.
 */
export function diagnoseStructuredFailure(schema: unknown, rawErrorBody: string): string | null {
  const generation = failedGenerationOf(rawErrorBody);
  if (generation === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(generation.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    const trimmed = generation.trim();
    const shape = trimmed.startsWith("{") ? (trimmed.endsWith("}") ? "malformed" : "truncated") : "not_json";
    const at = shape === "truncated" ? truncationPoint(trimmed) : null;
    return `json_${shape}:len=${generation.length}${at ? `:at=${at}` : ""}`.slice(0, MAX_CHARS);
  }
  const issues = schemaIssues(schema, parsed);
  if (!issues.length) return "schema_ok_locally";
  const shown = issues.slice(0, MAX_ISSUES);
  const more = issues.length > shown.length ? `;+${issues.length - shown.length}` : "";
  return `${shown.join(";")}${more}`.slice(0, MAX_CHARS);
}
