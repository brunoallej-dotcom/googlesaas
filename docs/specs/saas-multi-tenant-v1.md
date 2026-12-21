# Spec: SaaS multi-cliente, primeira versão (contas, isolamento, limites de consumo)

- **Status:** **APROVADA pelo responsável em 21/12/2026** (revisão 2, depois da revisão independente de três workers), com as recomendações do §11
  aceitas como decisões Q1 a Q11. Implementação por ondas S1 a S7; nada foi implementado ainda.
- **Origem:** decisão do responsável em 21/12/2026: o produto será vendido como SaaS; cada cliente faz sozinho buscas, auditorias e
  relatórios, e vê só o que é dele. Cobrança por fora (Pix ou boleto, à mão) na primeira versão.
- **Plano de ondas:** `docs/plan/implementation-waves.md`, seção "SaaS multi-cliente v1 (S0–S7)".
- **ADR:** `docs/adr/0005-saas-tenant-isolation.md`. **Modelo de ameaças:** `docs/security/threats/saas-multi-tenant.md`.
- **Regras que continuam valendo** (`NOTES.md`): nenhuma consulta paga sem autorização; dado não comprovado é `NOT_VERIFIED`; nada
  histórico é apagado, movido ou sobrescrito sem autorização; sem novos serviços pagos sem aprovação; repositório público (nada de
  dado de cliente, host ou IP em arquivo versionado).

## 1. Objetivo

> **Termos:** **cliente** é quem contrata; **conta** é a organização do cliente no sistema; **usuário** é a pessoa que entra e pertence a
> uma conta; **operador** é o responsável pela plataforma.

Hoje o sistema é uma ferramenta interna de um operador: quem entra vê tudo, e não existe a noção de cliente. Esta spec define a
**primeira versão vendável**: cada cliente (uma **conta**, com um ou mais usuários) entra com o próprio acesso, busca empresas
(prospecção), roda auditorias (Maestro: reputação, vitrine e Campo de Batalha de 49 pontos) e baixa relatórios em PDF, **só dos dados da
própria conta**, dentro de **limites mensais** definidos pelo operador. O operador cria e bloqueia contas, define limites e acompanha o
consumo numa área própria.

## 2. Não objetivos (versão 1)

- Cobrança automática, página de planos e vendas, cadastro do cliente sozinho no site, convite por e-mail.
- Papéis diferentes dentro da mesma conta (todos os usuários de uma conta têm o mesmo poder), logotipo do cliente no relatório.
- Grade menor que 7×7 (a quantidade de pontos está fixa em vários módulos); redução de custo por plano fica para depois.
- **Auditoria por Link (Fase 6) para clientes:** continua só do operador, porque exige conferência e assinatura manuais.
- Compartilhar ou reaproveitar resultados entre contas; API pública para clientes; login social ou SSO.
- Suporte que "entra como o cliente" (personificação).

## 3. Atores

| Ator | Confiança | O que pode |
|---|---|---|
| Visitante | nenhuma | só a página de login |
| **Usuário de conta** (cliente) | baixa | buscas, auditorias e PDFs **da própria conta**; ver o próprio consumo; trocar a própria senha |
| **Operador da plataforma** | alta | tudo que faz hoje (inclui a Auditoria por Link) e a área de administração: criar e bloquear contas, usuários, limites, consumo |
| Worker (sistema) | alta, mas não infalível | executa o job; **reconstrói tudo a partir do banco** e não confia no conteúdo da fila |
| Provedores pagos (Serper) | externo | respostas são dado não confiável |

O operador continua definido pela lista `GMN_OPERATOR_EMAILS`, **reavaliada a cada requisição** como hoje
(`src/lib/auth/guard.ts:151`). Quem não está na lista nunca acessa a área do operador, qualquer que seja o conteúdo do cookie.

### 3.1 Histórias de usuário

- Como **usuário de uma conta**, quero buscar empresas, rodar auditorias e baixar relatórios, para prospectar sem depender do operador.
- Como **usuário de uma conta**, quero ver quanto ainda posso usar no mês, para não ser surpreendido por um bloqueio.
- Como **operador**, quero criar contas e definir limites, para vender sem arriscar um gasto além do contratado.
- Como **operador**, quero bloquear uma conta na hora, para o caso de falta de pagamento ou abuso.
- Como **operador**, quero ter certeza de que nenhuma conta enxerga os dados de outra.

