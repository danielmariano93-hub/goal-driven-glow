# Nino — Plano de execução até a visão

Base: `main` após #529 (01/12/2026), dados de produção do mesmo dia. Complementa `docs/nino-autonomia-refinamento.md` (o "porquê" e os contratos de cada frente); aqui está o "como", PR a PR.

## 0. Onde estamos (medido hoje)

| Sinal | Valor | Leitura |
|---|---|---|
| Entregas no app (30 dias) | 180 | **0 lidas**: 139 notificações, nenhuma aberta. O sino existe na Home, mas ninguém abre |
| Entregas no WhatsApp com resposta (30 dias) | ~23 de ~90 | Só "respondeu em até 2 h" (aproximação). "Agiu" medido: 1 |
| Card de prioridade da Home (45 dias) | 66 vistos, 12 "agi", 18 "outra", 1 dispensa | **O único ponto onde o ciclo fecha hoje** |
| Sugestões de ação por situação | 370+ propostas, 0 aceitas | São só links; nada executa |
| Categorização automática (90 dias) | ~590 resolvidas sozinhas, 11 para revisar | O Nino já age em segundo plano, mas sem registro nem desfazer |
| Confirmações pelo chat (120 dias) | 770 lançamentos confirmados | O caminho de escrita é saudável |
| Proativo | roda de hora em hora (`agent-proactive-hourly`) | Gatilho por acontecimento cabe na rodada horária, sem trigger no banco |

**Três conclusões que mudam a ordem do plano:**
1. O canal app não está sendo visto: gerar mais aviso no app é desperdício. Ou o aviso aparece onde a pessoa olha (Home), ou não é gerado.
2. O ciclo só fecha onde há um botão com efeito (card da Home). Avisos precisam carregar **uma ação que executa**, não um link.
3. Sem medir "agiu / ignorou / desfez" por tipo de aviso, nenhuma melhoria de proatividade é verificável.

## 1. Princípios (valem para todo PR)

- **Números só do código:** fatos vêm do `metricsRegistry` / calculadora; o modelo só escreve o texto.
- **Nunca mover dinheiro sozinho:** pagar, transferir, aportar, dividir = sempre confirmação (catálogo de autonomia).
- **Nada se apaga sem avaliar o reflexo contábil:** consolidações fundem e guardam a origem; desfazer usa versão da entidade e falha fechado.
- **Bandeira por usuário, piloto primeiro:** cada entrega nasce desligada e liga só na conta piloto.
- **Prova antes do merge:** suíte completa, typecheck no baseline (21), Deno estrito, contrato de deploy, colunas reais (`db-public-columns.json`), `search_path` explícito.
- **Tela nova ou mudança visual:** proposta visual aprovada antes do código, no design system do Nino.

## 2. Ondas e PRs

Cada linha é um PR. "Pronto quando" é o critério de aceite; a métrica é coletada pela própria entrega.

### Onda A — Fechar o ciclo da proatividade (E2)

| PR | Entrega | Bandeira | Pronto quando |
|---|---|---|---|
| **A1** | **Resultado medido por entrega.** Coluna `outcome` + `outcome_at` em `communication_deliveries`; função pura `classifyDeliveryOutcome` (agiu / respondeu / ignorou / dispensou / desfez / pendente); varredura diária fecha as entregas vencidas como "ignorou"; `priorityLearning` passa a ler o resultado das entregas (WhatsApp + app), não só os eventos do card da Home | `delivery_outcomes_v1` | 100% das entregas com mais de 48 h têm resultado; o aprendizado recebe o "ignorou" do WhatsApp |
| **A2** | **Aviso com ação que executa.** `proposed_action` na situação (`{ action_kind, payload, confirm_text }`); ao entregar no WhatsApp, cria a confirmação pendente ligada à entrega (`evidence_ref.delivery_id`); "sim" executa pelo caminho único (`ConfirmAndReceipt`) e o registro de ações marca a entrega como "agiu". Começa por 3 tipos: conta a vencer → marcar como paga; cobrança duplicada → excluir a duplicata (confirmação); fatura estourando → ajustar o limite da categoria | `proactive_actions_v1` | Os 3 tipos saem com ação; "agiu" atribuído sem aproximação |
| **A3** | **Gatilhos por acontecimento.** Detectores puros na rodada horária: cobrança nova ou duplicada (últimas 24 h, mesmo valor e estabelecimento em até 3 dias, ou estabelecimento nunca visto com valor acima do p90); fechamento de fatura acima do padrão; caixa negativo à frente (reaproveita `upcoming_cash_pressure` com prazo) | `proactive_events_v1` | Cada detector com cenários positivos e negativos; nenhum duplica aviso existente (filtro de repetição) |
| **A4** | **Relógio injetável + cenários de evento.** O pipeline proativo recebe `now` de fora; `_shared/synthetic` ganha cenários "semeia o evento → avança o relógio → confere o aviso, o nível da pirâmide e a ação proposta" | — | Cenários de evento ≥ 90% em 3 rodadas com `git_sha` |
| **A5** | **Aviso visto onde a pessoa olha.** Proposta visual primeiro: avisos do app entram no feed da Home (onde o ciclo já fecha) e o sino vira histórico; tipos sem leitura em 30 dias param de gerar no app | `home_alerts_v1` | Taxa de leitura do app > 0 e medida; volume de avisos no app cai |

