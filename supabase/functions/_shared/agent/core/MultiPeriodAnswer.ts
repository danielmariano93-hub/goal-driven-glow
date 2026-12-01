// MultiPeriodAnswer (`period_truth.v2`)
//
// Resposta de leitura multi-período: cada período nomeado com o SEU número, sem
// misturar recortes numa única frase. Os números continuam saindo do bloco
// determinístico do motor — este módulo só rotula e ordena.
// deno-lint-ignore-file no-explicit-any
import { semanticBlockText } from "./SemanticAnswerFormatter.ts";
import { combineHeadline, combinePeriodTotals, type CombineResult, type PeriodCombine } from "./PeriodCalculator.ts";

export type MultiPeriodOutcome = {
  query_id: string;
  engine: string | null;
  status: string;
  result: unknown;
};

function titleCase(label: string): string {
  const clean = String(label ?? "").trim();
  if (!clean) return clean;
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function totalOf(result: any): number | null {
  const raw = result?.total_metric
    ?? result?.totals?.[result?.metric === "income" ? "income" : "expense"];
  if (raw != null) {
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }
  // Retrato do período ("sobrou ou faltou"): o total do período é o resultado da rotina, receitas menos gastos,
  // os mesmos dois números mostrados no bloco. Saldo disponível é estoque, nunca entra numa soma de meses.
  const income = Number(result?.current_month_income);
  const expense = Number(result?.current_month_expense);
  if (result?.current_month_income != null && result?.current_month_expense != null
    && Number.isFinite(income) && Number.isFinite(expense)) {
    return Math.round((income - expense) * 100) / 100;
  }
  return null;
}

function money(value: number): string {
  return `R$ ${value.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const SUM_INTENT = /\b(som(?:ando|ar|a|em|ado|ados|adas)|junt(?:ando|os|as|e)|no total|ao todo|em conjunto|acumulad[oa]|totalizando|total geral|total d[eo]s?)\b/;

/** O usuário pediu para SOMAR os períodos ("somando agosto, setembro e outubro", "juntos", "no total")? */
export function wantsPeriodSum(text: string): boolean {
  const t = String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "");
  return SUM_INTENT.test(t);
}

type PeriodBlock = { label: string; text: string; total: number | null; isResult: boolean };

function collectBlocks(args: {
  outcomes: MultiPeriodOutcome[];
  labels: Record<string, string>;
  periodOrder: string[];
}): PeriodBlock[] {
  const blocks: PeriodBlock[] = [];
  for (const label of args.periodOrder) {
    for (const outcome of args.outcomes) {
      if (args.labels[outcome.query_id] !== label) continue;
      if (outcome.status !== "ok") continue;
      const text = semanticBlockText(outcome.engine, outcome.result);
      if (!text || !text.trim()) continue;
      const r = outcome.result as any;
      blocks.push({ label, text: text.trim(), total: totalOf(r), isResult: r?.total_metric == null && r?.current_month_income != null });
    }
  }
  return blocks;
}

/** Conta (soma ou média) sobre os totais já apresentados; exige TODOS os totais. */
export function periodCombineResult(args: {
  outcomes: MultiPeriodOutcome[];
  labels: Record<string, string>;
  periodOrder: string[];
}, op: PeriodCombine): CombineResult | null {
  const blocks = collectBlocks(args);
  return combinePeriodTotals(blocks.map((b) => b.total), op);
}

/** Soma dos totais já apresentados, só quando TODOS os períodos trouxeram total (nunca soma parcial em silêncio). */
export function periodSumValue(args: {
  outcomes: MultiPeriodOutcome[];
  labels: Record<string, string>;
  periodOrder: string[];
}): number | null {
  const blocks = collectBlocks(args);
  if (blocks.length < 2 || blocks.some((b) => b.total == null)) return null;
  return Math.round(blocks.reduce((acc, b) => acc + (b.total as number), 0) * 100) / 100;
}

const COUNT_WORDS = ["", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez"];

/**
 * Texto rotulado por período. `null` quando não há bloco utilizável — nesse caso
 * o chamador segue com o texto determinístico normal.
 */
export function multiPeriodText(args: {
  outcomes: MultiPeriodOutcome[];
  labels: Record<string, string>;
  /** Ordem dos períodos pedida pelo usuário. */
  periodOrder: string[];
  comparison_intent: boolean;
  /** O usuário pediu a soma dos períodos: o total sai derivado dos números já mostrados. */
  sum_intent?: boolean;
  /** Conta pedida sobre os períodos (tem precedência sobre `sum_intent`). */
  combine?: PeriodCombine | null;
  /** Os períodos são meses inteiros (a média é "por mês"). */
  monthly?: boolean;
}): string | null {
  const blocks = collectBlocks(args);
  if (blocks.length < 2) return null;

  const lines = blocks.map((b) => `*${titleCase(b.label)}*\n${b.text}`);

  // Comparação declarada entre dois períodos: a diferença é derivada dos dois
  // números já apresentados (nunca de uma terceira fonte).
  if (args.comparison_intent && blocks.length === 2
    && blocks[0].total != null && blocks[1].total != null) {
    const delta = blocks[1].total - blocks[0].total;
    const direction = delta > 0 ? "mais" : "menos";
    if (Math.abs(delta) >= 0.01) {
      lines.push(
        `${titleCase(blocks[1].label)} ficou ${money(Math.abs(delta))} ${direction} que ${blocks[0].label}.`,
      );
    } else {
      lines.push(`Os dois períodos ficaram praticamente iguais.`);
    }
  }

  // Média pedida: a conta abre a resposta (é o número que responde a pergunta), com os meses logo abaixo.
  if (args.combine === "average" && !args.comparison_intent) {
    const result = combinePeriodTotals(blocks.map((b) => b.total), "average");
    if (result) lines.unshift(combineHeadline(result, args.monthly ? "mês" : "período"));
  }

  // Soma do resultado de cada mês ("no acumulado, sobrou ou faltou?"): diz o sentido e o valor.
  const resultSum = (args.combine === "sum" || (args.combine == null && args.sum_intent)) && !args.comparison_intent
    && blocks.every((b) => b.isResult);
  if (resultSum) {
    const sum = combinePeriodTotals(blocks.map((b) => b.total), "sum");
    if (sum) {
      const count = COUNT_WORDS[blocks.length] ?? String(blocks.length);
      lines.unshift(sum.value >= 0
        ? `*No acumulado dos ${count} períodos, sobrou ${money(sum.value)}* (receitas menos gastos de cada um).`
        : `*No acumulado dos ${count} períodos, faltou ${money(Math.abs(sum.value))}* (receitas menos gastos de cada um).`);
      return lines.join("\n\n").trim();
    }
  }

  // Soma pedida ("somando", "juntos", "no total"): o total dos períodos vem dos mesmos números mostrados acima.
  if ((args.combine === "sum" || (args.combine == null && args.sum_intent)) && !args.comparison_intent) {
    const sum = periodSumValue(args);
    if (sum != null) {
      const count = COUNT_WORDS[blocks.length] ?? String(blocks.length);
      lines.push(`*Somando os ${count} períodos: ${money(sum)}.*`);
    }
  }

  return lines.join("\n\n").trim();
}