Não há contrato de eventos (AsyncAPI) novo: a fila de auditorias é interna e não muda de formato público.

## 4. Ponto de partida (verificado no código em 21/12/2026)

Levantamento por leitura do código, em duas rodadas de workers; as linhas citadas foram conferidas pelo manager.

- **Identidade:** login por e-mail e senha no Supabase Auth, mas o login só passa se o e-mail estiver na lista do operador
  (`src/app/api/auth/login/route.ts:56`); o UUID do usuário é descartado (`src/lib/auth/operators.ts:12-24`); o cookie próprio
  `gmn_session` leva só `{e, iat, exp, v}`, validade de 12 h (`src/lib/auth/session.ts`); `requireOperator` entrega ao handler só
  `{ operator: email }` (`src/lib/auth/require-operator.ts:5-14`). O segredo do cookie é derivado da chave de serviço
  (`src/lib/auth/guard.ts:20-21`). **Um cliente hoje nem consegue entrar.**
- **Banco:** as cinco tabelas (`prospecting_campaigns`, `gmn_leads`, `gmn_audits`, `gmn_battlefield_rounds`,
  `gmn_battlefield_points`) **não têm coluna de dono**, e as chaves estrangeiras ligam só pelo `id`
  (`supabase/migrations/001_gmn_schema.sql`). A aplicação usa a chave de serviço (ignora RLS, `src/lib/supabase.ts:51-68`); o RLS "negar
  tudo" (`supabase/proposed/003_rls_hardening.sql`) cobre só as cinco tabelas existentes e só protege contra as chaves públicas.
- **Leituras sem filtro de dono** em `src/lib/supabase.ts`: `listRecentAuditActivity`, `listRecentCampaigns`, `getCampaignWithLeads`,
  `getLeadById`, `getPreviousBattlefieldRound`, `getBattlefieldRoundCandidates`, `listAuditsForLeadKeyword`, `getAuditJobPayload`,
  `getAuditState`, `getAuditForReport`, `getCampaignSummary`, `getLatestCompletedAudits`. O reaproveitamento de auditoria por empresa e
  palavra-chave (`audit/enqueue/route.ts`, `audit/completed/route.ts`) **misturaria clientes**.
- **Cache em memória:** `getLeadById` e outras leituras devolvem o lead ou a campanha do `memoryStore` **antes** de consultar o banco
  (`src/lib/supabase.ts:137-146,293-299`); filtrar só a consulta SQL deixaria o cache vazar entre contas.
- **Fila e Worker:** o job `{auditId, lead, targetKeyword, interestCenter, gridZoom, gridStepMeters}` não leva identidade; a trava
  `gmn:enqueue-lock:<placeId>:<palavra>` é global (`src/lib/audit-coordinator.ts:72-73`); a fila é uma só, `gmn-audit-pipeline`. O Worker
  reivindica pelo `auditId` e executa com o conteúdo do job; em falha, grava `FAILED` pelo `auditId` do job
  (`src/workers/audit-worker.ts:40-79`). **O conteúdo do job hoje é aceito como verdadeiro**; a retomada já reconstrói o job do banco
  (`getAuditJobPayload`). O `auditId` nasce no servidor a cada pedido (`audit/enqueue/route.ts:101`).
- **Arquivos:** PDFs em `.data/audits/` ou bucket privado `audits/<auditId>/<arquivo>`; o nome local usa só 8 caracteres do UUID
  (`src/lib/pdf/persist.ts:31-35`) e a leitura procura **pelo nome** em pastas compartilhadas (`src/lib/pdf/serve.ts:62-88`); download por UUID
  sem dono (`src/app/api/audit/[id]/pdf/route.ts`, `src/lib/pdf/download-chain.ts`). A ferramenta de migração de PDFs lê `gmn_audits` direto
  (`src/lib/pdf/migration-supabase.ts:58-66`). `/api/link-audit/evidence` lista a raiz compartilhada (100 por página). Os PDFs de `public/audits`
  foram removidos em 17/10/2026 (`NOTES.md`, G4; a pasta não existe no repositório).
