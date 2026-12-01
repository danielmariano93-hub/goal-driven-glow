import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import columns from "./fixtures/db-public-columns.json";

// Fase 5 (deriva de schema): todo `.from("tabela").select("a,b,c")` literal só pode pedir colunas que existem no
// banco. Coluna inexistente derruba a leitura inteira no PostgREST (erro 42703) e a tela/ferramenta falha ou cai em
// caminho alternativo em silêncio. Foi assim com o Pulso (`active`), o primeiro nome no Nino (`full_name`) e o convite
// de meta compartilhada (`owner_user_id`).
//
// A foto das colunas (`fixtures/db-public-columns.json`) vem de information_schema do banco de produção. Migração que
// cria coluna nova: atualize a foto no mesmo PR.

const REAL = columns as Record<string, string[]>;
const SELECT_RE = /from\(\s*["']([a-z_][a-z0-9_]*)["']\s*\)\s*\.select\(\s*["'`]([^"'`]*)["'`]/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const p = path.join(dir, entry);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs)$/.test(entry) && !/\.test\./.test(entry)) out.push(p);
  }
  return out;
}

describe("colunas pedidas existem no banco", () => {
  it("a foto do banco tem as tabelas principais", () => {
    for (const t of ["transactions", "accounts", "categories", "debts", "profiles", "outbound_messages"]) expect(REAL[t], t).toBeTruthy();
  });
  it("nenhum select literal pede coluna inexistente", () => {
    const bad: string[] = [];
    for (const file of [...walk("src"), ...walk("supabase/functions"), ...walk("scripts")]) {
      const source = fs.readFileSync(file, "utf8");
      for (const m of source.matchAll(SELECT_RE)) {
        const [, table, list] = m;
        const cols = REAL[table];
        if (!cols) continue; // tabela fora do schema public ou view de outro schema
        if (/[()*:!${}]/.test(list)) continue; // embeds, aliases, curingas e templates ficam fora
        for (const c of list.split(",").map((x) => x.trim()).filter(Boolean)) {
          if (!cols.includes(c)) bad.push(`${file}: ${table}.${c}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
