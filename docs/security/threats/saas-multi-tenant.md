# Modelo de ameaças: SaaS multi-cliente, primeira versão (contas, isolamento e cotas)

- **Date**: 2026-12-21 (revisão 2, depois da revisão independente de três workers)
- **Author(s)**: manager, a partir do código lido em `5d9e26a`
- **Owner / Tracking**: manager; cada ameaça aponta a onda em "Onde" (`docs/plan/implementation-waves.md`, S0–S7)
- **Escala**: Likelihood e Impact em Low, Medium, High, Critical; **Risk = Likelihood × Impact** lido na mesma escala. Mitigações separadas em código, configuração e processo quando há mais de uma
- **Status**: Draft (entregue com a spec; nada foi implementado; cada onda S1–S7 atualiza a coluna "Estado")
- **Scope**: contas e membros, sessão e papéis, isolamento dos dados de cliente (campanhas, leads, auditorias, PDFs), fila e Worker,
  cotas e gasto com provedores pagos, console do operador, login de clientes
- **Linked spec**: `docs/specs/saas-multi-tenant-v1.md`
- **Linked ADR(s)**: `docs/adr/0005-saas-tenant-isolation.md`

## 1. Overview

Hoje um único operador usa a ferramenta; a fronteira de confiança é "tem sessão ou não". Com clientes pagantes entram **usuários
externos autenticados e potencialmente hostis**, que não podem ver dados uns dos outros, não podem acessar a área do operador e não
podem gastar além do contratado. Como a aplicação fala com o banco pela chave de serviço (ignora RLS), o isolamento é responsabilidade
do código da aplicação (ADR-0005).

## 2. Assets

- Dados de cada cliente: campanhas, leads, auditorias, relatórios PDF, e-mail e senha dos usuários.
- O dinheiro do operador: cada auditoria gasta no mínimo 49 chamadas pagas (sem teto garantido hoje); prospecção, 2 por tentativa.
- A área do operador (inclui a Auditoria por Link, com assinatura e livro) e a chave de serviço do banco.
- Disponibilidade: um cliente não pode esgotar a fila nem o provedor para os outros.
- Reputação e conformidade (LGPD).

## 3. Actors

| Actor | Trust level | Notes |
|---|---|---|
| Visitante | untrusted | só chega ao login; tentativa de força bruta |
| Cliente autenticado | low | pode tentar acessar dados de outro cliente, a área do operador ou gastar além da cota |
| Operador da plataforma | high | lista `GMN_OPERATOR_EMAILS`; erra e pode ter a conta comprometida |
| Worker / fila | high, não infalível | job vem do Redis, que não é fronteira de confiança |
| Provedor (Serper) | low | resposta é dado não confiável |
| Atacante externo | hostile | |

## 4. Data flow diagram

```mermaid
flowchart LR
  C[Cliente] -- sessão --> W[Web / API]
  O[Operador] -- sessão + lista --> W
  W -.trust boundary.-> DB[(Supabase: chave de serviço)]
  W -.trust boundary.-> R[(Redis: fila e travas)]
  R --> K[Worker]
  K -.trust boundary.-> DB
  K -.trust boundary.-> P[Serper]
  W -.trust boundary.-> F[(PDFs: disco e bucket)]
```

## 5. STRIDE analysis

| Componente | S | T | R | I | D | E | Notas |
|---|---|---|---|---|---|---|---|
| Login e sessão | x | x |  | x | x | x | cookie forjado ou reaproveitado; enumeração de contas; força bruta |
| Guardas (`requireTenant` / `requireOperator`) | x |  |  | x |  | x | cliente chegando a rota do operador |
| Repositório de dados |  | x |  | x |  | x | consulta sem escopo = vazamento entre clientes |
| Fila e Worker |  | x | x | x | x | x | payload adulterado; trava e dedupe globais |
| Cota (`usage_events`) |  | x | x |  | x | x | corrida entre pedidos; contornar por retentativa ou provedor alternativo |
| PDFs |  |  |  | x |  |  | UUID sem dono; caminho previsível |
| Console do operador | x | x | x | x |  | x | CSRF; senha inicial; ação sem registro |
| Backups e logs |  |  |  | x |  |  | dados de todos os clientes juntos; PII em log |