- **Gasto pago:** prospecção = 2 chamadas Serper por tentativa, até 3 tentativas (`src/agents/head-prospector.ts:304,365`); Campo de
  Batalha = 49 pontos e **3 tentativas por ponto por padrão, configurável** por ambiente (`src/agents/battlefield-agent.ts:327`): o mínimo
  é 49 chamadas e **não há teto garantido**. Um tempo esgotado **não cancela** a chamada (`withTimeout` usa `Promise.race`,
  `src/lib/resilience.ts:97-115`): ela pode ser cobrada e ainda assim ser repetida. Avaliações (`/reviews`) desligadas por padrão (1 a 5
  páginas). Existe um caminho alternativo **DataForSEO** no código (`battlefield-agent.ts:313`, `head-prospector.ts:396`), que fugiria de
  qualquer contagem só de Serper.
- **Limites hoje:** em memória, por operador e por processo (20 prospecções/h e 30 enfileiramentos/h, `src/lib/api-limits.ts:10-11`);
  não há cota persistente nem por conta. O orçamento da Auditoria por Link (`collector/budget.ts`) é por coleta, não reaproveitável como cota mensal.
- **Quem chama `requireOperator`:** 15 chamadas (19 arquivos citam o nome, entre comentários e a definição). Com contas de clientes, essa
  função **tem de continuar significando só operador**.
- **Retomada:** o Maestro recalcula só as partes que faltam (`src/agents/maestro-orchestrator.ts:51-59`); o Campo de Batalha só é
  retomável se os 49 pontos já foram gravados (`src/lib/audit-liveness.ts:28-33`).

## 5. Contratos

### 5.1 Modelo de domínio (migrações aditivas `005` e `006`)

- **`organizations`** (conta): `id uuid`, `name`, `kind` (`INTERNAL` | `CUSTOMER`), `status` (`ACTIVE` | `SUSPENDED`), `created_at`,
  `terms_accepted_at` (nulo até o aceite). Existe uma conta `INTERNAL` ("operação própria") que **recebe todo o histórico atual**.
- **`organization_members`**: `organization_id`, `user_id` (UUID do Supabase Auth), `email_normalized`, `must_change_password`,
  `session_version` (inteiro), `created_at`. **`UNIQUE(user_id)`**: na versão 1 um usuário pertence a uma só conta. O e-mail de um
  operador **não pode** ser membro de conta `CUSTOMER` (recusado na criação e no login).
- **`organization_quotas`**: `organization_id` (PK), `audits_per_month`, `prospects_per_month`, `provider_calls_per_month`
  (inteiros ≥ 0; o operador define; sem linha = tudo 0).
- **`usage_events`** (só acrescenta): `id`, `organization_id`, `period` (mês civil, fuso `America/Sao_Paulo`), `kind`
  (`AUDIT`, `PROSPECT`, `PROVIDER_CALL`), `units` (negativo = estorno), `ref_id`, `idempotency_key` (único), `created_at`. O consumo do mês
  é `SUM(units)` por conta, período e tipo.
- **Colunas de dono (`006`):** `organization_id` em `prospecting_campaigns`, `gmn_leads`, `gmn_audits`, `gmn_battlefield_rounds` e
  `gmn_battlefield_points`, `NOT NULL` e sem valor padrão no fim. O histórico recebe a conta interna **sem regravar linhas** (a coluna nasce
  com valor padrão constante, retirado em seguida): um `UPDATE` mudaria `updated_at` das auditorias antigas. **Integridade entre contas no próprio banco:**
  `UNIQUE (organization_id, id)` nas tabelas-pai e chaves estrangeiras **compostas** `(organization_id, <pai>_id)` em toda a cadeia
  (lead → campanha, auditoria → lead, rodada → auditoria, lead e rodada anterior, ponto → rodada). Assim o banco recusa uma relação entre
  contas diferentes mesmo que o código erre, e um gatilho impede trocar o dono de uma linha (mudar dono e pai juntos passaria pelas chaves). Nada é apagado nem movido; a migração aplicada **antes** não é editada; há arquivo de reversão.
- **Procedência do lead (`006`):** `gmn_leads.field_provenance` (quais campos foram coletados de fato). Hoje só existe na memória do processo web;
  como o Worker passa a montar o lead só com o banco (§5.5), sem ela o Juiz perderia a prova de perfil reivindicado e trataria nota desconhecida como conhecida.
- **Novas tabelas e função:** RLS ligado com política "negar tudo" e privilégios revogados de `anon` e `authenticated` (como a `003`), e a
  função de reserva (`reserve_usage`) executável **só** pela chave de serviço.

