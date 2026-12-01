// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Ledger canônico (`ledger_columns.v1`): a ÚNICA lista de colunas de lançamento que motor, Home, relatório, Nino e
// insights leem. Causa-raiz que fecha (família A): cada superfície tinha a sua lista; faltando colunas contábeis
// (parcela, competência, estorno), o mesmo mês dava números diferentes em telas diferentes (teto de R$ 779,
// meta de doação ausente no retrato do servidor).
//
// Regra: só colunas reais de `public.transactions` (a guarda `check-tx-selects` confere com os tipos gerados).

export const LEDGER_COLUMN_LIST = [
  "id", "user_id", "account_id", "category_id", "type", "status", "amount",
  "occurred_at", "description", "notes", "emotional_trigger", "transfer_group_id",
  "created_at", "origin", "payment_method", "credit_card_id", "installment_number",
  "installments_total", "purchase_date", "competence_date", "economic_competence_date", "installment_anticipated",
  "purchase_group_id", "settles_card_id", "raw_description", "movement_kind", "friendly_description",
  "shared_expense_id", "split_transaction_role", "category_confidence",
  "category_source", "category_reason", "posted_at", "posted_at_source",
  "source_document_id", "behavioral_day", "behavior_date_source", "behavior_date_confidence",
  "investment_id", "superseded_by", "supersede_reason", "refund_of_transaction_id", "merchant_name",
  "local_occurred_at", "donation_goal_id",
] as const;

export type LedgerColumn = typeof LEDGER_COLUMN_LIST[number];

/** Forma pronta para `.select(...)`. */
export const LEDGER_COLUMNS = LEDGER_COLUMN_LIST.join(",");

/**
 * Colunas sem as quais um número financeiro sai errado: data de compra e de competência (fatura), parcela e grupo
 * da compra (parcelas antigas), estorno, transferência, pagamento de fatura, tipo de movimento e meta de doação.
 * Toda leitura que calcula valor precisa de TODAS elas.
 */
export const ACCOUNTING_COLUMNS: readonly LedgerColumn[] = [
  "id", "type", "status", "amount", "occurred_at", "category_id", "account_id",
  "payment_method", "credit_card_id", "purchase_date", "competence_date", "economic_competence_date",
  "installment_number", "installments_total", "installment_anticipated", "purchase_group_id",
  "refund_of_transaction_id", "transfer_group_id", "settles_card_id", "movement_kind", "investment_id",
  "donation_goal_id",
];
