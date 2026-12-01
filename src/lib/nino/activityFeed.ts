// "O que o Nino fez" (B3) — apresentação pura das linhas de `nino_activity_feed`.
// Números e decisões vêm do banco (visão + RPC `nino_undo_activity`); aqui só texto, agrupamento e regra de exibição.

export type ActivityRow = {
  id: string;
  at: string;
  origin: "user_request" | "proactive" | "background" | string;
  action_kind: string;
  label: string | null;
  amount: number | string | null;
  status: string;
  can_undo: boolean | null;
  entity_ref?: { id?: string | null } | null;
};

export type ActivityIcon = "category" | "chat" | "money" | "plan";

export type ActivityItem = {
  id: string;
  icon: ActivityIcon;
  title: string;
  detail: string;
  meta: string;
  amount: number | null;
  alone: boolean;
  undone: boolean;
  canUndo: boolean;
  /** Por que não há desfazer (só quando é uma limitação, não quando a janela fechou). */
  noUndoReason: string | null;
  /** Lançamento a abrir para escolher a categoria depois de desfazer uma categorização. */
  pickCategoryTxId: string | null;
};

export type ActivityGroup = { day: string; label: string; items: ActivityItem[] };

const SP = "America/Sao_Paulo";
const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: SP, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
const timeOf = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: SP, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

const TITLES: Record<string, string> = {
  "background.categorize": "Categorizou um gasto",
  "background.fixed_bill_rent": "Previu o aluguel do mês",
  "background.payroll_contribution": "Registrou o aporte da folha",
  "transaction.create": "Registrou um lançamento",
  "transaction.update": "Alterou um lançamento",
  "transaction.delete": "Excluiu um lançamento",
  "transaction.recategorize": "Mudou a categoria de um lançamento",
  "debt.pay": "Registrou o pagamento de uma parcela",
  "card_bill.pay": "Registrou o pagamento de uma fatura",
  "goal.create": "Criou uma meta",
  "goal.update": "Alterou uma meta",
  "goal.contribute": "Registrou um aporte na meta",
  "spending_goal.plan": "Montou um plano de gastos",
  "split.create": "Registrou uma divisão",
  "recurring.create": "Criou uma recorrência",
};

const MONEY = new Set(["debt.pay", "card_bill.pay", "goal.contribute", "transfer.create", "split.create", "split.receive", "background.payroll_contribution"]);

function iconFor(kind: string): ActivityIcon {
  if (kind === "background.categorize" || kind === "transaction.recategorize") return "category";
  if (kind === "background.fixed_bill_rent") return "plan";
  if (MONEY.has(kind)) return "money";
  return "chat";
}

function originText(origin: string): string {
  if (origin === "background") return "sozinho";
  if (origin === "proactive") return "você respondeu a um aviso";
  return "com sua confirmação";
}

function noUndoReason(kind: string): string | null {
  if (kind === "background.fixed_bill_rent") return "ajuste em Contas fixas";
  if (kind === "background.payroll_contribution") return "ajuste no investimento";
  if (MONEY.has(kind)) return "pagamento não se desfaz por aqui";
  return null;
}

export function toActivityItem(row: ActivityRow): ActivityItem {
  const kind = String(row.action_kind ?? "");
  const amount = row.amount == null || row.amount === "" ? null : Number(row.amount);
  const undone = row.status === "undone";
  const reason = undone ? null : noUndoReason(kind);
  const metaParts = [timeOf(row.at), originText(row.origin)];
  if (undone) metaParts.push("desfeito por você");
  else if (row.status === "superseded") metaParts.push("você ajustou depois");
  else if (reason) metaParts.push(reason);
  return {
    id: row.id,
    icon: iconFor(kind),
    title: TITLES[kind] ?? "Fez uma ação",
    detail: String(row.label ?? "").trim() || "—",
    meta: metaParts.join(" · "),
    amount: Number.isFinite(amount) ? amount : null,
    alone: row.origin === "background",
    undone,
    canUndo: Boolean(row.can_undo) && !undone,
    noUndoReason: reason,
    pickCategoryTxId: undone && iconFor(kind) === "category" && row.entity_ref?.id ? String(row.entity_ref.id) : null,
  };
}

export type ActivityFilter = "all" | "alone" | "asked";

/** Agrupa por dia de São Paulo: "Hoje", "Ontem", depois a data. Mais recente primeiro. */
export function groupActivity(rows: ActivityRow[], now: Date, filter: ActivityFilter = "all"): ActivityGroup[] {
  const today = dayOf(now.toISOString());
  const yesterday = dayOf(new Date(now.getTime() - 86_400_000).toISOString());
  const items = [...rows]
    .filter((r) => r.at)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((r) => ({ day: dayOf(r.at), item: toActivityItem(r) }))
    .filter(({ item }) => filter === "all" || (filter === "alone" ? item.alone : !item.alone));
  const groups: ActivityGroup[] = [];
  for (const { day, item } of items) {
    let group = groups[groups.length - 1];
    if (!group || group.day !== day) {
      const label = day === today ? "Hoje" : day === yesterday ? "Ontem"
        : new Date(`${day}T12:00:00Z`).toLocaleDateString("pt-BR", { day: "2-digit", month: "long", timeZone: "UTC" });
      group = { day, label, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

/** Resumo do cartão da Home: só o que aconteceu nas últimas 24 h e não foi desfeito. */
export function recentSummary(rows: ActivityRow[], now: Date): { total: number; alone: number; asked: number; preview: ActivityItem[] } | null {
  const since = now.getTime() - 86_400_000;
  const recent = rows.filter((r) => Date.parse(r.at) >= since && r.status !== "undone")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map(toActivityItem);
  if (!recent.length) return null;
  const alone = recent.filter((i) => i.alone).length;
  return { total: recent.length, alone, asked: recent.length - alone, preview: recent.slice(0, 2) };
}

const UNDO_ERRORS: Record<string, string> = {
  window_closed: "Passou o prazo de 24 h para desfazer.",
  entity_changed: "Esse lançamento mudou depois. Ajuste direto nele.",
  already_undone: "Isso já tinha sido desfeito.",
  not_reversible: "Isso não pode ser desfeito por aqui.",
  not_found: "Não encontrei essa ação.",
  unauthenticated: "Entre de novo para desfazer.",
};

export function undoErrorMessage(code: string | null | undefined): string {
  return UNDO_ERRORS[String(code ?? "")] ?? "Não consegui desfazer agora. Tente de novo.";
}

/** Mesma regra do FeatureFlags.ts do servidor, sem o sorteio parcial (no app, parcial = só o piloto). */
export function flagOnForUser(row: { enabled?: boolean | null; rollout_percent?: number | null; pilot_user_ids?: string[] | null } | null, userId: string | null | undefined): boolean {
  if (!row?.enabled || !userId) return false;
  if ((row.pilot_user_ids ?? []).includes(userId)) return true;
  return Number(row.rollout_percent ?? 0) >= 100;
}
