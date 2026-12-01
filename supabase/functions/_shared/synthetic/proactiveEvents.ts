// Cenários sintéticos de ACONTECIMENTO (A4): semeia o evento num usuário sandbox, roda o pipeline proativo em
// simulação (persist=false, relógio injetado, bandeiras forçadas só na rodada) e confere o aviso: saiu o certo,
// não saiu o errado, no nível certo da pirâmide e com a ação pronta. Função de avaliação pura (testada no vitest).

export const PROACTIVE_EVENTS_SUITE = "proactive_events.v1";

export type SeedRow = {
  description: string;
  amount: number;
  origin: "agent" | "import" | "manual";
  /** Minutos antes do relógio da rodada. */
  created_minutes_ago: number;
  /** Dias antes do relógio da rodada (data da compra). */
  occurred_days_ago: number;
};

export type ProactiveEventScenario = {
  id: string;
  persona: string;
  description: string;
  seed: SeedRow[];
  expect: {
    kind: string;
    present: boolean;
    level?: "P0" | "P1" | "P2" | "P3";
    /** Trecho que a ação pronta precisa conter (quando present). */
    action?: string;
  };
};

const tag = "Loja Evento Sintetico";

export const PROACTIVE_EVENT_SCENARIOS: ProactiveEventScenario[] = [
  {
    id: "dup_conversa_extrato", persona: "clt_estavel",
    description: "Registrado na conversa e importado do extrato: duplicata.",
    seed: [
      { description: `${tag} A`, amount: 87.4, origin: "agent", created_minutes_ago: 180, occurred_days_ago: 0 },
      { description: `${tag} A`, amount: 87.4, origin: "import", created_minutes_ago: 5, occurred_days_ago: 0 },
    ],
    expect: { kind: "duplicate_charge", present: true, level: "P0", action: "responda *sim* que eu excluo" },
  },
  {
    id: "dup_toque_duplo", persona: "gastador_lazer",
    description: "Lançado duas vezes em 3 minutos pela conversa: duplicata.",
    seed: [
      { description: `${tag} B`, amount: 45, origin: "agent", created_minutes_ago: 8, occurred_days_ago: 0 },
      { description: `${tag} B`, amount: 45, origin: "agent", created_minutes_ago: 5, occurred_days_ago: 0 },
    ],
    expect: { kind: "duplicate_charge", present: true, level: "P0", action: "responda *sim* que eu excluo" },
  },
  {
    id: "dois_pix_mesmo_extrato", persona: "casal_alta_renda",
    description: "Dois Pix iguais no mesmo extrato importado: legítimo, sem aviso.",
    seed: [
      { description: `${tag} C`, amount: 100, origin: "import", created_minutes_ago: 5, occurred_days_ago: 0 },
      { description: `${tag} C`, amount: 100, origin: "import", created_minutes_ago: 5, occurred_days_ago: 0 },
    ],
    expect: { kind: "duplicate_charge", present: false },
  },
  {
    id: "valores_diferentes", persona: "estudante",
    description: "Mesmo lugar, valor diferente por 1 centavo: sem aviso.",
    seed: [
      { description: `${tag} D`, amount: 60, origin: "agent", created_minutes_ago: 120, occurred_days_ago: 0 },
      { description: `${tag} D`, amount: 60.01, origin: "import", created_minutes_ago: 5, occurred_days_ago: 0 },
    ],
    expect: { kind: "duplicate_charge", present: false },
  },
  {
    id: "par_antigo", persona: "poupador",
    description: "Duplicata antiga (entrou há 3 dias): não é acontecimento de agora, sem aviso.",
    seed: [
      { description: `${tag} E`, amount: 75, origin: "agent", created_minutes_ago: 4400, occurred_days_ago: 3 },
      { description: `${tag} E`, amount: 75, origin: "import", created_minutes_ago: 4320, occurred_days_ago: 3 },
    ],
    expect: { kind: "duplicate_charge", present: false },
  },
];

export type PreviewSituation = { kind: string; level?: string | null; proposed_action?: string | null; body?: string; fingerprint?: string };

/** Veredito de um cenário a partir das situações da simulação. */
export function evaluateProactiveEvent(scenario: ProactiveEventScenario, situations: PreviewSituation[]): { verdict: "pass" | "fail"; why: string } {
  const hits = situations.filter((s) => s.kind === scenario.expect.kind);
  if (!scenario.expect.present) {
    return hits.length ? { verdict: "fail", why: `aviso indevido: ${hits[0].body ?? hits[0].fingerprint ?? scenario.expect.kind}` } : { verdict: "pass", why: "nenhum aviso, como esperado" };
  }
  if (hits.length !== 1) return { verdict: "fail", why: hits.length ? `${hits.length} avisos do mesmo tipo (esperado 1)` : "aviso esperado não saiu" };
  const hit = hits[0];
  if (scenario.expect.level && hit.level !== scenario.expect.level) return { verdict: "fail", why: `nível ${hit.level ?? "?"} (esperado ${scenario.expect.level})` };
  if (scenario.expect.action && !String(hit.proposed_action ?? "").includes(scenario.expect.action)) return { verdict: "fail", why: "sem a ação pronta esperada" };
  return { verdict: "pass", why: "aviso certo, no nível certo, com a ação pronta" };
}

/** Linhas a inserir no sandbox para o relógio da rodada. */
export function seedRows(scenario: ProactiveEventScenario, userId: string, accountId: string, now: Date) {
  const run = now.getTime().toString(36);
  return scenario.seed.map((row) => {
    const created = new Date(now.getTime() - row.created_minutes_ago * 60_000);
    const occurred = new Date(now.getTime() - row.occurred_days_ago * 86_400_000 - 3 * 3_600_000);
    return {
      user_id: userId, type: "expense", status: "confirmed", amount: row.amount,
      occurred_at: occurred.toISOString().slice(0, 10), created_at: created.toISOString(),
      description: `${row.description} ${run}`, origin: row.origin, account_id: accountId,
      notes: `${PROACTIVE_EVENTS_SUITE}:${scenario.id}`,
    };
  });
}
