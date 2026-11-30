# Nino — Visão 360 da arquitetura e plano de refatoração

> Levantamento feito no código e no banco em 30/11/2026, a partir dos problemas reais de 28–30/11
> e da rodada sintética `1d7158c3` (924 conversas, 96,1%). Cada afirmação abaixo aponta para o arquivo,
> a função ou a tabela onde foi verificada.

## 1. Mapa atual: quem chama quem

### 1.1 Visão geral

```mermaid
flowchart LR
  subgraph Canais
    WA[WhatsApp<br/>WAHA no Google Cloud] -->|webhook| WH[whatsapp-webhook]
    APP[App Vercel<br/>React] -->|invoke| EF[Edge Functions Supabase]
  end
  WH --> AR[agent-run / AgentCoreV2]
  APP --> HS[home-snapshot]
  APP --> NI[nino-insights / report_v2]
  APP --> NNS[nino-next-step]
  subgraph Motores de número
    FC[finance-core<br/>espelho de src/lib/engine]
    EM[engine/metrics.ts<br/>computeAgentSnapshot]
    EX[insights/executive/load.ts<br/>loadExecutiveInput]
    AS[agent/tools.ts<br/>analyze_spending etc.]
    IG[insights-generate<br/>sinais próprios]
  end
  HS --> FC
  NI --> EX --> FC
  NNS --> EM --> FC
  AR --> AS
  AR --> EM
  subgraph Proativo
    CRON[pg_cron ~35 rotinas] --> PRO[agent-proactive / insights / lembretes / resumos]
  end
  PRO --> EM
  PRO --> IG
  PRO --> OB[(outbound_messages)]
  AR --> OB
  OB --> WS[whatsapp-send] --> WA
  WD[whatsapp-ack-watchdog] --> OB
  DB[(Postgres: transactions + ~120 tabelas)]
  FC -.lê via loaders.- DB
```

### 1.2 Leitura de lançamentos (a origem de todo número)

| Onde | Quantidade | Observação |
|---|---|---|
| Edge Functions que leem `transactions` | **33 arquivos** (11 só em `agent/core`) | Cada um com sua query |
| Listas de colunas diferentes (edge) | **15 listas distintas** + 5 constantes (`TX_COLUMNS`, `AGENT_TRANSACTION_SELECT`, `SPENDING_REPORT_COLUMNS`, `ENGINE_TX_SELECT`, `SELECT`) | Origem do bug do teto de R$ 779 (faltavam colunas de parcela no agente) |
| Front-end (`src`) que lê `transactions` direto | **16 arquivos** | Inclui páginas, hooks e ferramentas MCP |
| Guardas existentes | `paged-select-full-read`, `tx_select_guard`, `agent-snapshot-columns` (novo) | Cobrem paginação e algumas colunas, não a duplicação |

### 1.3 Motores que calculam "o mesmo número"

| Motor | Arquivo | Quem consome |
|---|---|---|
| Retrato da Home | `finance-core/metrics.ts` via `home-snapshot` (disparado pelo `finance-current-snapshot-worker`) | Home, Metas, "Disponível" |
| Retrato do agente | `engine/metrics.ts#computeAgentSnapshot` | **10 consumidores**: ferramentas do Nino, proativo (`proactive/context.ts`), `nino-next-step` (card da Home), `insights-generate`, `due-reminders-tick`, `goalStrategyTool`, `MerchantScope`, `behaviorWealth`, `diagnosisToCommunication` |
| Relatório V2 | `insights/executive/load.ts` + `finance-core/reportV2.ts` | Aba Meu mês |
| Ferramentas de período | `agent/tools.ts#analyze_spending`, `engineToolsImpl#spending_aggregate`, `GenericAggregateEngine` | Respostas do Nino |
| Sinais de insight | `insights/facts.ts#computeBehavioralSignals` + recálculo em `insights-generate` | Cards "X subiu neste mês" |

**Base de data de cada um (fonte das divergências):**