### 5.2 Identidade e sessão

- Cookie `v: 2`: `{u: userId, e: email, k: 'A'|'C', sv, iat, exp, v}`. O `e` é o que a lista do operador compara (como hoje); o `k` só
  serve ao middleware para barrar cedo (defesa em profundidade); o `sv` é a versão da sessão do usuário. **A decisão final é sempre do
  handler**, que consulta a lista e o banco a cada requisição. Cookies `v: 1` deixam de valer na S1 (o operador entra de novo, uma vez).
- **Revogação:** o `sv` do usuário aumenta em redefinição de senha, troca de senha, suspensão e mudança de conta; cookie com `sv` diferente é
  negado. Com `GMN_SAAS_CUSTOMER_LOGIN` desligado, **sessões de usuário de conta existentes também são negadas**.
- `requireOperator(request)` **não muda de significado**: só quem está na lista `GMN_OPERATOR_EMAILS` passa. Usuário de conta → `403`.
- `requireTenant(request)` (novo): sessão válida, usuário membro de conta `ACTIVE`, `sv` igual → devolve `TenantScope`
  `{ organizationId, userId }`. Conta `SUSPENDED` → `403 ACCOUNT_SUSPENDED` **na hora** (consulta por requisição, não só no login).
  O operador também obtém `TenantScope` (da conta `INTERNAL`) quando usa as telas comuns.
- **`must_change_password`:** enquanto verdadeiro, toda rota responde `403 PASSWORD_CHANGE_REQUIRED`, exceto `POST /api/me/password` e logout.
- **`TenantScope` é um tipo opaco.** Só `requireTenant` o cria **para requisições**; para o Worker existe **uma única fábrica interna**,
  `scopeForAudit(auditId)`, que lê a conta da própria linha da auditoria no banco. Nenhuma função do repositório aceita `organizationId`
  vindo de parâmetro, corpo, query, caminho, cabeçalho ou conteúdo de job.
- **Login:** aceita operador (lista) **ou** membro de conta ativa; **mesmo fluxo, mesma resposta e mesmo custo** para qualquer falha (e-mail
  desconhecido, senha errada, conta suspensa, fora da lista). Limite por par endereço+e-mail e por endereço, com mapas de tamanho
  máximo (o limitador não pode ser enchido com e-mails inventados). Usuário de conta só entra com `GMN_SAAS_CUSTOMER_LOGIN=1`.
- **Segredo da sessão:** variável própria `GMN_SESSION_SECRET`. Com o login de contas ligado, ela é **obrigatória e sem alternativa** (falha
  fechada); com o login desligado, vale a derivação atual, para a ordem de implantação não travar (ações do responsável: §10).

### 5.3 Rotas (resumo; o `docs/api/openapi.yaml` é atualizado em cada fatia)

| Grupo | Rotas | Guarda | Mudança |
|---|---|---|---|
| Públicas | `POST /api/auth/login`, `POST /api/auth/logout` | nenhuma sessão; origem cruzada barrada | login com as regras de 5.2; logout limpa o cookie (e aumenta o `sv` quando há sessão válida) |
| Cliente | `GET/POST /api/campaigns*`, `/api/prospect`, `/api/audit/enqueue`, `/api/audit/completed`, `/api/audit/[id]/{status,resume,pdf}` | `requireTenant` | filtram por `organization_id`; `id` de outra conta responde **404** (nunca 403); respostas com `Cache-Control: no-store` |
| Cliente (novas) | `GET /api/me` (conta, uso, limites), `POST /api/me/password` | `requireTenant` | uso do mês e limite restante |
| Operador (existentes) | `/api/link-audit/**` (inclui `parse` e `confirm`), `/api/system/health`, `/api/system/client-address` | `requireOperator` | `health` global passa a ser só do operador |
| Operador (novas) | `GET/POST /api/admin/organizations`, `GET/PATCH /api/admin/organizations/[id]`, `POST …/members`, `POST …/members/[userId]/reset-password` | `requireOperator` | criar conta, usuário, limites, bloquear |

Todas as rotas `POST`/`PATCH` mantêm a proteção contra origem cruzada (`crossOriginViolation`) e validam o corpo com zod. A tela limpa o estado
guardado no navegador ao sair, e uma resposta que chega depois de uma troca de conta é descartada.

