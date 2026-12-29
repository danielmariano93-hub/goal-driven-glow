// PeriodResolver (`period_truth.v1`) — resolução determinística de períodos em
// português, sempre em America/Sao_Paulo e sempre com datas explícitas.
// A LLM NUNCA inventa datas: quem fala o período é este módulo.

export type ResolvedPeriod = {
  from: string;
  to: string;
  /** Rótulo humano usado na resposta ("agosto", "últimos 30 dias"). */
  label: string;
  /** Trecho reconhecido no texto. */
  matched: string;
  /** Mês completo (até o último dia) ou mês em curso (até hoje)? */
  complete: boolean;
  kind: "day" | "week" | "month" | "rolling" | "range";
};

export type PeriodRoleContract = {
  current_period: ResolvedPeriod;
  comparison_period: { from: string; to: string; label?: string } | null;
  comparison_basis: "calendar_previous_month" | "preceding_window" | null;
  source_span: { current: string; comparison: string | null };
};

const MONTHS: Record<string, number> = {
  janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
  julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
};
const MONTH_LABELS = Object.keys(MONTHS);
const MONTH_COUNT_WORDS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6,
  sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12,
};
const MONTH_COUNT_TOKEN = "um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|\\d{1,2}";

function norm(text: string): string {
  return String(text ?? "").toLowerCase().normalize("NFD")
    .replace(/\p{Diacritic}/gu, "").replace(/\s+/g, " ").trim();
}