Repúdio (R) aparece onde falta registro de quem fez o quê: cota e console.

## 6. Threats (prioritized)

Estado de todas: **aberto** até a onda indicada em "Onde".

### T-MT-01 [CRITICAL] Information disclosure / Elevation — Acesso a dado de outra conta (IDOR)

- **Vector**: cliente usa o `id` de uma campanha, lead, auditoria ou PDF de outra conta; ou manda `organizationId` na requisição.
- **Likelihood**: High (é o primeiro teste de qualquer cliente curioso). **Impact**: Critical. **Risk**: Critical.
- **Mitigation**: escopo só da sessão (`TenantScope` opaco); repositório exige o escopo; recurso alheio = 404 sem diferença
  observável; teste de varredura (MT-11) e teste cruzado A×B em toda rota de cliente (MT-01 a MT-03).
- **Onde**: S1 (tipo e guarda), S2 (dados), S7 (ataque no ensaio).

### T-MT-02 [CRITICAL] Elevation — Cliente acessa a área do operador

- **Vector**: cliente chama `/api/link-audit/**`, `/api/admin/**` ou `/api/system/health`; ou forja `k:'A'` no cookie.
- **Likelihood**: Medium. **Impact**: Critical (assinatura, livro, administração). **Risk**: High.
- **Mitigation**: `requireOperator` continua significando só a lista `GMN_OPERATOR_EMAILS`, reavaliada a cada requisição; o campo `k` só
  antecipa a negação no middleware; assinatura HMAC com segredo próprio (`GMN_SESSION_SECRET`); MT-04.
- **Onde**: S1.

### T-MT-03 [HIGH] Tampering / Information disclosure — Dedupe e reaproveitamento entre contas

- **Vector**: hoje a trava `gmn:enqueue-lock` e `getLatestCompletedAudits` são globais; um cliente receberia a auditoria de outro ou
  descobriria que a empresa foi auditada.
- **Likelihood**: High se não corrigido. **Impact**: High. **Risk**: High.
- **Mitigation**: trava e deduplicação por conta; sem reaproveitamento entre contas (MT-09).
- **Onde**: S2.

### T-MT-04 [HIGH] Tampering — Job adulterado ou injetado na fila

- **Vector**: quem alcançar o Redis (ou um bug) cria ou altera um job com outro `organizationId` ou outro `auditId`.
- **Likelihood**: Low (Redis interno). **Impact**: High. **Risk**: Medium.
- **Mitigation**: o Worker usa só o `auditId` do job e reconstrói do banco conta, lead, palavra-chave, centro e grade; divergência é recusada sem
  chamar provedor e sem gravar `FAILED` na auditoria de outra conta (`TENANT_MISMATCH`, MT-08). Hoje o conteúdo do job é aceito como verdadeiro
  (`src/workers/audit-worker.ts:40-79`).
- **Onde**: S2.

### T-MT-05 [HIGH] Denial of wallet / Race — Estouro de cota

- **Vector**: pedidos simultâneos passam pela checagem ao mesmo tempo; retentativas (3 por ponto por padrão, configurável) e páginas extras gastam
  fora da contagem; um tempo esgotado não cancela a chamada, que pode ser cobrada e repetida; resposta perdida repete o pedido; o provedor
  alternativo foge da contagem.