### Onda B — Autonomia visível (E1)

| PR | Entrega | Bandeira | Pronto quando |
|---|---|---|---|
| **B1** | **Motores de fundo visíveis, sem escrita extra**: visão `nino_activity_feed` (`security_invoker`) junta `agent_actions` + `category_decisions` (categoria aplicada pelo motor, com a anterior para desfazer) + aporte de folha e aluguel previsto (`transactions.external_id`). Os motores já deixavam rastro; duplicar em `agent_actions` só somaria E/S | — | Toda escrita automática aparece na leitura (medido: 33 categorizações, 1 aluguel, 1 aporte em 30 dias; 13 ms) |
| **B2** | **Função `agent-action`**: listar (paginado), desfazer por `action_id` (confere a versão da entidade, falha fechado), recusar sugestão | `autonomy_v1` | Desfazer idempotente; teste de concorrência |
| **B3** | **Tela "O que o Nino fez"** (proposta visual primeiro): lista do dia/semana, motivo, desfazer em 24 h | `autonomy_v1` | Você consegue desfazer uma categorização pelo app |
| **B4** | **Primeiras ações A2**: aplicar a categoria sugerida (as 11 em revisão) e marcar conta fixa como paga quando o lançamento bate; recibo com "desfazer" no WhatsApp; "desfazer" vira palavra reconhecida no `ConfirmationVocabulary` | `autonomy_a2` | Taxa de desfazer < 5% em 2 semanas |
| **B5** | **Sugestão de mais autonomia** depois de 10 aceites seguidos (no recibo, uma vez por tipo a cada 30 dias); o "sim" grava a concessão com `source = user` | `autonomy_a2` | Concessão só muda com o seu "sim" (teste) |

### Onda C — Memória (E3)

| PR | Entrega | Bandeira | Pronto quando |
|---|---|---|---|
| **C1** | Migração: `agent_memory.layer` (`profile` / `episode`), unique de perfil; **fusão** das duplicatas `life:*` guardando `merged_from` (nada é apagado) | — | Duplicatas fundidas; contagem antes/depois registrada |
| **C2** | `MemoryWriter` vira a porta única; perfil só muda com fala explícita ou inferência repetida 3 vezes; filtro de dados sensíveis mantido | `memory_v2` | Testes de escrita e de não-escrita |
| **C3** | Leitura: perfil (≤ 600 caracteres) em todo turno do V3; episódios só quando o assunto bate | `memory_v2` | Cenário sintético cita o perfil quando relevante; custo de tokens medido |
| **C4** | Tela "O que o Nino lembra" (proposta visual primeiro): ver, editar, apagar de verdade (LGPD) | `memory_v2` | Apagar no app remove do banco |

### Onda D — Consequência entre assuntos (E4)

| PR | Entrega | Bandeira | Pronto quando |
|---|---|---|---|
| **D1** | `finance-core/impactGraph.ts` puro: alavanca → atraso de meta, menor saldo projetado, quitação de dívida, com passos | — | Gabarito independente em `personas.mjs`; ≥ 95% em 3 rodadas |
| **D2** | Chat: "e se eu cortar X / comprar Y?" usa o grafo (`TurnSpecV3` → `ImpactQuery`) | `impact_graph_v1` | Cenários de impacto ≥ 95% |
| **D3** | Avisos com consequência: "esse ritmo atrasa a viagem em 3 semanas" (impacto entra no ranking) | `impact_graph_v1` | Fatos do aviso batem com a Home (teste de paridade) |

### Onda E — Medir a visão (E5)

| PR | Entrega | Pronto quando |
|---|---|---|
| **E1** | Painel admin: por tipo de aviso (entregues, agiu, ignorou, desfez), por tipo de ação (aceite, desfazer, tempo poupado), por canal | Números batem com consultas manuais |
| **E2** | Reavaliação do check-in emocional em **26/01/2027** (8 semanas): ≥ 20 check-ins ligados a compra → comparar gasto dos 2 dias seguintes por emoção; sem padrão útil, sai do proativo | Decisão registrada no documento |

**Ordem:** A1 → A2 → B1 → B2 → A3 → A4 → B3 (visual) → A5 (visual) → B4 → B5 → C1…C4 → D1…D3 → E1. A medição (A1) vem primeiro porque é ela que diz se o resto funcionou.

## 3. Contratos novos