### 5.4 Cota de consumo (teto rígido: nada é gasto sem reserva prévia)

- **O usuário vê auditorias e buscas** ("7 de 10"). **Por baixo**, o operador também limita `provider_calls_per_month`, o teto real de gasto.
- **Reserva atômica:** a função SQL `reserve_usage(org, kind, units, idempotency_key)` trava a linha da cota, soma o consumo do mês e só
  insere se couber. Sem espaço → `429 QUOTA_EXCEEDED` e **nenhuma chamada paga**. Repetir a mesma `idempotency_key` não reserva de novo.
- **Início da auditoria numa só transação:** `start_audit` insere a linha da auditoria (com `organization_id`, `id` gerado no servidor) e
  reserva `1 AUDIT` e `49 PROVIDER_CALL` (base do Campo de Batalha), com uma chave por lançamento
  (`audit:<auditId>:AUDIT` e `audit:<auditId>:PROVIDER_CALL`: a `idempotency_key` é única por linha; o estorno tem chave própria). A publicação do job usa **`jobId = auditId`**
  (publicar duas vezes é inofensivo). Uma varredura periódica republica as auditorias "reservadas e não publicadas" ou, passado um prazo, as
  estorna, uma única vez por referência.
- **Chamadas extras:** toda chamada além da base (nova tentativa de ponto, página a mais, `/reviews`) **reserva 1 `PROVIDER_CALL` antes de
  sair**, com chave `(auditId, tipo, ponto-ou-página, tentativa)`. Um tempo esgotado conta como chamada feita (ela pode ter sido cobrada) e a
  tentativa seguinte reserva de novo. **Não existe excesso permitido.**
- **Sem saldo no meio da auditoria:** o ponto fica **sem leitura** (é o comportamento de falha de hoje: nunca vira posição) e a auditoria termina
  com a cobertura menor, com o motivo `QUOTA_LIMITED` registrado (pergunta Q11).
- **Retomada:** não reserva `AUDIT` de novo e reserva cada chamada nova. **Conta suspensa:** o Worker confere o estado da conta ao reivindicar o
  job e **antes de cada reserva**; auditoria de conta suspensa não inicia nem continua, e fica pausada até a reativação.
- **Período:** cada chamada conta no mês em que é reservada; a auditoria conta no mês em que começou.
- **Liquidação:** ao terminar (concluída ou falha), a sobra da base (`49 − chamadas da base realmente feitas`) volta como estorno.
  Falha **antes de qualquer chamada paga** estorna também o `AUDIT`.
- **Prospecção:** `1 PROSPECT` por pedido (reservado antes) e `1 PROVIDER_CALL` reservado **antes de cada chamada** (2 por tentativa). Pedido
  órfão (reservado e nunca executado) é estornado pela mesma varredura.
- **Reinício do mês:** automático, pelo período; limites não acumulam; o operador altera o limite a qualquer momento.
- Os limites por hora atuais passam a ser **por conta**, não por e-mail.
- **Provedor alternativo (DataForSEO):** desligado no modo SaaS; se alguma chamada passar por ele, conta como `PROVIDER_CALL`.

### 5.5 Arquivos, cache e fila

- **PDFs:** diretório local `.data/audits/<organizationId>/` e nome com o **UUID completo**; chave de objeto `audits/<organizationId>/<auditId>/<arquivo>`.
  A busca por nome de arquivo e o legado (`public/audits`, bucket antigo) valem **só para a conta interna**. `/audits/*` é bloqueado a usuários de conta.
  O histórico atual **não é movido**.
- **Cache:** com o Supabase configurado, o `memoryStore` **não é usado para leitura**; só o desenvolvimento sem banco o usa, e então com chaves
  que incluem a conta.
- **Job:** o Worker **só usa o `auditId` do job**: lê no banco a auditoria, a conta, o lead, a palavra-chave, o centro e a grade, e executa com
  esses valores. Se algo no job divergir do banco, ele **recusa sem chamar provedor e sem gravar `FAILED` na auditoria de outra conta**
  (`TENANT_MISMATCH`, registrado).
- **Trava e deduplicação:** `gmn:enqueue-lock:<organizationId>:<placeId>:<palavra>`; **sem reaproveitamento entre contas**.
- **Auditoria por Link:** o diretório de evidências não é acessível a usuários de conta (`requireOperator` + middleware).

