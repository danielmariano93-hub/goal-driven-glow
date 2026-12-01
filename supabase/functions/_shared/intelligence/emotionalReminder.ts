export const EMOTIONAL_REMINDER_KIND = "emotional_checkin_due";

function localParts(now: Date, timezone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${value("year")}-${value("month")}-${value("day")}`, hour: Number(value("hour")) };
}

export type EmotionalReminderSettings = {
  /** Lembrete ligado no produto. */
  enabled?: boolean;
  /** Hora local a partir da qual o lembrete pode sair (0..23). */
  hour?: number;
  /** Exigir que a pessoa tenha usado o Nino no dia (app ou WhatsApp). */
  requiresActivity?: boolean;
};

/**
 * O lembrete é devido quando: está ligado, passou da hora configurada, não há
 * check-in no dia e — se a configuração exigir — houve atividade no dia em
 * qualquer canal (app ou WhatsApp). Quem usa só o WhatsApp também é lembrado.
 */
export function emotionalReminderDue(input: {
  now: Date;
  timezone?: string | null;
  /** Última presença em qualquer superfície (app, Nino, WhatsApp). */
  lastActivityAt?: string | null;
  /** Compatibilidade: presença apenas na superfície do app. */
  lastSurfaceSeenAt?: string | null;
  checkinDates: string[];
  settings?: EmotionalReminderSettings;
}): { due: boolean; localDate: string; reason: string } {
  const timezone = input.timezone || "America/Sao_Paulo";
  const settings = input.settings ?? {};
  const enabled = settings.enabled !== false;
  const targetHour = Number.isFinite(settings.hour) ? Math.min(23, Math.max(0, Number(settings.hour))) : 19;
  const requiresActivity = settings.requiresActivity === true;

  const current = localParts(input.now, timezone);
  const activityAt = input.lastActivityAt ?? input.lastSurfaceSeenAt ?? null;
  const activeToday = activityAt
    ? localParts(new Date(activityAt), timezone).date === current.date
    : false;
  const checkedToday = input.checkinDates.some((date) =>
    localParts(new Date(date), timezone).date === current.date
  );

  const reason = !enabled
    ? "reminder_disabled"
    : checkedToday
    ? "already_checked_in"
    : current.hour < targetHour
    ? "before_target_hour"
    : requiresActivity && !activeToday
    ? "no_activity_today"
    : activeToday
    ? "used_nino_without_checkin"
    : "daily_care_reminder";

  const due = enabled && !checkedToday && current.hour >= targetHour &&
    (!requiresActivity || activeToday);
  return { due, localDate: current.date, reason };
}

// ---------------------------------------------------------------------------------------------------------------------
// emotional_checkin_event.v1 — check-in por ACONTECIMENTO (decisão de 01/12/2026, com base na análise de 87 check-ins).
// O lembrete diário não mostrou relação mensurável com gasto e quase não gerava resposta pelo WhatsApp (6 em 128). O
// momento em que a emoção pode explicar o dinheiro é logo depois de uma compra fora do padrão: aí o check-in nasce
// LIGADO ao lançamento (`transaction_id`). Fora disso, só uma reflexão curta por semana.

export const EMOTIONAL_EVENT_KIND = "emotional_checkin_event";
export const EMOTIONAL_WEEKLY_KIND = "emotional_checkin_weekly";
/** Valor mínimo para uma compra ser "fora do padrão", mesmo que o p90 da pessoa seja baixo. */
export const EVENT_MIN_AMOUNT = 50;

export type DiscretionaryPurchase = {
  id: string;
  amount: number;
  occurred_at: string;   // AAAA-MM-DD
  created_at: string;    // instante do registro
  label: string | null;
};

function p90(values: number[]): number | null {
  if (values.length < 10) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
}

export type EmotionalCheckinPlan =
  | { kind: typeof EMOTIONAL_EVENT_KIND; transaction: DiscretionaryPurchase; threshold: number; localDate: string }
  | { kind: typeof EMOTIONAL_WEEKLY_KIND; localDate: string }
  | null;

/**
 * Decide o check-in do momento. Evento: compra ajustável registrada HOJE (não importação antiga), do dia, acima do p90
 * das compras ajustáveis dos últimos 90 dias (mínimo R$ 50), sem check-in hoje. Semanal: domingo depois das 18 h, sem
 * nenhum check-in nos últimos 7 dias.
 */
export function planEmotionalCheckin(input: {
  now: Date;
  timezone?: string | null;
  enabled?: boolean;
  /** Compras ajustáveis dos últimos 90 dias (sem estrutura, transferência, fatura, parcela 2+). */
  purchases: DiscretionaryPurchase[];
  checkinDates: string[];
}): EmotionalCheckinPlan {
  if (input.enabled === false) return null;
  const timezone = input.timezone || "America/Sao_Paulo";
  const current = localParts(input.now, timezone);
  const checkinDays = input.checkinDates.map((d) => localParts(new Date(d), timezone).date);
  if (checkinDays.includes(current.date)) return null;

  const history = input.purchases.filter((p) => p.occurred_at < current.date).map((p) => p.amount);
  const threshold = Math.max(EVENT_MIN_AMOUNT, p90(history) ?? Number.POSITIVE_INFINITY);
  const todays = input.purchases.filter((p) => p.occurred_at === current.date
    && localParts(new Date(p.created_at), timezone).date === current.date
    && p.amount >= threshold);
  if (Number.isFinite(threshold) && todays.length) {
    const top = [...todays].sort((a, b) => b.amount - a.amount)[0];
    return { kind: EMOTIONAL_EVENT_KIND, transaction: top, threshold, localDate: current.date };
  }

  const weekday = new Date(`${current.date}T12:00:00Z`).getUTCDay();
  if (weekday === 0 && current.hour >= 18) {
    const weekAgo = new Date(`${current.date}T12:00:00Z`);
    weekAgo.setUTCDate(weekAgo.getUTCDate() - 6);
    const since = weekAgo.toISOString().slice(0, 10);
    if (!checkinDays.some((d) => d >= since)) return { kind: EMOTIONAL_WEEKLY_KIND, localDate: current.date };
  }
  return null;
}