```ts
// A1 — resultado de uma entrega (função pura; o banco guarda outcome + outcome_at)
type DeliveryOutcome = "acted" | "replied" | "dismissed" | "undone" | "ignored" | "pending";
function classifyDeliveryOutcome(input: {
  delivered_at: string; channel: "whatsapp" | "app";
  acted_at: string | null; interacted_at: string | null;
  user_feedback: string | null; false_positive: boolean | null;
  action_undone: boolean;               // ação ligada à entrega foi desfeita
  deadline_hours: number;               // padrão 48 h; aviso com prazo usa o prazo
  now: Date;
}): { outcome: DeliveryOutcome; at: string | null };
// Precedência: undone > acted > dismissed/feedback negativo > replied > ignored (passou o prazo) > pending.

// A2 — ação proposta junto com o aviso (vem do código, nunca do modelo)
type ProposedAction = {
  version: "proposed_action.v1";
  action_kind: string;                  // do catálogo de autonomia (nunca mover dinheiro sem confirmação)
  confirmation_kind: string;            // kind de pending_confirmations que executa
  payload: Record<string, unknown>;
  confirm_text: string;                 // "Marco a conta de luz (R$ 182) como paga? Responda sim."
  expires_hours: number;
};
// Ligação: pending_confirmations.payload.evidence_ref = { delivery_id, situation_fingerprint }
// → agent_actions.evidence_ref → communication_deliveries.acted_at/outcome = 'acted'.

// A3 — evento detectado (entra como sinal no pipeline existente)
type ProactiveEvent = {
  version: "proactive_event.v1";
  kind: "new_charge" | "duplicate_charge" | "card_closing_overrun" | "cash_negative_ahead";
  as_of: string; deadline: string | null;
  facts: Record<string, number | string>;
  proposed_action: ProposedAction | null;
  dedup_key: string;
};

// B2 — função agent-action
type AgentActionRequest =
  | { op: "list"; limit?: number; before?: string }
  | { op: "undo"; action_id: string }
  | { op: "reject_suggestion"; action_id: string };
type AgentActionResponse =
  | { ok: true; items?: AgentActionView[]; undone?: { action_id: string } }
  | { ok: false; error: "not_found" | "window_closed" | "entity_changed" | "not_reversible" | "already_undone" };
```

## 4. Impacto por serviço

| Serviço / motor | A | B | C | D | E |
|---|---|---|---|---|---|
| `proactive/pipeline`, `ranking`, `situations`, `signals`, `engagement`, `priorityLearning` | ● | | ● | ● | ● |
| `CommunicationDispatcherV3`, WhatsApp (WAHA) | ● | ● | | | |
| `ConfirmAndReceipt`, `ActionLedger`, `UndoLifecycleTools`, `ConfirmationVocabulary` | ● | ● | | | |
| `category-engine`, aluguel previsto, folha | | ● | | | |
| `MemoryWriter`, `MemoryStore`, `userModel`, composer V3 | | | ● | ● | |
| `finance-core` (novos: `deliveryOutcome`, `chargeEvents`, `impactGraph`) | ● | | | ● | |
| App (Home, sino, novas telas) | ● | ● | ● | | |
| `_shared/synthetic` | ● | | ● | ● | ● |
| Banco | `communication_deliveries` (+2 colunas), cron diário | função `agent-action` | `agent_memory.layer` | — | visão do painel |

## 5. Riscos e defesas

| Risco | Defesa |
|---|---|
| Ação proposta errada executada por um "sim" automático | A confirmação mostra o que muda; valida a versão da entidade; desfazer em 24 h |
| "Sim" ambíguo no WhatsApp (há duas pendências) | Uma pendência por conversa (regra atual); a nova substitui a velha só se for mais prioritária |
| Mais avisos por causa dos eventos | Pirâmide + filtro de repetição + o resultado "ignorou" derruba o tipo |
| Cobrança "duplicada" que é legítima (duas idas ao mercado) | Só sugere; nunca exclui sozinho; parcelas e divisões ficam fora |
| Custo de E/S (aviso do Supabase de 30/11) | Varredura diária em lote, sem cron por minuto; retenção de 180 dias |
| Memória errada | Sem número no perfil; inferência só após 3 repetições; a pessoa vê e apaga |

## 6. Linha de base para medir (hoje → meta)

| Métrica | Hoje | Meta em 8 semanas |
|---|---|---|
| Entregas com resultado medido | ~0% (só aproximação no WhatsApp) | 100% |
| Avisos que viram ação | 1 em ~600 | ≥ 10% nos tipos com ação proposta |
| Avisos no app lidos | 0 de 139 | > 30% (ou o canal deixa de gerar) |
| Ações automáticas registradas com desfazer | 0 | 100% das escritas de fundo |
| Taxa de desfazer | — | < 5% |
| Check-ins ligados a compra | 0 | ≥ 20 (para a decisão de 26/01/2027) |