## 6. Critérios de aceite

Cada item vira ao menos um teste automático. Os testes usam **duas contas fictícias** (A e B) e nenhuma chamada externa.

- [ ] **MT-01** A conta A lista campanhas, auditorias e leads: vê só os da A, nunca os da B nem os da conta interna.
- [ ] **MT-02** Com o `id` de um recurso da B (campanha, lead, auditoria, PDF, status, retomada), a conta A recebe `404`, sem diferença
  observável de um `id` que não existe, nenhuma escrita acontece e a resposta traz `Cache-Control: no-store`.
- [ ] **MT-03** `organizationId` enviado no corpo, na query, no caminho ou em cabeçalho é ignorado; o escopo vem só da sessão.
- [ ] **MT-04** Usuário de conta chamando qualquer rota `requireOperator` (inclui `/api/link-audit/**`, `/api/admin/**`, `/api/system/health`)
  recebe `403`; as páginas do operador redirecionam. Cookie com `k:'A'` forjado por quem não está na lista é negado pelo handler.
- [ ] **MT-05** Conta `SUSPENDED`: a **próxima** requisição já é negada, com sessão ainda válida; nenhum job novo é aceito; o Worker não inicia
  nem continua auditoria dessa conta.
- [ ] **MT-06** Reserva atômica: 20 enfileiramentos simultâneos com saldo para 10 resultam em exatamente 10 aceitos e 10 × `429`.
- [ ] **MT-07** Esgotada a cota, **nenhuma chamada** ao provedor é feita, nem por auditoria já iniciada (teste com provedor falso que conta chamadas).
- [ ] **MT-08** O Worker usa só o `auditId` do job: um job com lead, palavra-chave ou `organizationId` adulterados executa com os dados do banco
  ou é recusado sem chamar provedor, e nunca altera a auditoria de outra conta.
- [ ] **MT-09** Duas contas pedem a mesma empresa e palavra: duas auditorias independentes, sem reaproveitamento e sem travar uma à outra.
- [ ] **MT-10** Falha antes de qualquer chamada paga devolve a reserva; falha depois mantém o consumo e devolve só a sobra da base.
- [ ] **MT-11** Teste de varredura: nenhum módulo fora do repositório de dados (e da lista fechada: `scopeForAudit` e a ferramenta de migração de PDFs)
  consulta as tabelas de conta; toda função do repositório que lê ou escreve dado de conta exige `TenantScope`; **os filtros efetivos são
  testados com dados de duas contas**, não só as assinaturas.
- [ ] **MT-12** Login: e-mail inexistente, senha errada, conta suspensa e e-mail fora da lista dão a mesma resposta externa; há limite por
  par endereço+e-mail e por endereço, com mapa de tamanho máximo.
- [ ] **MT-13** O operador cria conta e usuário; a senha inicial aparece **uma vez**, não é gravada em log nem no banco, e `must_change_password`
  bloqueia todas as rotas, exceto a troca de senha, até a troca.
- [ ] **MT-14** As migrações `005` e `006` aplicam sobre uma cópia do esquema atual, preenchem o histórico na conta interna sem perda de linhas
  (contagens iguais antes e depois) e a reversão restaura o estado anterior.
- [ ] **MT-15** Sem `GMN_SAAS_CUSTOMER_LOGIN=1`, usuário de conta não entra e sessões existentes são negadas; o operador entra como hoje.
- [ ] **MT-16** Nenhum log traz e-mail, senha, token, nome de empresa auditada ou conteúdo de relatório; só IDs internos e códigos.
- [ ] **MT-17** Contabilidade das chamadas: nova tentativa, página a mais, tempo esgotado e retomada reservam cada chamada **antes** de
  sair, uma única vez por chave `(auditId, tipo, ponto-ou-página, tentativa)`; a retomada não cobra `AUDIT` de novo.
- [ ] **MT-18** Revogação: redefinir a senha, trocar a senha, suspender ou trocar a conta do usuário invalida as sessões anteriores (`sv`);
  cookie `v: 1` e cookie com segredo antigo são negados.
- [ ] **MT-19** O banco recusa (com erro de chave estrangeira) uma linha que ligue registros de contas diferentes, em toda a cadeia
  campanha → lead → auditoria → rodada → ponto, inclusive a rodada anterior.
