// GERADO POR scripts/sync-finance-core.mjs — NÃO EDITAR À MÃO.
// Fonte canônica: src/lib/engine/<module>.ts (finance_contract.v4)
// Contrato de autonomia (`autonomy_contract.v1`) — função pura.
//
// Toda ação do Nino, venha do chat, do proativo ou de um motor em segundo plano, tem um NÍVEL:
//   A0 informar · A1 propor e confirmar · A2 executar com desfazer · A3 executar dentro de um teto.
// Mover dinheiro (pagar, transferir, aportar, dividir) e apagar nunca passam de A1.
// A autonomia é conquistada: a concessão sobe só com o "sim" da pessoa depois de aceites seguidos e cai com um
// desfazer. Documento: docs/nino-autonomia-refinamento.md (frente E1).

export const AUTONOMY_CONTRACT_VERSION = "autonomy_contract.v1";

export type AutonomyLevel = "A0" | "A1" | "A2" | "A3";
const RANK: Record<AutonomyLevel, number> = { A0: 0, A1: 1, A2: 2, A3: 3 };

export type AutonomyOrigin = "user_request" | "proactive" | "background";

export type CatalogEntry = {
  /** Nível quando ninguém concedeu nada. */
  default_level: AutonomyLevel;
  /** Teto absoluto para a ação, qualquer que seja a concessão. */
  max_level: AutonomyLevel;
  /** Mexe em dinheiro real ou em terceiros: nunca automático. */
  money_movement: boolean;
  /** Como se desfaz (null = compensação manual). */
  undo: "delete_created" | "restore_previous" | "restore_snapshot" | null;
  /** Em A3, teto relativo (ex.: 0,10 = até 10% do limite atual). */
  a3_cap_share?: number;
};

/** Catálogo inicial. Ação desconhecida = A1 (nunca executa sem confirmação). */
export const AUTONOMY_CATALOG: Record<string, CatalogEntry> = {
  "transaction.create": { default_level: "A1", max_level: "A2", money_movement: false, undo: "delete_created" },
  "transaction.update": { default_level: "A1", max_level: "A2", money_movement: false, undo: "restore_previous" },
  "transaction.recategorize": { default_level: "A1", max_level: "A2", money_movement: false, undo: "restore_previous" },
  "transaction.delete": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_snapshot" },
  "reminder.create": { default_level: "A1", max_level: "A2", money_movement: false, undo: "delete_created" },
  "fixed_bill.mark": { default_level: "A1", max_level: "A2", money_movement: false, undo: "restore_previous" },
  "spending_goal.adjust": { default_level: "A1", max_level: "A3", money_movement: false, undo: "restore_previous", a3_cap_share: 0.1 },
  "spending_goal.plan": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_previous" },
  "goal.create": { default_level: "A1", max_level: "A1", money_movement: false, undo: "delete_created" },
  "goal.update": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_previous" },
  "goal.delete": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_snapshot" },
  "goal.contribute": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "transfer.create": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "investment.contribute": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "debt.create": { default_level: "A1", max_level: "A1", money_movement: false, undo: "delete_created" },
  "debt.pay": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "card_bill.pay": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "category.create": { default_level: "A1", max_level: "A1", money_movement: false, undo: "delete_created" },
  "category.update": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_previous" },
  "category.delete": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_snapshot" },
  "split.create": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "split.receive": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "split.update": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "split.delete": { default_level: "A1", max_level: "A1", money_movement: true, undo: null },
  "recurring.create": { default_level: "A1", max_level: "A1", money_movement: false, undo: "delete_created" },
  "recurring.update": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_previous" },
  "recurring.delete": { default_level: "A1", max_level: "A1", money_movement: false, undo: "restore_snapshot" },
  "undo.last": { default_level: "A1", max_level: "A1", money_movement: false, undo: null },
  // Motores em segundo plano: já agem sozinhos hoje; passam a ser registrados.
  "background.categorize": { default_level: "A2", max_level: "A2", money_movement: false, undo: "restore_previous" },
  "background.fixed_bill_rent": { default_level: "A2", max_level: "A2", money_movement: false, undo: "delete_created" },
  "background.payroll_contribution": { default_level: "A2", max_level: "A2", money_movement: false, undo: "delete_created" },
};

const UNKNOWN: CatalogEntry = { default_level: "A1", max_level: "A1", money_movement: false, undo: null };

export function catalogEntry(actionKind: string): CatalogEntry {
  return AUTONOMY_CATALOG[actionKind] ?? UNKNOWN;
}

export type AutonomyGrant = {
  action_kind: string;
  level: AutonomyLevel;
  source: "user" | "earned";
  accept_streak: number;
  /** Último desfazer: rebaixa por 30 dias. */
  last_undo_at: string | null;
};