- **Likelihood**: High para um cliente que automatiza. **Impact**: High (dinheiro). **Risk**: High.
- **Mitigation**: teto rígido. Reserva atômica em SQL **antes de cada chamada** (MT-06, MT-07, MT-17); `start_audit` cria a auditoria e reserva na mesma
  transação, com `jobId = auditId` e varredura de reservas órfãs (MT-22); chave de idempotência por `(auditId, tipo, ponto-ou-página, tentativa)`;
  DataForSEO desligado no modo SaaS; alerta a 80 % e 100 % (cálculo na S3, exibição na S4).
- **Onde**: S3 e S4.

### T-MT-06 [HIGH] Spoofing / Elevation — Conta suspensa continua operando

- **Vector**: sessão válida por até 12 h depois do bloqueio.
- **Likelihood**: Medium. **Impact**: Medium. **Risk**: Medium.
- **Mitigation**: conta e estado resolvidos no banco **a cada requisição**; versão de sessão (`sv`) aumentada na suspensão (MT-18); o Worker confere a
  conta ao reivindicar o job e antes de cada reserva de chamada (MT-05).
- **Onde**: S1 (requisições) e S3 (Worker e reservas).

### T-MT-07 [MEDIUM] Spoofing — Força bruta e enumeração de contas no login

- **Vector**: tentativa de senhas; mensagens diferentes revelam se o e-mail existe.
- **Likelihood**: High. **Impact**: Medium. **Risk**: Medium.
- **Mitigation**: resposta única para as falhas; limite por conta e por endereço (já existe para o operador; estende-se aos clientes); MT-12.
  Limitadores em memória por processo: aceitável com uma réplica do site (registrar se escalar).
- **Onde**: S1.

### T-MT-08 [MEDIUM] Information disclosure — Senha inicial e redefinição

- **Vector**: a senha de uso único aparece em log, resposta guardada, histórico do navegador ou chat.
- **Likelihood**: Medium. **Impact**: High (conta do cliente). **Risk**: Medium.
- **Mitigation**: exibida uma única vez ao operador, nunca gravada nem logada; troca obrigatória no primeiro acesso, com todas as rotas bloqueadas até lá;
  `reset-password` registra quem e quando (sem a senha) e invalida as sessões anteriores; MT-13, MT-16, MT-18.
- **Onde**: S4 (criação e redefinição) e S5 (troca de senha).

### T-MT-09 [MEDIUM] Tampering / Repudiation — Console do operador

- **Vector**: CSRF contra `/api/admin/**`; alteração de limite sem registro.
- **Likelihood**: Low. **Impact**: High. **Risk**: Medium.
- **Mitigation**: `crossOriginViolation` e zod em todo `POST`/`PATCH`; eventos `admin.*` com quem, quando e valor anterior e novo.
- **Onde**: S4.

### T-MT-10 [MEDIUM] Information disclosure — Listas globais e diagnósticos

- **Vector**: `/api/campaigns`, `/api/system/health` e `/api/link-audit/evidence` listam tudo (hoje sem dono).
- **Likelihood**: High se não corrigido. **Impact**: Medium. **Risk**: Medium.
- **Mitigation**: listas de cliente filtradas por conta; `health` e evidências só do operador.
- **Onde**: S1 e S2.

### T-MT-11 [MEDIUM] Information disclosure — PDFs e arquivos

- **Vector**: o nome local usa só 8 caracteres do UUID e a leitura procura pelo nome do arquivo em pastas compartilhadas (colisão ou adivinhação);
  `/audits/*` servindo arquivo antigo; ferramenta de migração com acesso direto ao banco.
- **Likelihood**: Low. **Impact**: High. **Risk**: Medium.
- **Mitigation**: diretório por conta e UUID completo; busca por nome e legado só para a conta interna; `/audits/*` negado a usuário de conta (MT-21);
  a ferramenta de migração fica numa lista fechada de exceções do MT-11. `public/audits` foi esvaziado em 17/10/2026 (`NOTES.md`, G4); conferir o
  estado real do ambiente de produção na S7 (**não verificado**).
- **Onde**: S2 e S7.

### T-MT-12 [MEDIUM] Information disclosure — Logs, backups e exclusão