- [ ] **MT-20** O cache em memória nunca devolve lead ou campanha de outra conta; com o Supabase configurado ele não é lido.
- [ ] **MT-21** PDF: o caminho local inclui a conta e o UUID completo; dois PDFs de contas diferentes com mesmo nome de empresa não colidem; a
  busca por nome de arquivo só atende a conta interna; `/audits/*` é negado a usuário de conta.
- [ ] **MT-22** A varredura de reservas republica uma auditoria "reservada e não publicada" exatamente uma vez, ou a estorna exatamente uma vez
  (a mesma referência nunca estorna duas vezes).

## 7. Casos de borda

- **Usuário removido da conta ou trocado de conta** durante a sessão: a próxima requisição nega (`sv` e conta resolvidos por requisição).
- **Dois usuários da mesma conta** enfileiram a mesma auditoria ao mesmo tempo: a trava por conta devolve a auditoria já existente.
- **Virada do mês** com auditoria em andamento: cada chamada conta no mês em que é reservada; a auditoria, no mês em que começou.
- **Redis reiniciado** durante a reserva: a reserva está no banco, não no Redis; a trava é só dedupe; a varredura trata o job perdido.
- **Falha do banco** ao reservar: `503`, nada é gasto (falha fechada).
- **Resposta perdida do enqueue** (o cliente repete o pedido): a reserva e a auditoria nascem na mesma transação; o pedido repetido cai na trava
  por conta e devolve a auditoria existente; nada é cobrado duas vezes.
- **Histórico antigo:** continua pertencendo à conta interna; nenhuma rota de cliente o serve.
- **Conta sem cota definida:** tudo 0 (nega). Cota nunca é implícita.
- **Operador que também usa as telas comuns:** vê só a conta interna (ver Q4).
- **Aba antiga aberta** depois de sair ou trocar de conta: respostas com `no-store`, estado limpo no logout, resposta tardia descartada.
- **Reversão de código depois do primeiro cliente:** nunca para antes da S2 (devolveria leituras globais); ver §10.

## 8. Segurança

- **Autenticação:** sessão assinada (HMAC) com segredo próprio, 12 h, `HttpOnly`, `SameSite=Strict`, `Secure`, versão revogável. Falha fechada sem configuração.
- **Autorização:** ordem fixa: autenticação → autorização (operador ou conta ativa) → validação (zod) → regra de negócio.
- **Isolamento:** escopo da sessão, tipo opaco, 404 para recurso alheio, **chaves estrangeiras compostas no banco**, teste de varredura (MT-11),
  Worker que reconstrói tudo do banco e teste cruzado em **todas** as rotas de cliente. O RLS "negar tudo" é mantido (também nas tabelas novas)
  como segunda barreira contra as chaves públicas; **a chave de serviço ignora RLS**, e por isso a barreira real contra erro de código é o
  repositório tipado mais as chaves compostas (ADR-0005).
- **Dados:** e-mail do usuário é dado pessoal; dados de empresas vêm de fonte pública; relatórios são confidenciais do cliente. Retenção,
  exclusão e termos: onda S6, com revisão jurídica externa.
- **Ameaças:** `docs/security/threats/saas-multi-tenant.md`.

## 9. Observabilidade

- **Logs estruturados** (`src/lib/logger.ts`), com `correlation_id`, `organization_id` e `user_id` (IDs internos, nunca e-mail):
  `tenant.denied` (404/403 por escopo), `quota.reserved`, `quota.exceeded`, `quota.refunded`, `tenant.mismatch`, `account.suspended`,
  `session.revoked`, `admin.account_created`, `admin.limit_changed`, `admin.password_reset`.
- **Métricas:** consumo por conta e por mês; contagem de `quota.exceeded`; chamadas pagas por conta por dia.
- **Alertas** (aviso ao operador na área de administração): conta a 80 % e a 100 % de qualquer limite; qualquer `tenant.mismatch`
  (deve ser zero); chamadas pagas do dia acima de um teto global definido pelo operador.

## 10. Plano de implantação

- **Sinalizador:** `GMN_SAAS_CUSTOMER_LOGIN` (padrão desligado). O código de isolamento fica **sempre ligado**: o operador já pertence à
  conta interna, então o sistema se comporta como hoje até o primeiro cliente existir.