| Superfície | Compra no cartão conta em | Parcela antiga |
|---|---|---|
| Aba Gastos (compras) | dia da compra | separada ("vem de meses anteriores") |
| Relatório "Tudo do mês" / Home | competência da fatura | dentro do mês |
| `analyze_spending` (padrão) | competência da fatura (dia 1 do mês da fatura) | dentro |
| Balanço semanal (após #514) | dia da compra | fora |
| Metas | competência, **sem** parcelas antigas | fora |
| Insight "subiu" (após #513) | `occurred_at` | fora |

## 2. Causas-raiz confirmadas (5 famílias)

| Família | Casos reais | Evidência no código |
|---|---|---|
| **A. Conta duplicada** | Teto R$ 779; "Vestuário R$ 170 × R$ 90"; semana pela fatura | 15 listas de colunas; 5 motores; base de data diferente por superfície (tabela acima) |
| **B. Campo ignorado em silêncio** | "1 a 15 de outubro" → novembro; vigia antecipou envio; colunas faltando; 404 genérico no painel | `time/TimeSpec.ts` `case "day_range"` ignora `spec.month/year`; `since_day` só mês corrente; watchdog ignorava `next_attempt_at`; `admin_waha_save_config` sem `extensions` |
| **C. Data civil × instante** | Home "31/10–29/11"; teste que passava por acaso | `monthRangeOf` (corrigido); ainda há construções locais em `finance-core/spendingRhythm.ts:151`, `dailyAverage.ts:58`, `recurringSchedule.ts:62`, `goalPerformanceAssessment.ts:172`, `insights/facts.ts:51,163`, `agent/core/UserProfile.ts:44` |
| **D. Sem calculadora** | 21 das 24 respostas incompletas (H05, H08, Q20, H04, H11, Q18) | `TurnSpecV3.FinancialOperationV3` = value, sum, rank, breakdown, compare, trend, forecast, explain; sem média, diferença, saldo ou razão entre períodos |
| **E. Verificação no lugar errado** | P06 respondeu "outubro" com dados de novembro; rodada sintética misturou 3 versões | `TruthValidator.ts` só reconhece datas `AAAA-MM-DD` (não pega "15/10" nem "outubro"); `ContractFulfillmentGate`/`SemanticPreservation` comparam com o pedido já aterrado; `synthetic_runs.git_sha` só é gravado se quem chama enviar (o painel não envia) |

**Defeito latente encontrado neste levantamento:** a função de banco `split_create` (v1) usa `gen_random_bytes` com `search_path=public`, o mesmo erro do painel do WhatsApp. Hoje está **sem uso**: o app chama `split_create_v4`. É código morto com defeito e candidato a remoção.

## 3. Arquitetura-alvo

```mermaid
flowchart TB
  Q[Pergunta / gatilho] --> SA[Autoridade semântica V3<br/>TurnSpec]
  SA --> TS[Álgebra temporal estrita<br/>TimeSpec fechado + DataCivil]
  TS --> PL[Plano de execução<br/>operações + composição]
  PL --> ML[Camada de métricas única<br/>registro de métricas + base de data explícita]
  ML --> LD[Carregador canônico do ledger<br/>uma lista de colunas]
  LD --> DB[(transactions)]
  PL --> CALC[Calculadora determinística<br/>soma, média, diferença, saldo, razão]
  ML --> EV[Evidência: valores + janelas executadas]
  CALC --> EV
  EV --> CP[Compositor]
  CP --> TG[Travas: número E data<br/>texto só cita o executado]
  TG --> OUT[Resposta / mensagem proativa]
  EV -.trajetória.-> EVAL[Avaliação contínua<br/>versão fixa, metamórfica, pass^k]
```

## 4. Frentes: escopo técnico, integrações e dependências

### F1. Camada de métricas única

- **Criar** `finance-core/ledger.ts`, com o carregador canônico (uma lista `LEDGER_COLUMNS`, paginação e janela por competência e compra), e `finance-core/metricsRegistry.ts`, com funções `expense`, `consumption`, `purchases`, `debtPaid`, `invested` e `income`. Cada métrica recebe `basis: "purchase" | "competence" | "cash"` e `excludeCarried`.
- **Migrar** (lado a lado, comparando os valores antes de trocar):
  1. `engine/metrics.ts#fetchAllAgentTransactions` passa a usar `ledger.ts` (10 consumidores herdam);
  2. `agent/tools.ts` (`analyze_spending`, `SPENDING_REPORT_COLUMNS`) e `engineToolsImpl.ts` (`ENGINE_TX_SELECT`), `transactionListTool.ts`;
  3. `insights-generate` (queries próprias) e `insights/facts.ts`;
  4. `insights/executive/load.ts` (relatório) e `derived/txColumns.ts` (Home): unificar com `LEDGER_COLUMNS`.
- **Espelho no app:** `src/lib/engine` → `scripts/sync-finance-core.mjs` (incluir os novos módulos em `FINANCE_CORE_MODULES`). O teste de paridade cobre a cópia.
- **Guarda:** teste que proíbe `.from("transactions").select(` fora de `ledger.ts` e de uma lista de exceções justificadas (escrita, dedupe, importação, categorização).
- **Fora do escopo:** escrita de lançamentos, importação/dedupe e categorização (`category-engine`, `personalHistory`). Essas partes leem colunas próprias por outro motivo.

### F2. Datas estritas

- **`time/TimeSpec.ts`:**
  - `day_range` e `since_day` aceitam `month/year`, com a mesma inferência de ano do `named_month`;
  - **regra de consumo:** cada campo não nulo do spec precisa ser usado pelo `kind`. Se não for usado, a função retorna `null`, e o fluxo já existente de "não resolvido → esclarecimento" assume (`multiPeriodResolver.resolvePeriodExpressions` → `unresolved_authoritative`).
- **`agent/v3/SemanticInterpreterV3.ts`:** vocabulário 35h2 atualizado ("do dia 1 ao 15 de outubro" = `day_range` com `month=10`), mais exemplos.
- **`agent/v3/V3RuntimeBridge.ts#canonicalPeriod`** e **`TemporalContractV3.ts`:** sem mudança de formato (`AAAA-MM-DD..AAAA-MM-DD`). O tipo do período segue em `advisory_params.period_grain` (já criado no #512) e passa a seguir também em `financial_read`.
- **DataCivil:** `finance-core/civilDate.ts` (`today(tz)`, `addDays`, `monthRange`, `daysInMonth`), operando só sobre `AAAA-MM-DD`. Substituir as construções locais listadas na família C. Regra de lint/teste: proibir `new Date(<ano>, <mês>, <dia>)` e `getMonth()/getDate()` em `finance-core` e `agent`.
- **Testes:**
  - matriz de fusos (UTC, America/Sao_Paulo, Asia/Tokyo) para `finance-core`;
  - datas difíceis: último dia do mês, dia 1, segunda-feira, 1º de janeiro, 29 de fevereiro;
  - casos do TimeSpec: mês nomeado com `day_range` e `since_day`, e campo sobrando que deve rejeitar.

### F3. A resposta cita só o executado

- **`agent/core/TruthValidator.ts`:** a checagem de período passa a reconhecer `dd/mm`, `dia N de <mês>`, `<mês> (de AAAA)`, "1 a 15 de outubro" e nomes de mês soltos. Todos são comparados com as **janelas executadas** da evidência, e não só com o pedido.
- **`agent/v3/EvidenceEnvelopeV3.ts`:** passa a carregar `executed_windows` de cada ferramenta. Hoje a evidência traz valores; as janelas vêm dos argumentos.
- **`agent/v3/ConversationalComposerV3.ts#guardComposedReply`:** o rótulo de período é escrito pelo código (`periodTitle` determinístico). O compositor recebe o rótulo pronto e não pode trocá-lo.
- **`SemanticAnswerFormatter.ts`:** o mesmo rótulo determinístico nos corpos formatados.
- **Trajetória:** `ContractFulfillmentGate` ganha a checagem "nome de mês do pedido original = mês executado", independente do aterramento.

### F4. Calculadora determinística

- **`agent/v3/TurnSpecV3.ts`:** nova operação `derive` com `op: "sum" | "avg" | "diff" | "net" | "ratio" | "pct_change"` sobre uma lista de séries `{metric, period|category}`.
- **`agent/v3/SemanticInterpreterV3.ts`:** schema e exemplos (H05 média de 3 meses, H08 saldo agosto a outubro, Q20).
- **`V3RuntimeBridge.ts`** → `ConversationTurnContract.financial_read.queries`: novo tipo de query `derived`.
- **`AgentCoreV2.ts`** + novo `core/handlers/DerivedCalculation.ts`: busca cada parcela pela camada de métricas (F1), calcula no código e devolve a conta passo a passo como evidência.
- **`TruthValidator`:** o número derivado entra com `origin: "derived"` (o mecanismo já existe para percentuais).
- **`CapabilityRegistryV3.ts`:** registrar a família.

### F5. Avaliação contínua com versão fixa

- **Versão do código no runtime:** o deploy grava `NINO_BUILD_SHA` como segredo da Edge (passo já existente "Sync Groq runtime configuration").
  - O `nino-synthetic/handler.ts` preenche `synthetic_runs.git_sha` sozinho.
  - O worker (`_shared/synthetic/worker.ts`) aborta a rodada se a versão mudar no meio.
  - `ops_maintenance_windows` (já existe) marca a rodada como contaminada se houver publicação no período.
- **Gate por PR:** `nino-conversation-ci.yml` roda um subconjunto de cenários (P*, S*, H*) contra o banco de teste, ou um modo offline com o resolvedor de datas e a calculadora, que são determinísticos e não precisam de IA.
- **Relações metamórficas** (`_shared/synthetic/periodTruth.mjs` + novos cenários):
  - "outubro" ≡ "mês passado";
  - "1 a 15 de outubro" ≡ `explicit_range`;
  - paráfrases de estilo (já existem em `styles.mjs`);
  - deslocar o "hoje" do persona mantém a janela coerente.
- **pass^k** nos cenários de dinheiro: repetir 3 vezes e exigir 3 de 3.
- **Asserção de trajetória:** `score.mjs` compara as janelas executadas com o gabarito calculado de forma independente (já faz para P01/P02; estender a todos os P* e H*).

### F6. Contratos de operação

- **Fila de saída:** contrato "agendado ≠ travado" (#515) com teste. São **14 escritores** de `outbound_messages`. Um helper único `enqueueOutbound({sendAt})` garante `next_attempt_at` coerente.
- **Funções do banco:** teste no CI que consulta `pg_proc` e falha se uma função usar pgcrypto (`gen_random_bytes`, `digest`, `crypt`…) sem `extensions.` ou sem `extensions` no `search_path`. Hoje só `split_create` (v1, sem uso) estaria em falta.
- **Deriva de schema:** teste que valida toda lista de colunas contra `src/integrations/supabase/types.ts` (gerado do banco).
- **Alertas:** amostra mínima e histerese; janelas de manutenção (#517, feito).
- **Limpeza:** remover as RPCs legadas sem uso (`split_create`, `split_create_v2/v3` após checar chamadas) e as duas `select` de leitura do agente substituídas pela F1.

## 5. Integrações externas afetadas

| Integração | Papel | Afetada por | Cuidado |
|---|---|---|---|
| Supabase Postgres + pg_cron (~35 rotinas) | Dados, regras e agendamentos | F1, F2, F6 | Migrações idempotentes; funções `SECURITY DEFINER` com `search_path` explícito |
| Supabase Edge Functions | Todo o backend | F1–F5 | Publicação marca janela (#517); deploy completo reinstala todas as funções |
| GitHub Actions (`nino-conversation-ci`, `nino-supabase-deploy`) | CI, deploy e segredos | F5, F6 | Gate novo no CI; `NINO_BUILD_SHA` no deploy |
| Groq (modelos do interpretador e do compositor) | IA | F2 (prompt), F4 (schema) | Mudança de prompt ou schema passa por canário sintético antes de todos |
| WAHA (Google Cloud e2-micro, `waha.meunino.com.br`) | WhatsApp | F3 (texto), F6 (fila) | Nenhuma mudança de protocolo |
| Vercel (app) | Front-end | F1 (Home, Metas, Relatórios leem a mesma camada) | Espelho `src/lib/engine` ↔ `finance-core` via script de sincronização |
| Supabase Management API | Marca de publicação | F5/F6 | Já em uso (#517) |

## 6. Ordem, riscos e critérios

| Fase | Frentes | Risco | Retorno possível | Pronto quando |
|---|---|---|---|---|
| 1 | F2 + F3 | Baixo: módulos isolados (TimeSpec, TruthValidator, compositor) | Reverter o PR | P06 com 10/10 em 3 rodadas; matriz de fusos e datas verde; nenhuma resposta cita mês fora do executado |
| 2 | F5 base | Baixo | Desligar o gate | Rodadas com `git_sha`; gate rodando em todo PR do agente |
| 3 | F4 | Médio: schema do interpretador | Flag de capacidade | H05, H08, Q20, H04, H11 e Q18 acima de 95% com pass^3 |
| 4 | F1 | Alto: 33 leitores, 10 consumidores do snapshot do agente | Migração por consumidor com comparação lado a lado | Home, Relatório, Nino e Insights iguais em 100% dos casos de teste |
| 5 | F6 restante | Baixo | — | Testes de schema e de funções do banco no CI |