export function todaySP(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

function shift(ymd: string, days: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Desloca meses preservando o dia do mês e faz clamp no fim do mês. */
function shiftMonthsClamped(ymd: string, months: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const monthIndex = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonthZero = ((monthIndex % 12) + 12) % 12;
  const targetMonth = targetMonthZero + 1;
  const targetDay = Math.min(day, lastDayOfMonth(targetYear, targetMonth));
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

function parseMonthCount(token: string | null | undefined, min = 1, max = 24): number | null {
  const raw = String(token ?? "").trim();
  if (!raw) return null;
  const value = MONTH_COUNT_WORDS[raw] ?? Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function monthPeriod(year: number, month: number, today: string, complete: boolean): ResolvedPeriod {
  const mm = String(month).padStart(2, "0");
  const from = `${year}-${mm}-01`;
  const last = `${year}-${mm}-${String(lastDayOfMonth(year, month)).padStart(2, "0")}`;
  const to = complete ? last : (last > today && from <= today ? today : last);
  return {
    from, to, label: MONTH_LABELS[month - 1], matched: MONTH_LABELS[month - 1],
    complete: to === last, kind: "month",
  };
}

function rolling(days: number, today: string, label: string, matched: string): ResolvedPeriod {
  return { from: shift(today, -(days - 1)), to: today, label, matched, complete: true, kind: "rolling" };
}

/**
 * Resolve o período citado na mensagem. Retorna `null` quando o texto não
 * menciona período algum — nesse caso o chamador decide o default (nunca aqui).
 */
/** "até hoje / até agora / até o momento": FECHA a janela hoje. Não é o período "hoje". */
export const TO_DATE_QUALIFIER = /\bate\s+(?:o\s+dia\s+de\s+)?(?:hoje|agora|o\s+momento|aqui)\b/g;
/** "desde o dia 5", "a partir do dia 5": abre a janela no dia N do mês corrente e vai até hoje. */
export const SINCE_DAY = /\b(?:desde|a\s+partir\s+d[oe])\s+(?:o\s+)?dia\s+(\d{1,2})\b/;

export function resolvePeriodPt(text: string, now: Date = new Date()): ResolvedPeriod | null {
  const normalized = norm(text);
  if (!normalized) return null;
  // O qualificador de fim ("até hoje") sai do texto antes da busca de períodos: antes, o "hoje" dele
  // vencia "esse mês" e "quanto gastei esse mês até hoje" virava só o dia de hoje.
  const toDate = new RegExp(TO_DATE_QUALIFIER.source).test(normalized);
  const t = normalized.replace(TO_DATE_QUALIFIER, " ").replace(/\s+/g, " ").trim();
  const today = todaySP(now);
  const [year, month] = today.split("-").map(Number);

  const since = t.match(SINCE_DAY) ?? (toDate ? t.match(/\bdo\s+dia\s+(\d{1,2})\b/) : null);
  if (since) {
    const day = Number(since[1]);
    if (day >= 1 && day <= Number(today.slice(8, 10))) {
      const from = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      return { from, to: today, label: `dia ${day} até hoje`, matched: since[0], complete: false, kind: "range" };
    }
  }

  if (/\bhoje\b/.test(t)) return { from: today, to: today, label: "hoje", matched: "hoje", complete: true, kind: "day" };
  if (/\bontem\b/.test(t)) {
    const d = shift(today, -1);
    return { from: d, to: d, label: "ontem", matched: "ontem", complete: true, kind: "day" };
  }
  if (/\b(semana passada|ultima semana)\b/.test(t)) {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const thisMonday = shift(today, -((dow + 6) % 7));
    return { from: shift(thisMonday, -7), to: shift(thisMonday, -1), label: "semana passada", matched: "semana passada", complete: true, kind: "week" };
  }
  if (/\b(esta semana|essa semana|nesta semana|semana atual)\b/.test(t)) {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    return { from: shift(today, -((dow + 6) % 7)), to: today, label: "esta semana", matched: "esta semana", complete: false, kind: "week" };
  }
  if (/\b(?:mesmo periodo|mesmos dias) do mes (?:passado|anterior)\b/.test(t)) {
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const dayOfMonth = Number(today.slice(8, 10));
    const mm = String(prevMonth).padStart(2, "0");
    const cap = Math.min(dayOfMonth, lastDayOfMonth(prevYear, prevMonth));
    return {
      from: `${prevYear}-${mm}-01`, to: `${prevYear}-${mm}-${String(cap).padStart(2, "0")}`,
      label: "mesmos dias do mês anterior", matched: "mesmos dias do mes anterior",
      complete: false, kind: "range",
    };
  }
  // "Mês retrasado" = dois meses atrás (em 09/11: setembro). Antes caía em "qual período?" ou no mês corrente.
  if (/\b(mes retrasado|antepenultimo mes)\b/.test(t)) {
    const idx = year * 12 + (month - 1) - 2;
    const p = monthPeriod(Math.floor(idx / 12), (((idx % 12) + 12) % 12) + 1, today, true);
    return { ...p, label: "mês retrasado", matched: "mês retrasado" };
  }
  if (/\b(semana retrasada|antepenultima semana)\b/.test(t)) {
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const thisMonday = shift(today, -((dow + 6) % 7));
    return { from: shift(thisMonday, -14), to: shift(thisMonday, -8), label: "semana retrasada", matched: "semana retrasada", complete: true, kind: "week" };
  }
  if (/\b(mes passado|mes anterior)\b/.test(t)) {
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const p = monthPeriod(prevYear, prevMonth, today, true);
    return { ...p, label: "mês passado", matched: "mês passado" };
  }
  const lastMonths = t.match(new RegExp(`\\bultimos?\\s+(${MONTH_COUNT_TOKEN})\\s+meses?\\b`));
  if (lastMonths) {
    const count = parseMonthCount(lastMonths[1]);
    if (count) {
      return {
        // Janela móvel em MESES de calendário: preserva o dia do mês. Em
        // 18/09, "últimos 3 meses" começa em 18/06 — nunca em 01/06.
        // A decomposição mensal é resolvida por resolveTimeAspectPt quando a
        // intenção pede buckets mensais (ex.: gráfico dos últimos 4 meses).
        from: shiftMonthsClamped(today, -count), to: today,
        label: `últimos ${count} meses`, matched: lastMonths[0], complete: false, kind: "range",
      };
    }
  }
  const rollingDays = t.match(/\bultimos?\s+(\d{1,3})\s+dias\b/);
  if (rollingDays) {
    const days = Math.max(1, Math.min(730, Number(rollingDays[1])));
    return rolling(days, today, `últimos ${days} dias`, rollingDays[0]);
  }
  // Janela à frente ("nos próximos 10 dias"): de hoje até hoje+N-1. Sem isso a pergunta
  // virava "qual período?" mesmo com a janela dita por extenso.
  const forwardDays = t.match(/\bproximos?\s+(\d{1,3})\s+dias\b/);
  if (forwardDays) {
    const days = Math.max(1, Math.min(365, Number(forwardDays[1])));
    return {
      from: today, to: shift(today, days - 1), label: `próximos ${days} dias`, matched: forwardDays[0],
      complete: false, kind: "range",
    };
  }
  if (/\b(comeco|inicio) do mes\b/.test(t)) {
    return {
      from: `${year}-${String(month).padStart(2, "0")}-01`, to: shift(`${year}-${String(month).padStart(2, "0")}-01`, 9),
      label: "começo do mês", matched: "começo do mês", complete: true, kind: "range",
    };
  }

  // Intervalo de meses nomeados ("de junho a setembro", "entre julho e setembro de 2026").
  // Antes só o primeiro mês era lido e a janela virava "junho" — número errado em silêncio.
  const monthAlt = MONTH_LABELS.join("|");
  // Conector "e" só vale depois de "entre": "julho e setembro" são DOIS meses, não um intervalo.
  const monthRange = t.match(new RegExp(
    `\\b(${monthAlt})(?:\\s+de)?(?:\\s+(20\\d{2}))?\\s+(?:a|ate|ao)\\s+(${monthAlt})(?:\\s+de)?(?:\\s+(20\\d{2}))?\\b`,
  )) ?? t.match(new RegExp(
    `\\bentre\\s+(${monthAlt})(?:\\s+de)?(?:\\s+(20\\d{2}))?\\s+e\\s+(${monthAlt})(?:\\s+de)?(?:\\s+(20\\d{2}))?\\b`,
  ));
  if (monthRange) {
    const m1 = MONTHS[monthRange[1]];
    const m2 = MONTHS[monthRange[3]];
    const y2 = Number(monthRange[4] ?? 0) || (m2 > month ? year - 1 : year);
    const y1 = Number(monthRange[2] ?? 0) || (m1 > m2 ? y2 - 1 : y2);
    if (y1 * 12 + m1 < y2 * 12 + m2) {
      const first = `${y1}-${String(m1).padStart(2, "0")}-01`;
      const last = `${y2}-${String(m2).padStart(2, "0")}-${String(lastDayOfMonth(y2, m2)).padStart(2, "0")}`;
      const to = last > today && first <= today ? today : last;
      return {
        from: first, to, label: `${monthRange[1]} a ${monthRange[3]}`, matched: monthRange[0],
        complete: to === last, kind: "range",
      };
    }
  }

  const namedMonth = MONTH_LABELS.find((name) => new RegExp(`\\b${name}\\b`).test(t));
  if (namedMonth) {
    const m = MONTHS[namedMonth];
    const explicitYear = Number(t.match(new RegExp(`${namedMonth}(?:\\s+de)?\\s+(20\\d{2})`))?.[1] ?? 0);
    const targetYear = explicitYear || (m > month ? year - 1 : year);
    const wantsComplete = /\b(mes inteiro|inteiro|fechado|completo|todo o mes)\b/.test(t);
    const isCurrentMonth = targetYear === year && m === month;
    return monthPeriod(targetYear, m, today, wantsComplete || !isCurrentMonth);
  }

  if (/\b(este mes|esse mes|neste mes|nesse mes|mes atual|no mes)\b/.test(t)) {
    const p = monthPeriod(year, month, today, /\b(mes inteiro|todo o mes)\b/.test(t));
    return { ...p, label: "este mês", matched: "este mês" };
  }
  if (toDate) {
    const p = monthPeriod(year, month, today, false);
    return { ...p, label: "este mês até hoje", matched: "até hoje" };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Aspecto temporal (`time_aspect.v1`) — o que faltava para diferenciar
// "quanto gastei com alimentação?" (mês corrente, parcial, soma) de
// "quanto eu gasto com alimentação por mês?" (hábito, meses fechados, mediana).
// ---------------------------------------------------------------------------

export type TimeAspectName =
  | "point_in_time" | "mtd" | "calendar" | "rolling"
  | "last_n_complete" | "habitual" | "projection" | "trend";

export type ResolvedTimeAspect = {
  aspect: TimeAspectName;
  from: string | null;
  to: string | null;
  n: number | null;
  exclude_partial: boolean;
  grain: "none" | "day" | "month";
  reduce: "none" | "sum" | "typical" | "mean" | "median" | "rate";
  label: string;
  matched: string;
  /** Premissa a declarar na resposta ("Nos últimos 6 meses completos..."). */
  assumption: string | null;
  /** Verdadeiro quando o texto não permite escolher sem adivinhar. */
  ambiguous: boolean;
};

/** Janela de N meses de calendário FECHADOS, mês corrente excluído. */
export function lastCompleteMonths(n: number, now: Date = new Date()): { from: string; to: string } {
  const today = todaySP(now);
  const [year, month] = today.split("-").map(Number);
  const endMonth = month === 1 ? 12 : month - 1;
  const endYear = month === 1 ? year - 1 : year;
  const to = `${endYear}-${String(endMonth).padStart(2, "0")}-${String(lastDayOfMonth(endYear, endMonth)).padStart(2, "0")}`;
  const startIndex = endYear * 12 + (endMonth - 1) - (n - 1);
  const startYear = Math.floor(startIndex / 12);
  const startMonth = (startIndex % 12) + 1;
  return { from: `${startYear}-${String(startMonth).padStart(2, "0")}-01`, to };
}

const HABITUAL_RX =
  /\b(por mes|ao mes|mensalmente|em media por mes|normalmente|costumo|de habito|habitualmente|tipicamente|em geral|todo mes|cada mes)\b/;
const MEAN_RX = /\b(media|media mensal|na media)\b/;
const MEDIAN_RX = /\b(mediana|tipico|padrao|habitual)\b/;
const PROJECTION_RX =
  /\b(fechamento|projecao|ate o fim do mes|ate o final do mes|final do mes|(vou|devo|deve|vai) fechar)\b/;
const TREND_RX = /\b(evolu(cao|ção)|tendencia|trajetoria|ao longo do tempo|mes a mes|mes por mes|em cada mes|separad[oa] por mes|quebrad[oa] por mes|separ(e|a|ar) por mes|mostr(e|ar) por mes|trag(a|zer) por mes|list(e|ar) por mes|quebr(e|ar) por mes)\b/;
const MONTHLY_RATE_RX = /\b(por mes|ao mes|cada mes)\b/;
const FACTUAL_MONTHLY_VERB_RX = /\b(gastei|recebi|paguei|desembolsei|foi|ficou|deu|somei|somou|totalizei)\b/;
const VISUAL_RX = /\b(grafico|graficos|chart|charts|visualizacao|visualizar|visualiza|plote|plotar|plota|barras?|colunas?)\b/;
const DAILY_GRAIN_RX = /\b(dia a dia|por dia|diari[oa]s?|diariamente)\b/;

export const HABITUAL_WINDOW_MONTHS = 6;

/**
 * Resolve o ASPECTO temporal da pergunta. Nunca chuta: quando o texto não
 * permite decidir entre hábito e recorte pontual, devolve `ambiguous`.
 */
export function resolveTimeAspectPt(text: string, now: Date = new Date()): ResolvedTimeAspect {
  const t = norm(text);
  const explicitPeriod = resolvePeriodPt(text, now);

  const explicitMonthWindow = t.match(new RegExp(`\\bultimos?\\s+(${MONTH_COUNT_TOKEN})\\s+meses?\\b`));
  const explicitMonthCount = explicitMonthWindow ? parseMonthCount(explicitMonthWindow[1]) : null;
  const visualMonthlyBuckets = Boolean(explicitMonthCount)
    && VISUAL_RX.test(t)
    && !DAILY_GRAIN_RX.test(t);
  // Historical/factual past + "por mês" + explicit N-month window means a
  // decomposition into N calendar buckets, not the habitual 6-month statistic.
  // The same applies to an explicit chart over N months: absent an explicit
  // daily grain, the natural visual grain is one calendar bucket per month.
  // Present-tense "quanto gasto por mês" remains habitual below.
  if (explicitMonthCount && (
    (MONTHLY_RATE_RX.test(t) && FACTUAL_MONTHLY_VERB_RX.test(t))
    || visualMonthlyBuckets
  )) {
    const wantsComplete = /\b(completos?|fechados?)\b/.test(t);
    if (wantsComplete) {
      const w = lastCompleteMonths(explicitMonthCount, now);
      return {
        aspect: "trend", from: w.from, to: w.to, n: explicitMonthCount, exclude_partial: true,
        grain: "month", reduce: "none", label: `últimos ${explicitMonthCount} meses completos, por mês`,
        matched: explicitMonthWindow?.[0] ?? "", assumption: null, ambiguous: false,
      };
    }
    const shifted = shiftMonthsClamped(todaySP(now), -(explicitMonthCount - 1));
    return {
      aspect: "trend", from: shifted.slice(0, 7) + "-01", to: todaySP(now),
      n: explicitMonthCount, exclude_partial: false, grain: "month", reduce: "none",
      label: `últimos ${explicitMonthCount} meses, mês a mês`, matched: explicitMonthWindow?.[0] ?? "",
      assumption: null, ambiguous: false,
    };
  }

  if (TREND_RX.test(t)) {
    const requested = t.match(new RegExp("\\bultimos?\\s+(" + MONTH_COUNT_TOKEN + ")\\s+meses?\\b"));
    const count = requested ? parseMonthCount(requested[1]) : null;
    if (count) {
      const wantsComplete = /\b(completos?|fechados?)\b/.test(t);
      if (wantsComplete) {
        const w = lastCompleteMonths(count, now);
        return {
          aspect: "trend", from: w.from, to: w.to, n: count, exclude_partial: true,
          grain: "month", reduce: "none", label: "últimos " + count + " meses completos", matched: requested?.[0] ?? "",
          assumption: null, ambiguous: false,
        };
      }
      const shifted = shiftMonthsClamped(todaySP(now), -(count - 1));
      const from = shifted.slice(0, 7) + "-01";
      const to = todaySP(now);
      return {
        aspect: "trend", from, to, n: count, exclude_partial: false,
        grain: "month", reduce: "none", label: "últimos " + count + " meses, mês a mês", matched: requested?.[0] ?? "",
        assumption: null, ambiguous: false,
      };
    }
    const window = explicitPeriod ?? { ...lastCompleteMonths(HABITUAL_WINDOW_MONTHS, now), label: "últimos 6 meses completos", matched: "", complete: true, kind: "range" as const };
    return {
      aspect: "trend", from: window.from, to: window.to, n: null, exclude_partial: false,
      grain: "month", reduce: "none", label: window.label, matched: window.matched ?? "",
      assumption: null, ambiguous: false,
    };
  }

  if (PROJECTION_RX.test(t)) {
    const p = currentMonthPeriod(now);
    return {
      aspect: "projection", from: p.from, to: p.to, n: null, exclude_partial: false,
      grain: "none", reduce: "sum", label: "fechamento deste mês", matched: "",
      assumption: "Projeção do fechamento deste mês.", ambiguous: false,
    };
  }

  // Janela EXPLÍCITA de vários meses + "por mês": decomposição em buckets mensais
  // dessa janela (série), não a estatística habitual dos últimos 6 meses.
  if (explicitPeriod && explicitPeriod.kind === "range"
    && explicitPeriod.from.slice(0, 7) !== explicitPeriod.to.slice(0, 7)
    && (MONTHLY_RATE_RX.test(t) || HABITUAL_RX.test(t))) {
    return {
      aspect: "trend", from: explicitPeriod.from, to: explicitPeriod.to, n: null, exclude_partial: false,
      grain: "month", reduce: "none", label: explicitPeriod.label, matched: explicitPeriod.matched ?? "",
      assumption: null, ambiguous: false,
    };
  }

  // Mês nomeado + verbo no passado ("quanto gastei com mercado em novembro? tô gastando mais que ganho todo mês"):
  // a pergunta é o total daquele mês. O "todo mês" de uma frase solta ao lado não transforma o pedido em hábito;
  // antes virava a mediana de 6 meses apresentada como se fosse novembro (rodada de 29/12, Q17).
  const namedPastMonth = explicitPeriod?.kind === "month" && explicitPeriod.complete && FACTUAL_MONTHLY_VERB_RX.test(t);

  // Hábito: "por mês", "normalmente", "costumo". Sempre meses fechados.
  if ((HABITUAL_RX.test(t) && !namedPastMonth) || (MEDIAN_RX.test(t) && !explicitPeriod)) {
    const n = HABITUAL_WINDOW_MONTHS;
    const w = lastCompleteMonths(n, now);
    const wantsMean = MEAN_RX.test(t) && !MEDIAN_RX.test(t);
    return {
      aspect: "habitual", from: w.from, to: w.to, n, exclude_partial: true,
      grain: "month", reduce: wantsMean ? "mean" : "typical",
      label: `últimos ${n} meses completos`, matched: t.match(HABITUAL_RX)?.[0] ?? "",
      assumption: `Nos últimos ${n} meses completos (mês corrente fora da conta).`,
      ambiguous: false,
    };
  }

  // "média mensal dos últimos N meses" → janela fechada explícita com mean.
  if (MEAN_RX.test(t)) {
    const declared = t.match(new RegExp(`\\bultimos?\\s+(${MONTH_COUNT_TOKEN})\\s+meses?\\b`));
    const parsed = parseMonthCount(declared?.[1], 2, 12);
    const n = parsed ?? HABITUAL_WINDOW_MONTHS;
    const w = lastCompleteMonths(n, now);
    return {
      aspect: "last_n_complete", from: w.from, to: w.to, n, exclude_partial: true,
      grain: "month", reduce: "mean", label: `últimos ${n} meses completos`,
      matched: t.match(MEAN_RX)?.[0] ?? "",
      assumption: `Média dos últimos ${n} meses completos.`, ambiguous: false,
    };
  }

  if (explicitPeriod) {
    const isCurrentPartial = !explicitPeriod.complete && explicitPeriod.kind === "month";
    return {
      aspect: explicitPeriod.kind === "rolling" ? "rolling" : isCurrentPartial ? "mtd" : "calendar",
      from: explicitPeriod.from, to: explicitPeriod.to,
      n: explicitPeriod.kind === "rolling"
        ? Math.round((new Date(`${explicitPeriod.to}T12:00:00Z`).getTime() - new Date(`${explicitPeriod.from}T12:00:00Z`).getTime()) / 86400000) + 1
        : null,
      exclude_partial: false, grain: "none", reduce: "sum",
      label: explicitPeriod.label, matched: explicitPeriod.matched,
      assumption: isCurrentPartial ? "Este mês até hoje (parcial)." : null,
      ambiguous: false,
    };
  }

  // Sem período e sem marcador de hábito: MTD é uma ESCOLHA, não um fato.
  const p = currentMonthPeriod(now);
  return {
    aspect: "mtd", from: p.from, to: p.to, n: null, exclude_partial: false,
    grain: "none", reduce: "sum", label: "este mês até hoje", matched: "",
    assumption: "Este mês até hoje (parcial).", ambiguous: true,
  };
}

/** Período padrão quando a mensagem não cita nenhum: mês em curso. */

export function currentMonthPeriod(now: Date = new Date()): ResolvedPeriod {
  const today = todaySP(now);
  const [year, month] = today.split("-").map(Number);
  const p = monthPeriod(year, month, today, false);
  return { ...p, label: "este mês", matched: "" };
}

/**
 * Resolve as expressões temporais pelo PAPEL que exercem na pergunta.
 * Uma referência introduzida por "comparado/versus" nunca substitui o
 * período principal. Esse contrato é a fonte única para planner e telemetria.
 */
export function resolvePeriodRolesPt(text: string, now: Date = new Date()): PeriodRoleContract {
  const raw = String(text ?? "");
  const normalized = norm(raw);

  const namedPair = normalized.match(new RegExp(`\\b(${MONTH_LABELS.join("|")})(?:\\s+de\\s+(20\\d{2}))?\\s+(?:comparad[oa]s?\\s+(?:a|com)|versus|vs)\\s+(?:o\\s+)?(${MONTH_LABELS.join("|")})(?:\\s+de\\s+(20\\d{2}))?\\b`));
  if (namedPair) {
    const currentText = `${namedPair[1]}${namedPair[2] ? ` de ${namedPair[2]}` : ""}`;
    const comparisonText = `${namedPair[3]}${namedPair[4] ? ` de ${namedPair[4]}` : ""}`;
    const current = resolvePeriodPt(currentText, now) ?? currentMonthPeriod(now);
    const comparison = resolvePeriodPt(comparisonText, now);
    return {
      current_period: current,
      comparison_period: comparison ? { from: comparison.from, to: comparison.to, label: comparison.label } : null,
      comparison_basis: "calendar_previous_month",
      source_span: { current: currentText, comparison: comparisonText },
    };
  }

  // Marcadores explícitos do período principal têm precedência sobre qualquer
  // expressão comparativa presente mais cedo ou mais tarde na frase.
  const currentSpan = normalized.match(/\b(este mes|esse mes|neste mes|nesse mes|mes atual|mes em curso)\b/)?.[0] ?? null;
  const comparisonSpan = normalized.match(/\b(mesmo periodo (?:do|de) mes (?:passado|anterior)|mesmo recorte (?:do|de) mes (?:passado|anterior)|mes passado|mes anterior)\b/)?.[0] ?? null;
  const hasComparisonConnector = /\b(compar\w*|versus|vs|em relacao|contra)\b/.test(normalized)
    || /\bmesmo (?:periodo|recorte)\b/.test(normalized);

  const current = currentSpan
    ? (resolvePeriodPt(currentSpan, now) ?? currentMonthPeriod(now))
    : comparisonSpan && hasComparisonConnector
      ? currentMonthPeriod(now)
      : (resolvePeriodPt(raw, now) ?? currentMonthPeriod(now));

  if (comparisonSpan && hasComparisonConnector) {
    return {
      current_period: current,
      comparison_period: samePeriodPreviousMonth(current),
      comparison_basis: "calendar_previous_month",
      source_span: { current: currentSpan ?? "período atual implícito", comparison: comparisonSpan },
    };
  }

  if (/\b(?:periodo|janela) imediatamente anterior\b/.test(normalized) || /\bcomparad[oa]s? ao periodo anterior\b/.test(normalized)) {
    return {
      current_period: current,
      comparison_period: comparablePrevious(current),
      comparison_basis: "preceding_window",
      source_span: { current: currentSpan ?? current.matched, comparison: "período imediatamente anterior" },
    };
  }

  return {
    current_period: current,
    comparison_period: null,
    comparison_basis: null,
    source_span: { current: currentSpan ?? current.matched, comparison: null },
  };
}

/** Período anterior comparável (mesma duração, imediatamente antes). */
export function comparablePrevious(period: { from: string; to: string }): { from: string; to: string } {
  const days = Math.max(1, Math.round(
    (Date.parse(`${period.to}T12:00:00Z`) - Date.parse(`${period.from}T12:00:00Z`)) / 86_400_000,
  ) + 1);
  return { from: shift(period.from, -days), to: shift(period.from, -1) };
}

/** Mesmo recorte deslocado um mês calendário, com clamp no fim do mês. */
export function samePeriodPreviousMonth(period: { from: string; to: string }): { from: string; to: string } {
  const move = (iso: string): string => {
    const [year, month, day] = iso.split("-").map(Number);
    const targetMonthIndex = month - 2;
    const lastDay = new Date(Date.UTC(year, targetMonthIndex + 1, 0)).getUTCDate();
    const target = new Date(Date.UTC(year, targetMonthIndex, Math.min(day, lastDay)));
    return target.toISOString().slice(0, 10);
  };
  return { from: move(period.from), to: move(period.to) };
}