- **Ordem segura:** homologação com o laboratório Supabase → ensaio com duas contas fictícias (S7) → só então produção.
- **Migrações:** `005`/`006` nascem em `supabase/proposed/`, são aplicadas e ensaiadas no laboratório; **aplicar na produção exige
  autorização do responsável** (e cópia de segurança do banco antes).
- **Parada curta na migração:** depois da `006`, a versão anterior à S2 não grava mais nada (falta a conta), e a versão nova não funciona sem a
  `005` e a `006`. Ordem: parar web e Worker → cópia de segurança → `005` e `006` → subir a versão nova. A `006` aborta se houver auditoria em
  andamento ou se a `003` não estiver em vigor. **A partir da S2b, nenhum deploy da `main` sai sem essas migrações no banco daquele ambiente.**
- **Ações do responsável (não podem ser feitas por mim):** definir `GMN_SESSION_SECRET` no ambiente (antes de ligar o login de contas); aprovar
  o deploy de produção; autorizar a migração em produção; decidir os limites do plano inicial; contratar a revisão jurídica.
- **Reversão:** as migrações têm reversão testada (a da `006` recusa rodar se já houver dado de cliente); o sinalizador desliga o login de contas (e nega as sessões delas) sem desfazer dados. **Depois
  do primeiro cliente, o código nunca volta para antes da S2**: o caminho é desligar o sinalizador e, se preciso, suspender as contas.
- **Compatibilidade:** rotas e telas do operador seguem iguais; o operador entra de novo uma vez (cookie `v: 2`); respostas de rotas de cliente
  ganham apenas o filtro por conta.

## 11. Decisões do responsável (21/12/2026: "aprovada", com as recomendações abaixo)

| # | Pergunta | Decisão (recomendação aprovada) |
|---|---|---|
| Q1 | Auditoria que falha gasta a cota do cliente? | Não, se falhou antes de qualquer chamada paga; se já gastou chamadas, só a sobra da base volta |
| Q2 | Reaproveitar o resultado de outra conta para a mesma empresa (economiza chamadas)? | Não na versão 1: isola e evita vazar que um cliente auditou aquela empresa |
| Q3 | O cliente vê o histórico antigo do operador? | Não; fica na conta interna |
| Q4 | O operador pode abrir os dados de um cliente para dar suporte? | Não na versão 1: só vê uso e estado; se precisar, entra numa onda própria, com registro de cada acesso |
| Q5 | Quantos usuários por conta? | Definido pelo operador, máximo 5 |
| Q6 | Como o usuário recebe a senha inicial? | Senha de uso único mostrada ao operador, que repassa; troca obrigatória no primeiro acesso. Sem e-mail automático (evita serviço novo) |
| Q7 | Limites do plano inicial | O responsável define (por exemplo, 10 auditorias e 30 buscas por mês); o preço fica fora do sistema. O limite de chamadas deve ser maior que auditorias × 49 para sobrar margem de nova tentativa |
| Q8 | Termos de uso e política de privacidade | Rascunho meu na S6; **revisão por advogado antes do primeiro cliente** |
| Q9 | Manter o provedor alternativo DataForSEO desligado no SaaS? | Sim (regra "sem novos serviços pagos") |
| Q10 | Atualizar `CLAUDE.md` e `NOTES.md` ("ferramenta interna, não é SaaS") | Sim (feito na S0) |
| Q11 | Faltou saldo no meio de uma auditoria: terminar com os pontos que faltam marcados "sem leitura" ou pausar? | Terminar com cobertura menor e aviso: pausar exigiria retomada parcial do Campo de Batalha, que hoje não existe (`audit-liveness.ts:28-33`) |

## 12. Referências

- ADR-0005 (isolamento por conta); modelo de ameaças `saas-multi-tenant.md`; plano de ondas S0–S7.
- Código lido: `src/lib/auth/*`, `src/middleware.ts`, `src/lib/supabase.ts`, `src/app/api/**`, `src/agents/*`, `src/workers/audit-worker.ts`,
  `src/lib/api-limits.ts`, `src/lib/rate-limit.ts`, `src/lib/resilience.ts`, `src/lib/pdf/*`, `supabase/migrations/*`,
  `supabase/proposed/003_rls_hardening.sql`.
- Spec de apoio: `docs/specs/link-audit-observability.md` (padrão de logs e correlation id).
