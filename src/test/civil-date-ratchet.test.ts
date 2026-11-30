import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import baseline from "./fixtures/local-date-baseline.json";

// Catraca de datas civis: datas do Nino são "AAAA-MM-DD" de São Paulo. Montar `new Date(ano, mês, dia)` ou ler
// getMonth()/getDate() usa o fuso do SERVIDOR (UTC em produção) e já trocou dia e mês em respostas. O legado
// conhecido está congelado na linha de base; nenhum arquivo pode ganhar ocorrências novas. Ao converter um arquivo
// para civilDate/ninoClock, reduza o número dele aqui.
const ROOTS = [
  "src/lib/engine",
  "supabase/functions/_shared/agent",
  "supabase/functions/_shared/time",
  "supabase/functions/_shared/analytics",
  "supabase/functions/_shared/insights",
  "supabase/functions/_shared/engine",
];
const RX = /new Date\((?!\s*Date\.UTC)\s*[^)"'`\s][^)]*,|\.(getFullYear|getMonth|getDate|getDay|getHours|setDate|setMonth|setFullYear)\(/g;

function scan(): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) { walk(p); continue; }
      if (!p.endsWith(".ts")) continue;
      let n = 0;
      for (const line of fs.readFileSync(p, "utf8").split("\n")) {
        const t = line.trim();
        if (t.startsWith("//") || t.startsWith("*")) continue;
        n += (line.match(RX) || []).length;
      }
      if (n) out[p.split(path.sep).join("/")] = n;
    }
  };
  ROOTS.forEach(walk);
  return out;
}

describe("catraca de datas no fuso local", () => {
  it("nenhum arquivo ganhou construção/leitura de data no fuso do servidor", () => {
    const base = baseline as Record<string, number>;
    const grew = Object.entries(scan()).filter(([file, n]) => n > (base[file] ?? 0)).map(([file, n]) => `${file}: ${base[file] ?? 0} → ${n}`);
    expect(grew, "use civilDate.ts / ninoClock.ts em vez de new Date(a, m, d) e getMonth()/getDate()").toEqual([]);
  });
});
