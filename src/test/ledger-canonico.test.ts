import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import baseline from "./fixtures/ledger-partial-reads-baseline.json";
import { collectTransactionSelects, transactionColumns } from "../../scripts/check-tx-selects.mjs";
import { ACCOUNTING_COLUMNS, LEDGER_COLUMN_LIST, LEDGER_COLUMNS } from "@/lib/engine/ledgerColumns";
import { TX_COLUMNS as APP_TX_COLUMNS } from "@/lib/db/finance";

// Fase 4 (camada única): o mesmo mês não pode dar números diferentes em telas diferentes por causa de colunas
// faltando numa leitura. Os motores que calculam valor leem o ledger canônico.

const CANONICAL_READERS = [
  "supabase/functions/_shared/derived/txColumns.ts",            // Home (retrato do servidor), fatos derivados
  "supabase/functions/_shared/engine/metrics.ts",               // retrato do agente (10 consumidores)
  "supabase/functions/_shared/agent/tools.ts",                  // analyze_spending
  "supabase/functions/_shared/agent/engineToolsImpl.ts",        // spending_aggregate
  "supabase/functions/_shared/insights/executive/load.ts",      // relatório Meu mês
  "supabase/functions/_shared/agent/core/handlers/MonthlySeriesHandler.ts",
  "supabase/functions/_shared/agent/core/handlers/TypicalMonthlyHandler.ts",
  "supabase/functions/_shared/spendingGoals/runtime.ts",        // metas por categoria
];

describe("ledger canônico", () => {
  it("só tem colunas reais e contém todas as colunas contábeis", () => {
    const real = transactionColumns();
    expect(LEDGER_COLUMN_LIST.filter((c) => !real.has(c))).toEqual([]);
    expect(ACCOUNTING_COLUMNS.filter((c) => !(LEDGER_COLUMN_LIST as readonly string[]).includes(c))).toEqual([]);
    expect(new Set(LEDGER_COLUMN_LIST).size).toBe(LEDGER_COLUMN_LIST.length);
  });
  it("app e servidor leem a MESMA lista", () => {
    expect(APP_TX_COLUMNS).toBe(LEDGER_COLUMNS);
    const server = readFileSync("supabase/functions/_shared/finance-core/ledgerColumns.ts", "utf8");
    for (const c of LEDGER_COLUMN_LIST) expect(server, c).toContain(`"${c}"`);
  });
  it("os motores que calculam valor leem o ledger canônico", () => {
    for (const file of CANONICAL_READERS) {
      expect(readFileSync(file, "utf8"), file).toMatch(/=\s*LEDGER_COLUMNS;/);
    }
  });
  it("nenhuma leitura NOVA de valores sem as colunas contábeis (catraca)", () => {
    const partial = new Set<string>();
    for (const s of collectTransactionSelects()) {
      if (!s.columns.includes("amount")) continue;
      if (ACCOUNTING_COLUMNS.some((c) => !s.columns.includes(c))) partial.add(s.file);
    }
    const added = [...partial].filter((f) => !(baseline as string[]).includes(f));
    expect(added, "leia LEDGER_COLUMNS (src/lib/engine/ledgerColumns.ts) em vez de uma lista própria").toEqual([]);
  });
});
