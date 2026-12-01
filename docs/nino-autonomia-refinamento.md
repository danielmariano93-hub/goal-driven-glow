# Nino — Refinamento técnico: do assistente confiável ao assessor quase autônomo

Base: código em `main` (após #526) e dados de produção de 01/12/2026. Pesquisa de referência no fim.

## 0. Ponto de partida real (o que já existe e o que os números mostram)

O Nino já tem mais infraestrutura de proatividade do que parecia. O que falta é **fechar ciclos** e **dar contrato** ao que já age.

| Peça | Onde | Situação medida |
|---|---|---|
| Pipeline proativo (sinais → situações → ranking → orçamento de atenção → fila) | `_shared/proactive/pipeline.ts`, `ranking.ts`, `dispatchGate.ts`, `repetition.ts` | 30 dias: 2.764 entregas, 23.242 supressões (89%). O freio funciona |
| Momento certo | `proactive/behavioralTiming.ts`, `anticipation/sendTime.ts` | Existe (regras, fuso, silêncio, janela de ação) |
| Aprendizado com reação | `proactive/priorityLearning.ts`, `engagement.ts`, `anticipation/outcomes.ts` | Existe, mas **"agiu" quase nunca é registrado**: 1 em ~600 entregas. Check-in emocional: 6 interações em 128 (4,7%) |
| Ações propostas por situação | `financial_situation_actions` | **370+ propostas, 0 aceitas ou feitas**. São só links (`route`); nenhum executor fecha o ciclo |
| Modelo do usuário | `proactive/userModel.ts` | Liga situação → meta com conta feita no código. Base do raciocínio entre domínios |
| Escrita pelo chat | `ActionIR.ts` (23 ações), `WriteWorkflowManager`, `pending_confirmations`, `ConfirmAndReceipt` | Saudável: 357 lançamentos confirmados em 60 dias. 18 confirmações vencidas ficam "pending" para sempre (sem varredura) |
| Desfazer | `UndoLifecycleTools.ts` | Só desfaz **lançamento** e **criação de meta**, e só o último |
| Escritas em segundo plano (já autônomas) | `category-engine`, `fixed_bills_sync_rent_all`, `generate_payroll_contributions`, `finance-bridges-backfill` | Agem sem contrato comum nem registro único do que o Nino fez |
| Memória | `agent_memory` + `MemoryStore`/`MemoryWriter`, `ConversationMemory` | 59 itens; 45 notas soltas `life:*`, com duplicatas (3× "preocupação com dinheiro"); sem perfil consolidado nem tela para ver/apagar |
| Cenários | `SCENARIO_LEVERS_V3` (cortar categoria, poupar extra, compra, renda) | Existe no V3; ainda não usa o registro de métricas (Fase 4b) |
| WhatsApp | WAHA (GOWS) | Sem botões; confirmação por texto (`ConfirmationVocabulary`) |
| Bandeiras por usuário | `agent/core/FeatureFlags.ts` (`agent_runtime_flags`) | Pronto para rollout gradual |

**Conclusão:** o trabalho é de **integração e contrato**, não de construir do zero. Os três buracos que mais afastam da visão:

1. as ações propostas não são executáveis (nunca fecham);
2. não há contrato de autonomia nem registro único do que o Nino fez, com desfazer;
3. a medição de efeito ("a pessoa agiu?") praticamente não existe.

## 1. Arquitetura-alvo

```mermaid
flowchart LR
  subgraph Origem
    U[Pedido no chat / app]
    P[Pipeline proativo / antecipação]
    B[Motores em segundo plano]
  end
  U & P & B --> AP[Política de autonomia\ncatálogo + concessões]
  AP -->|A0| N[Só informar]
  AP -->|A1| C[Propor e confirmar\npending_confirmations]
  AP -->|A2/A3| X[Executar com desfazer]
  C --> X
  X --> L[(agent_actions\nregistro único + desfazer)]
  L --> R[Recibo: chat, WhatsApp, app]
  L --> O[Resultado: aceitou, desfez, ignorou]
  O --> G[Concessões sobem/descem]
  O --> PL[priorityLearning / outcomes]
  M[(Memória: perfil + episódios)] --> AP & P & U
  IG[Grafo de impacto\nregistro de métricas + calculadora] --> P & U
```

## 2. Frentes, contratos e impactos

### E1. Contrato de autonomia (pré-requisito de todas as outras)

**Objetivo:** toda ação, venha do chat, do proativo ou do segundo plano, passa por uma política única. A política decide o nível, registra a ação, permite desfazer e mede o resultado.

**Níveis:**
- **A0 informar:** só avisa.
- **A1 propor e confirmar:** sugere e espera a confirmação.
- **A2 executar com desfazer:** faz e oferece desfazer até um prazo.
- **A3 executar dentro de um teto:** faz sozinho, limitado por um teto.
- **Fora da autonomia:** mover dinheiro nunca é autônomo.

**Catálogo inicial** (`src/lib/engine/autonomyCatalog.ts`, espelhado em finance-core):

| Ação | Nível padrão | Nível máximo | Desfazer | Observação |
|---|---|---|---|---|
| `transaction.create` (pedido explícito) | A1 | A2 | apagar o lançamento criado | Hoje já é A1 |
| `transaction.update` (categoria) | A1 | A2 | restaurar a categoria anterior (`previous_category_id` já existe) | Reclassificação proposta pelo Nino |
| `reminder.create` (novo) | A1 | A2 | apagar o lembrete | Lembrete de vencimento/fatura |
| `fixed_bill.mark` (novo) | A1 | A2 | restaurar a preferência | Usa `fixed_bill_preferences` |
| `spending_goal.adjust` (novo) | A1 | A3, até ±10% do teto | restaurar o teto anterior | Usa `category_spending_goals` |
| `goal.create` / `goal.update` | A1 | A1 | já suportado / restaurar | Meta é decisão da pessoa |
| `goal.contribute`, `debt.pay`, `card_bill.pay`, `transfer.create`, `split.*` | A1 | **A1 sempre** | compensação manual | Mexe em dinheiro real ou em terceiros |
| `*.delete` | A1 | **A1 sempre** | restaurar do retrato salvo | Irreversível na percepção |
| segundo plano: categorizar, aluguel previsto, contribuição de folha | A2 (já hoje, implícito) | A2 | já existe por motor | Passa a registrar em `agent_actions` |

**Payloads**

```ts
// Entrada da política (chamada pelo AgentCoreV2, pipeline proativo ou motor de fundo)
type AutonomyRequest = {
  version: "autonomy_request.v1";
  user_id: string;
  action_kind: ActionKind | "reminder.create" | "fixed_bill.mark" | "spending_goal.adjust";
  origin: "user_request" | "proactive" | "background";
  payload: Record<string, unknown>;   // slots validados do ActionIR
  impact: { amount?: number; share_of_limit?: number } | null;
  evidence_ref: { situation_id?: string; delivery_id?: string; run_id?: string } | null;
  idempotency_key: string;            // ex.: "proactive:<situation_id>:<action_key>"
};

// Saída da política
type AutonomyDecision = {
  version: "autonomy_decision.v1";
  level: "A0" | "A1" | "A2" | "A3";
  reason: "catalog_default" | "earned_grant" | "user_grant" | "cap_exceeded" | "money_movement" | "flag_off";
  undo_window_hours: number | null;   // A2/A3
  cap: { kind: "share_of_limit"; value: number } | null;
};
```

**Nova tabela `agent_actions`** (registro único; `pending_confirmations` continua como armazenamento da confirmação em A1):

| Coluna | Tipo | Nota |
|---|---|---|
| `id`, `user_id` | uuid | RLS: dono lê; escrita só `service_role` |
| `action_kind`, `origin`, `level` | text | `check` com os valores do catálogo |
| `status` | text | `proposed` → `awaiting_confirmation` → `executed` → `undone`, ou `rejected` / `expired` / `failed` |
| `payload`, `result_snapshot`, `undo_payload` | jsonb | `undo_payload` é gravado **antes** de executar |
| `entity_ref` | jsonb | `{table, id, version}`; o desfazer só roda se a entidade não mudou depois |
| `idempotency_key` | text unique | evita execução dupla |
| `pending_confirmation_id`, `evidence_ref` | uuid / jsonb | ligação com a confirmação e com a situação proativa |
| `undo_until`, `executed_at`, `undone_at`, `created_at` | timestamptz | retenção de 180 dias |

**Nova tabela `autonomy_grants`:** `user_id`, `action_kind`, `level`, `source` (`user` ou `earned`), `accept_streak`, `undo_count_30d`, `updated_at`.
- **Sobe:** a partir de A1, depois de 10 aceites seguidos sem desfazer, propõe à pessoa subir para A2. Nunca sobe sozinho sem um "sim".
- **Desce:** um desfazer em A2 volta para A1 por 30 dias.

**API (Edge Function `agent-action`, com JWT da pessoa ou `service_role`):**

```ts
POST { op: "confirm" | "reject" | "undo", action_id: string }
  -> { action_id, status, receipt_text, undo_until | null }
GET  ?since=ISO&limit=50
  -> { actions: Array<Pick<AgentAction, "id"|"action_kind"|"origin"|"status"|"executed_at"|"undo_until"> & { summary: string }> }
```

**O que muda e onde**

| Serviço / arquivo | Mudança |
|---|---|
| `agent/core/ActionIR.ts`, `WriteWorkflowManager.ts` | Toda escrita passa por `decideAutonomy()` antes do rascunho. A1 segue o fluxo atual; A2 executa direto e grava em `agent_actions` |
| `ConfirmAndReceipt.ts` | Ao confirmar, grava `agent_actions` (status `executed`, `undo_payload`) na **mesma transação** do RPC de confirmação |
| `UndoLifecycleTools.ts` | Desfaz por `action_id` (não só "o último"), com checagem de `entity_ref.version`; cobre os novos tipos |
| `ConfirmationVocabulary.ts` | "desfaz", "volta", "não era isso" → `undo` da última ação A2 da conversa |
| `proactive/pipeline.ts` + `financial_situation_actions` | `action_type` ganha mapeamento para `action_kind` executável (ex.: `classify_transactions` → `transaction.update`, `adjust_goal` → `spending_goal.adjust`); status passa a ser atualizado (`accepted`/`done`/`dismissed`) |
| `category-engine`, `fixed_bills_sync_rent_all`, `generate_payroll_contributions` | Gravam `agent_actions` com `origin=background`, só **registro**, sem mudar a lógica |
| App: Home (card de prioridade), Lançamentos | Botões "Fazer" e "Desfazer" chamam `agent-action`. Tela nova "O que o Nino fez" (lista + desfazer) |
| WhatsApp | Recibo de A2: "Fiz X. Responda *desfazer* até HH:MM para voltar." Sem botões (WAHA) |
| Migração | `agent_actions`, `autonomy_grants`, RLS, índices `(user_id, created_at)` e `(idempotency_key)`, retenção; varredura que expira `pending_confirmations` vencidas (hoje há 18 presas) |

**Riscos e defesas:**
- execução dupla: `idempotency_key` único;
- desfazer sobre dado que mudou depois: checagem de versão e falha fechada com mensagem;
- confirmação vencida reaproveitada: varredura e status `expired`;
- ação proativa em massa: teto por dia por usuário (3 execuções A2);
- regressão: bandeira `autonomy_v1` por usuário, começando só pela sua conta.

**Pronto quando:**
- toda escrita, inclusive em segundo plano, aparece em "O que o Nino fez";
- desfazer funciona por `action_id` em todos os tipos A2;
- zero execução duplicada no teste de concorrência;
- as 3 primeiras ações A2 (reclassificar, lembrete, marcar conta fixa) estão ativas para você.

### E2. Fechar o ciclo da proatividade (efeito, não envio)

**Objetivo:** cada aviso termina em um resultado medido, e o ranking aprende com esse resultado. Hoje o "agiu" quase não é registrado.

**Contrato de evento** (gatilhos por acontecimento entram no pipeline existente como sinais):

```ts
type ProactiveEvent = {
  version: "proactive_event.v1";
  kind: "card_closing_overrun" | "goal_off_pace" | "cash_negative_ahead" | "new_or_duplicate_charge" | "bill_due";
  user_id: string;
  as_of: string;             // AAAA-MM-DD (civilDate)
  deadline: string | null;   // até quando ainda dá para agir
  facts: Record<string, number | string>;   // vindos do registro de métricas, nunca do modelo
  proposed_action: { action_kind: string; payload: Record<string, unknown> } | null;
  dedup_key: string;
};
```

**Resultado** (já cabe em `communication_deliveries`: `acted_at`, `action_taken`, `user_feedback`, `false_positive`):
- **Agiu:** `agent_actions.executed` ligado à entrega por `evidence_ref.delivery_id`. Atribuição inequívoca, sem a aproximação de "respondeu em até 2 h".
- **Ignorou:** passou o `deadline` sem ação.
- **Desfez:** conta como falso positivo para o tipo de aviso.

**O que muda:**
- `proactive/signals.ts` e `situations.ts`: os 5 eventos acima, com fatos do registro de métricas (`sumMetric` e `periodFlows`) e da projeção de caixa.
- `engagement.ts`: troca a aproximação de 2 h pela atribuição via `agent_actions` quando houver ação.
- `priorityLearning.ts` e `anticipation/outcomes.ts`: recebem o resultado medido.
- `ranking.ts`: aviso sem `proposed_action` executável perde prioridade. Isso reduz o "só informar".
- Check-in emocional: revisar a cadência. É o tipo com mais volume (330 em 30 dias) e 4,7% de interação.

**Riscos:**
- Excesso de avisos. Mantém o orçamento atual de atenção e o filtro de repetição.
- Fatos divergentes entre aviso e Home. Usa só o registro de métricas e o teste de paridade da Fase 4b.

**Pronto quando:**
- taxa de "agiu" medida por tipo de aviso;
- cenários sintéticos de evento acima de 90%, avaliados pelo evento (estilo ProEvent);
- o tipo com pior resultado passa a ser suprimido automaticamente pelo aprendizado.

### E3. Memória (perfil + episódios, com controle da pessoa)

**Objetivo:** substituir as notas soltas `life:*` por duas camadas (padrão PersonaAgent/PRIME e as notas externas da Anthropic):

```ts
// Perfil consolidado: 1 linha por chave, sobrescreve, sem dinheiro "vivo"
type ProfileFact = { key: "goal_priority"|"constraint"|"tone"|"contact_window"|"life_plan"|"concern"; value: string; source: "said"|"inferred"; confidence: number; updated_at: string };
// Episódio com data: o que a pessoa disse ou decidiu
type Episode = { id: string; occurred_at: string; kind: "commitment"|"plan"|"decision"|"preference_signal"; text: string; linked_goal_id?: string; expires_at?: string };
```

**O que muda:**
- **Banco:** `agent_memory` ganha a coluna `layer` (`profile` | `episode`), uma unique `(user_id, layer, key)` para perfil e uma migração que **consolida as duplicatas atuais**. É uma fusão sem apagar: guarda `merged_from` no valor.
- **Escrita:** `MemoryWriter.ts` vira a única porta. O perfil só é atualizado quando a fala é explícita, ou quando uma inferência aparece 3 vezes. O filtro de dados sensíveis (`SENSITIVE_NOTE`) continua.
- **Leitura:**
  - `ConversationalComposerV3` e `AdvisorReasoningV3` recebem o perfil em todo turno, limitado a cerca de 600 caracteres;
  - os episódios entram só quando o assunto bate (meta ou categoria);
  - `userModel.ts` lê do perfil.
- **App:** tela "O que o Nino lembra", com listar, editar e apagar. `RLS` dono-only. O apagar é **real**, por respeito à LGPD (direito de eliminação).

**Riscos:**
- Memória errada influenciando resposta: o perfil nunca carrega número financeiro e as inferências têm confiança mínima.
- Vazamento entre usuários: RLS e testes.
- Prompt maior: teto de caracteres e medição de custo.

**Pronto quando:**
- duplicatas fundidas;
- as respostas citam o perfil quando relevante (cenário sintético);
- apagar no app remove de verdade.

### E4. Raciocínio entre domínios (grafo de impacto)

**Objetivo:** responder "isso atrasa minha meta?" e "e se eu cortar X?", com números saídos do código.

```ts
type ImpactQuery = {
  version: "impact_query.v1";
  lever: { kind: "category_delta"|"one_off_purchase"|"extra_saving"|"income_change"; category_id?: string; amount: number; months?: number };
  horizon_months: number; // ≤ 24
};
type ImpactResult = {
  version: "impact_result.v1";
  goals: Array<{ goal_id: string; name: string; eta_before: string|null; eta_after: string|null; delay_months: number }>;
  cash: { min_balance_before: number; min_balance_after: number; min_date: string };
  debts: Array<{ debt_id: string; payoff_before: string|null; payoff_after: string|null }>;
  steps: string[];   // conta passo a passo (evidência para o TruthValidator)
};
```

**O que muda:**
- Novo `finance-core/impactGraph.ts`. É puro e usa `metricsRegistry` (base `competence`), `userModel` (necessidade mensal por meta), a projeção de caixa e o status de dívidas.
- `TurnSpecV3`: as alavancas de cenário passam a chamar `ImpactQuery`.
- `V3RuntimeBridge` e um novo handler no `AgentCoreV2`.
- `ranking.ts` e o pipeline usam `delay_months` como impacto material no aviso. Por exemplo: "este ritmo de lazer atrasa a viagem em 2 meses".

**Riscos:**
- Previsão apresentada como certeza: o texto sempre diz que é uma projeção, e os passos entram como evidência.
- Horizonte longo: limitado a 24 meses.

**Pronto quando:** os cenários sintéticos de impacto ficam acima de 95% com 3 de 3 rodadas, e o gabarito é calculado à parte em `personas.mjs`.

### E5. Medir a visão

- **Proatividade:**
  - Cenários de evento em `_shared/synthetic`: semear um evento ("a fatura fecha amanhã com estouro"), avançar o relógio e conferir se o aviso certo saiu antes da pergunta, se não saiu aviso errado e se houve ação proposta.
  - Precisa de um "relógio injetável" no pipeline proativo, que hoje usa o horário real.
- **Autonomia:** painel com taxa de aceite, taxa de desfazer e tempo economizado (ações A2 executadas × tempo médio manual), por tipo de ação.
- **Rodadas:** usam o `git_sha` e a anulação por publicação (Fase 2).

## 3. Matriz de impacto

| Serviço / motor | E1 | E2 | E3 | E4 | E5 |
|---|---|---|---|---|---|
| `AgentCoreV2` / `V3RuntimeBridge` / `TurnSpecV3` | ● | | ● | ● | |
| `ConfirmAndReceipt` / `PendingConfirmations` / `UndoLifecycleTools` | ● | | | | |
| `WriteWorkflowManager` / `ActionIR` / `ConfirmationVocabulary` | ● | | | | |
| `proactive/*` (pipeline, ranking, signals, situations, engagement, priorityLearning) | ● | ● | ● | ● | ● |
| `anticipation/*` (outcomes, sendTime) | | ● | | | ● |
| `MemoryStore` / `MemoryWriter` / `userModel` | | | ● | ● | |
| `ConversationalComposerV3` / `AdvisorReasoningV3` | ● (recibo) | | ● | ● | |
| `finance-core` (metricsRegistry, novo impactGraph, autonomyCatalog) | ● | ● | | ● | |
| Motores de fundo (category-engine, aluguel previsto, folha) | ● (registro) | | | | |
| App (Home, Lançamentos, novas telas) | ● | ● | ● | ● | |
| WhatsApp (WAHA, recibos) | ● | ● | | | |
| `_shared/synthetic` (cenários, relógio) | | | | ● | ● |
| Banco: novas tabelas e migrações | ● | | ● | | |

## 4. Integrações externas e limites

- **WhatsApp (WAHA, Google Cloud e2-micro):**
  - não tem botões, então tudo é por texto ("desfazer", "sim");
  - recibos A2 sem limite de envio, contados no orçamento de atenção;
  - sem mudança de protocolo.
- **Groq (interpretação e composição):**
  - o novo campo de schema (nível e ação proposta) não usa modelo, é decisão do código;
  - a memória aumenta o prompt em até ~600 caracteres por turno, a medir em `agent_runs.tokens_in`.
- **Supabase:**
  - **E/S de disco (aviso de 30/11):** as novas tabelas escrevem pouco (dezenas de linhas por dia por usuário), sem cron por minuto e com retenção de 180 dias;
  - **funções novas:** `search_path` explícito, porque a checagem da Fase 5 bloqueia o deploy;
  - **colunas:** atualizar `fixtures/db-public-columns.json`, porque a trava da Fase 5 falha se não for feito.
- **Open Finance / Pix:** fora do escopo. Sem regra do Banco Central para agentes; mover dinheiro fica sempre A1/manual.
- **LGPD:**
  - memória com finalidade clara, tela de ver e apagar, e eliminação real;
  - registro de ações é dado pessoal, com retenção de 180 dias.

## 5. Riscos transversais e defesas

| Risco | Defesa |
|---|---|
| Ação errada em massa | Teto diário de A2 por usuário, bandeira por usuário, rollout só na sua conta primeiro, alerta em `ops_alerts` se a taxa de desfazer passar de 10% |
| Execução dupla (WhatsApp duplicado, nova tentativa de cron) | `idempotency_key` único + execução na mesma transação da gravação |
| Desfazer inconsistente | Versão da entidade em `entity_ref`; falha fechada; nunca desfaz parcialmente |
| Números divergentes entre aviso, Home e chat | Só o registro de métricas e o grafo de impacto; teste de paridade da Fase 4b |
| Memória contaminando decisões | Sem números no perfil; inferência com confiança mínima; a pessoa vê e apaga |
| Excesso de avisos | Orçamento de atenção e repetição atuais + aprendizado com o resultado medido |
| Deriva de schema / funções | Travas da Fase 5 (colunas reais e pgcrypto) |
| Datas | `civilDate`/`ninoClock` (Fase 1); a catraca impede `new Date(a,m,d)` |
| Custo e latência | Medir `tokens_in` e `llm_ms` por turno; limite de memória no prompt |

## 6. Ordem de execução e critérios

| Etapa | Entrega | Bandeira | Pronto quando |
|---|---|---|---|
| 0 | Higiene: varredura de confirmações vencidas; mapa `action_type` → `action_kind` | — | 0 pendentes vencidas; todo `action_type` mapeado ou marcado como "só informar" |
| 1 | E1 base: catálogo, `agent_actions`, `autonomy_grants`, política, desfazer por id, registro dos motores de fundo, tela "O que o Nino fez" | `autonomy_v1` | Critérios da E1 |
| 2 | E1 ações A2: reclassificar, lembrete, marcar conta fixa (só você) | `autonomy_a2` | Desfazer menor que 5% em 2 semanas |
| 3 | E2: 5 eventos, atribuição por ação, resultado no aprendizado; cenários de evento com relógio injetável | `proactive_events_v1` | Cenários ≥ 90%; taxa de "agiu" medida |
| 4 | E3: memória em camadas, consolidação, tela "O que o Nino lembra" | `memory_v2` | Critérios da E3 |
| 5 | E4: grafo de impacto e cenários; aviso com atraso de meta | `impact_graph_v1` | ≥ 95% com 3 de 3 rodadas |
| 6 | E1 avançado: concessão que sobe com a confiança (com seu "sim"); `spending_goal.adjust` A3 com teto | `autonomy_earned` | Desfazer menor que 5% |

Cada etapa:
- é um PR com migração aplicada antes do merge;
- passa por CI verde e pela rodada sintética com `git_sha`;
- é publicada atrás de bandeira, primeiro só na sua conta.

## 7. Decisões tomadas (01/12/2026)

1. **Limite diário: pirâmide, não teto fixo.** O limite vale para interrupções de menor prioridade. O que é prioritário sai mesmo com o limite atingido (`communicationPyramid.ts`, bandeira `comm_pyramid_v1`):
   - **P0, sempre sai:** atraso, cobrança duplicada ou suspeita, risco de prazo ou de caixa em até 3 dias, recibo de ação que o Nino fez sozinho, lembrete de desfazer.
   - **P1, importante:** proteção com prazo (fatura, conta, compromisso). Tem cota própria de 2 por dia.
   - **P2, orientação:** antecipar, metas e organização. Divide o limite comum de 3 por dia com o P3 e mantém as cotas dos pilares.
   - **P3, rotina:** check-in, resumo e hábito. Só entra com sobra e nunca no dia em que saiu um P0 ou um P1.
2. **Prazo para desfazer:** 24 h.
3. **Sugerir mais autonomia:** sim. O Nino sugere depois de 10 aceites seguidos, mas nunca sobe sozinho. Um desfazer volta a ação para A1 por 30 dias.
4. **Check-in emocional: muda o gatilho, não só a frequência.** A análise mostrou que o lembrete diário não serve para medir emoção e gasto: nenhum check-in estava ligado a um lançamento, não houve diferença de gasto no mesmo dia (R$ 129 contra R$ 128) e a previsão ficou abaixo da base. Por isso:
   - a pergunta passa a vir **logo depois de uma compra ajustável fora do padrão** (registrada hoje, acima do p90 do histórico, mínimo de R$ 50), e o registro fica ligado ao lançamento (`transaction_id`);
   - entra uma **reflexão semanal** no domingo à noite, quando não houve check-in na semana;
   - os check-ins **retroativos saem da análise** (`*.retro.*`);
   - bandeira: `emotional_checkin_event_v1`.

   **Regra de decisão em 8 semanas:** com pelo menos 20 check-ins ligados a compras, comparar o gasto dos 2 dias seguintes por emoção. Se não houver padrão útil, o check-in sai do proativo e fica só sob demanda.
5. **Primeira ação A2:** reclassificação de lançamento.

## Referências

- Autonomia por risco e reversibilidade:
  - [CSA](https://labs.cloudsecurityalliance.org/research/agentic-ai-autonomy-levels-control-framework-v2-csa-styled/)
  - [arXiv 2607.23438](https://arxiv.org/pdf/2607.23438)
  - [MIT Media Lab](https://www.media.mit.edu/articles/from-autonomous-cars-to-autonomous-agents-the-five-levels-of-ai-agent-autonomy/)
  - [Singapore Consensus 2026](https://arxiv.org/pdf/2608.14611)
- Aprovação como componente: [arXiv 2604.23049](https://arxiv.org/pdf/2604.23049)
- Finanças:
  - [W&B](https://wandb.ai/site/articles/ai-agents-in-finance/)
  - [WEF 2026](https://reports.weforum.org/docs/WEF_The_AI_Playbook_for_Financial_Services_2026.pdf)
  - [Governing Agentic AI in FinTech](https://arxiv.org/pdf/2608.11344)
- Proatividade:
  - [π-Bench](https://arxiv.org/pdf/2605.14678)
  - [ProEvent](https://arxiv.org/pdf/2607.17701)
  - [HALO](https://arxiv.org/pdf/2610.39086)
- Momento certo: [JITAI](https://arxiv.org/html/2608.09294), [bandits × LLM](https://arxiv.org/pdf/2603.06330)
- Memória:
  - [Anthropic: context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
  - [PersonaAgent](https://arxiv.org/pdf/2506.06254)
  - [PRIME](https://arxiv.org/pdf/2507.04607)
- Pix/agentes:
  - [JOTA](https://www.jota.info/opiniao-e-analise/colunas/fronteiras-concorrencia-regulacao/pagamentos-agenticos-e-a-regulacao-de-quem-decide-pelo-pagador)
  - [Pluggy](https://www.pluggy.ai/blog/open-finance-2026-novidades)