- **Vector**: e-mail e nome de empresa em log; backup com todos os clientes; cliente pede exclusão (LGPD) e restam cópias.
- **Likelihood**: Medium. **Impact**: High (legal). **Risk**: Medium.
- **Mitigation**: só IDs internos em log (MT-16); procedimento de exclusão por conta e política de retenção na onda S6; termos e privacidade com revisão jurídica.
- **Onde**: S4 (logs) e S6 (retenção, exclusão e termos).

### T-MT-13 [HIGH] Spoofing / Elevation — Sessão que sobrevive a redefinição, troca de conta ou desligamento do login

- **Vector**: cookie sem versão continua válido por até 12 h depois de reset de senha, suspensão, troca de conta ou desligamento do sinalizador; cookie `v: 1` antigo.
- **Likelihood**: Medium. **Impact**: High. **Risk**: High.
- **Mitigation**: `sv` por usuário no cookie e no banco (MT-18); cookie `v: 1` recusado; sinalizador desligado nega também sessões existentes (MT-15); segredo próprio obrigatório com o login de contas ligado, sem alternativa.
- **Onde**: S1.

### T-MT-14 [HIGH] Tampering / Information disclosure — Relação entre registros de contas diferentes

- **Vector**: as chaves estrangeiras de hoje ligam só pelo `id`; um erro de código ou migração criaria, por exemplo, um lead de uma conta numa campanha de outra, e o isolamento por coluna não notaria.
- **Likelihood**: Low. **Impact**: High. **Risk**: Medium.
- **Mitigation**: `UNIQUE (organization_id, id)` e chaves estrangeiras compostas em toda a cadeia (MT-19); teste de filtros efetivos com duas contas (MT-11).
- **Onde**: S2.

### T-MT-15 [HIGH] Information disclosure — Cache em memória do processo

- **Vector**: `getLeadById` e outras leituras devolvem o `memoryStore` antes do banco (`src/lib/supabase.ts:137-146,293-299`); o processo web serve vários clientes.
- **Likelihood**: Medium. **Impact**: High. **Risk**: High.
- **Mitigation**: com o Supabase configurado, o cache não é lido; no desenvolvimento sem banco, as chaves incluem a conta (MT-20).
- **Onde**: S2.

## 7. Abuse cases

- Cliente A automatiza o enfileiramento, ou provoca tempos esgotados, para gastar o orçamento antes de a reserva fechar (T-MT-05).
- Cliente tenta `id` sequencial ou de outro cliente em todas as rotas e compara 403 com 404 para descobrir o que existe (T-MT-01).
- Cliente com sessão válida acessa `/auditoria-por-link` esperando que "estar logado" baste (T-MT-02).
- Operador cria usuário com e-mail digitado errado e a senha vai para a pessoa errada (T-MT-08; mitigado por troca obrigatória e reset).
- Dois clientes auditam a mesma empresa e um enxerga o resultado do outro (T-MT-03).

## 8. Residual risk

- **Erro de programação no repositório** é o risco que o desenho não elimina; as mitigações são o tipo opaco, as chaves compostas no banco, o teste de
  varredura, o teste cruzado em todas as rotas e a revisão por checklist. **Aceite pendente do responsável.**
- Limitadores em memória reiniciam com o processo e valem por instância; o teto real de gasto é a cota no banco.
- Sessão de até 12 h com papel `k` no cookie: o handler reavalia a cada requisição e o `sv` revoga, então o efeito de um papel desatualizado é só negar mais cedo.

## 9. References

- OWASP Top 10 (A01 Broken Access Control), OWASP ASVS V4 (controle de acesso), OWASP API Security Top 10 (BOLA, BFLA).
- `docs/specs/saas-multi-tenant-v1.md`, `docs/adr/0005-saas-tenant-isolation.md`, `docs/security/threats/link-audit-api-e-interface.md`.