export type AutonomyDecision = {
  version: typeof AUTONOMY_CONTRACT_VERSION;
  level: AutonomyLevel;
  reason: "catalog_default" | "grant" | "money_movement" | "max_level" | "recent_undo" | "cap_exceeded" | "flag_off";
  undo_window_hours: number | null;
  cap_share: number | null;
};

/** Janela para desfazer uma ação executada sozinha (decisão de 01/12/2026). */
export const UNDO_WINDOW_HOURS = 24;
/** Aceites seguidos que fazem o Nino SUGERIR subir de nível (nunca sobe sem o "sim"). */
export const SUGGEST_UPGRADE_AFTER = 10;
export const UNDO_COOLDOWN_DAYS = 30;

const clampTo = (level: AutonomyLevel, max: AutonomyLevel): AutonomyLevel => (RANK[level] > RANK[max] ? max : level);

/**
 * Decide o nível de uma ação. Sem bandeira ligada, nada passa de A1 (comportamento de hoje).
 * `impact_share` = fração do limite atual que a ação mexe (só A3 usa).
 */
export function decideAutonomy(args: {
  action_kind: string;
  origin: AutonomyOrigin;
  grant?: AutonomyGrant | null;
  autonomy_enabled: boolean;
  impact_share?: number | null;
  now: Date;
}): AutonomyDecision {
  const entry = catalogEntry(args.action_kind);
  const out = (level: AutonomyLevel, reason: AutonomyDecision["reason"]): AutonomyDecision => ({
    version: AUTONOMY_CONTRACT_VERSION,
    level,
    reason,
    undo_window_hours: RANK[level] >= 2 && entry.undo ? UNDO_WINDOW_HOURS : null,
    cap_share: level === "A3" ? entry.a3_cap_share ?? null : null,
  });
  if (entry.money_movement) return out("A1", "money_movement");
  // Motores de fundo já agem hoje: o registro não depende da bandeira.
  if (args.origin === "background") return out(entry.default_level, "catalog_default");
  if (!args.autonomy_enabled) return out(clampTo(entry.default_level, "A1"), "flag_off");
  let level = entry.default_level;
  let reason: AutonomyDecision["reason"] = "catalog_default";
  const grant = args.grant;
  if (grant && grant.action_kind === args.action_kind) {
    const recentUndo = grant.last_undo_at
      && args.now.getTime() - Date.parse(grant.last_undo_at) < UNDO_COOLDOWN_DAYS * 86_400_000;
    if (recentUndo) return out(clampTo("A1", entry.max_level), "recent_undo");
    if (RANK[grant.level] > RANK[level]) { level = grant.level; reason = "grant"; }
  }
  if (RANK[level] > RANK[entry.max_level]) { level = entry.max_level; reason = "max_level"; }
  if (level === "A3") {
    const cap = entry.a3_cap_share ?? 0;
    if (args.impact_share == null || args.impact_share > cap) return out("A2", "cap_exceeded");
  }
  return out(level, reason);
}

/** O Nino pode sugerir subir de nível? (10 aceites seguidos, sem desfazer recente, abaixo do teto). */
export function shouldSuggestUpgrade(grant: AutonomyGrant | null, actionKind: string, now: Date): AutonomyLevel | null {
  const entry = catalogEntry(actionKind);
  const current = grant?.level ?? entry.default_level;
  if (entry.money_movement || RANK[current] >= RANK[entry.max_level]) return null;
  if ((grant?.accept_streak ?? 0) < SUGGEST_UPGRADE_AFTER) return null;
  if (grant?.last_undo_at && now.getTime() - Date.parse(grant.last_undo_at) < UNDO_COOLDOWN_DAYS * 86_400_000) return null;
  const next = (["A0", "A1", "A2", "A3"] as AutonomyLevel[])[RANK[current] + 1];
  return next && RANK[next] <= RANK[entry.max_level] ? next : null;
}

/** Atualiza a concessão depois de um resultado (aceite, rejeição ou desfazer). Nunca sobe o nível sozinho. */
export function applyOutcome(grant: AutonomyGrant | null, actionKind: string, outcome: "accepted" | "rejected" | "undone", now: Date): AutonomyGrant {
  const base: AutonomyGrant = grant ?? { action_kind: actionKind, level: catalogEntry(actionKind).default_level, source: "earned", accept_streak: 0, last_undo_at: null };
  if (outcome === "accepted") return { ...base, accept_streak: base.accept_streak + 1 };
  if (outcome === "rejected") return { ...base, accept_streak: 0 };
  // Desfazer: zera a sequência e volta a pedir confirmação.
  return { ...base, accept_streak: 0, level: RANK[base.level] > 1 ? "A1" : base.level, last_undo_at: now.toISOString() };
}
