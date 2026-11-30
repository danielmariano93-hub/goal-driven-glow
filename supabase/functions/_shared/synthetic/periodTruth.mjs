// Evidence-grounded temporal grading for synthetic agent evaluations.
// A financial amount alone is not a valid answer to a time-bound question.
// The evaluator checks the *actual executed tool windows* independently of
// the natural-language response and of the interpreter's own contract.
const pad = (n) => String(n).padStart(2, "0");
const windowKey = (w) => w && typeof w.from === "string" && typeof w.to === "string"
  ? `${w.from}..${w.to}` : null;

export function expectedComparisonWindows(today, mode = "same_days") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today ?? ""))) return null;
  const date = new Date(`${today}T12:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== today) return null;
  const year = date.getUTCFullYear(), month = date.getUTCMonth() + 1;
  const py = month === 1 ? year - 1 : year;
  const pm = month === 1 ? 12 : month - 1;
  const previousEnd = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const current = { from: `${year}-${pad(month)}-01`, to: today };
  const baseline = {
    from: `${py}-${pad(pm)}-01`,
    to: `${py}-${pad(pm)}-${pad(mode === "previous_full_month" ? previousEnd : Math.min(date.getUTCDate(), previousEnd))}`,
  };
  return { current, baseline };
}

export function gradeExecutedComparison({ tool_calls = [], today, mode = "same_days" } = {}) {
  const expected = expectedComparisonWindows(today, mode);
  if (!expected) return { verdict: "UNVERIFIED", why: "data de referência inválida" };
  const comparisons = (Array.isArray(tool_calls) ? tool_calls : [])
    .filter((call) => call?.tool_name === "compare_periods" && call?.ok === true);
  if (!comparisons.length) return { verdict: "UNVERIFIED", why: "não há execução compare_periods comprovada" };
  const expectedSet = [windowKey(expected.current), windowKey(expected.baseline)].sort();
  const allMatch = comparisons.every((call) => {
    const observed = [windowKey(call.args?.period_a), windowKey(call.args?.period_b)];
    return observed.every(Boolean) && observed.sort().every((key, index) => key === expectedSet[index]);
  });
  if (allMatch) {
    return { verdict: "CORRECT", why: "todas as janelas executadas conferem com o gabarito independente" };
  }
  const observed = comparisons.map((call) => [
    windowKey(call.args?.period_a) ?? "ausente",
    windowKey(call.args?.period_b) ?? "ausente",
  ].join(" vs ")).join("; ");
  return {
    verdict: "WRONG",
    why: `janelas executadas divergentes: ${observed}; esperado: ${expectedSet.join(" vs ")}`,
  };
}

/**
 * Gabarito independente da janela de uma pergunta de período único, a partir do "hoje" da rodada (AAAA-MM-DD).
 * spec: "M1" (mês passado inteiro), "M2", "M3", "D15:M1" (dia 1 a 15 do mês passado), "MTD" (mês até hoje).
 * Aritmética só de inteiros: não depende do fuso do processo.
 */
export function expectedWindow(today, spec) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today ?? ""))) return null;
  const [y, m] = today.split("-").map(Number);
  const monthBack = (n) => { const idx = y * 12 + (m - 1) - n; return [Math.floor(idx / 12), (idx % 12) + 1]; };
  const last = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  if (spec === "MTD") return { from: `${today.slice(0, 7)}-01`, to: today };
  const d15 = /^D15:M(\d)$/.exec(String(spec));
  if (d15) { const [yy, mm] = monthBack(Number(d15[1])); return { from: `${yy}-${pad(mm)}-01`, to: `${yy}-${pad(mm)}-15` }; }
  const whole = /^M(\d)$/.exec(String(spec));
  if (whole) { const [yy, mm] = monthBack(Number(whole[1])); return { from: `${yy}-${pad(mm)}-01`, to: `${yy}-${pad(mm)}-${pad(last(yy, mm))}` }; }
  return null;
}

/** Todas as janelas {from,to} que as ferramentas executaram (em qualquer nível dos argumentos). */
export function executedWindows(tool_calls = []) {
  const out = [];
  const walk = (v, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 4) return;
    if (typeof v.from === "string" && typeof v.to === "string" && /^\d{4}-\d{2}-\d{2}/.test(v.from) && /^\d{4}-\d{2}-\d{2}/.test(v.to)) {
      out.push({ from: v.from.slice(0, 10), to: v.to.slice(0, 10) });
    }
    for (const child of Object.values(v)) walk(child, depth + 1);
  };
  for (const call of Array.isArray(tool_calls) ? tool_calls : []) if (call?.ok === true) walk(call.args);
  return out;
}

/**
 * Asserção de trajetória para período único: CORRECT se alguma ferramenta executou exatamente a janela do gabarito;
 * WRONG se nenhuma janela executada sequer toca o gabarito (calculou outro período, o caso P06); UNVERIFIED quando
 * não há janela visível ou só há janelas que se sobrepõem sem bater.
 */
export function gradeExecutedWindow({ tool_calls = [], today, spec } = {}) {
  const expected = expectedWindow(today, spec);
  if (!expected) return { verdict: "UNVERIFIED", why: "gabarito de janela indisponível" };
  const windows = executedWindows(tool_calls);
  if (!windows.length) return { verdict: "UNVERIFIED", why: "nenhuma janela executada visível" };
  const want = windowKey(expected);
  if (windows.some((w) => windowKey(w) === want)) return { verdict: "CORRECT", why: `janela executada ${want}` };
  const overlaps = windows.some((w) => w.from <= expected.to && w.to >= expected.from);
  const seen = [...new Set(windows.map(windowKey))].join("; ");
  return overlaps
    ? { verdict: "UNVERIFIED", why: `janelas executadas ${seen} não batem exatamente com ${want}` }
    : { verdict: "WRONG", why: `calculou outro período: ${seen}; esperado ${want}` };
}
