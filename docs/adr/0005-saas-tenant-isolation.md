# 0005. Isolamento por conta no SaaS: banco compartilhado, escopo vindo da sessão e repositório tipado

- **Date**: 2026-12-21
- **Status**: Accepted (2026-12-21, com a aprovação da spec `saas-multi-tenant-v1.md`)
- **Deciders**: responsável pelo projeto (aprovou a spec em 21/12/2026); proposta do manager
- **Tags**: architecture, security, saas, multi-tenant

## Context

O produto vira SaaS: vários clientes no mesmo sistema, cada um vendo só os próprios dados (campanhas, leads, auditorias, PDFs) e
gastando de uma cota própria. Hoje não existe a noção de cliente (`docs/specs/saas-multi-tenant-v1.md` §4): as tabelas não têm dono, o
login só aceita a lista do operador e a aplicação acessa o banco com a chave de serviço, que **ignora o RLS**.

Forças: a base já está em Supabase (Postgres) e a pilha é Next.js + Worker BullMQ; a equipe é de uma pessoa mais agentes; o custo
de cada cliente precisa ser baixo; um vazamento entre clientes é o pior defeito possível; não podemos reescrever a camada de dados
inteira antes de ter o primeiro cliente; "sem novos serviços pagos" vale.

## Decision

1. **Um banco, um esquema, coluna `organization_id` em toda tabela de dados de cliente.** Conta (`organizations`) e membros
   (`organization_members`, um usuário em uma só conta) ficam no mesmo banco.
2. **A conta vem só da sessão autenticada**, resolvida no banco a cada requisição (`requireTenant`). Nunca de parâmetro, corpo, query,
   caminho, cabeçalho ou conteúdo de job. O resultado é um tipo opaco, `TenantScope`. Para o Worker existe uma única fábrica interna
   (`scopeForAudit`) que lê a conta da linha da auditoria no banco.
3. **O repositório de dados é a única porta para as tabelas de conta** e toda função dele exige `TenantScope`. Um teste de varredura
   (MT-11) falha se outro módulo consultar essas tabelas ou se uma função de dados de conta aceitar a conta por outro caminho.
4. **Recurso de outra conta responde 404**, igual a um recurso que não existe.
5. **O Worker não confia no job:** usa só o `auditId` e reconstrói do banco conta, lead, palavra-chave, centro e grade; recusa divergência.
   **O banco também recusa relações entre contas:** chaves estrangeiras compostas `(organization_id, <pai>_id)` em toda a cadeia.
6. **O RLS "negar tudo" atual (`003`) é mantido** como segunda barreira contra as chaves públicas. Como a aplicação usa a chave de
   serviço, **o RLS não protege contra erro da própria aplicação**; essa proteção é o item 3 mais os testes cruzados em toda rota.
7. **Cota no banco, com teto rígido:** reserva atômica por função SQL, com livro só de acréscimo (`usage_events`), **antes de cada chamada paga**;
   a auditoria e a reserva nascem na mesma transação.

## Consequences

### Positive

- Menor mudança sobre o código existente; um único banco para operar, copiar e migrar.
- O isolamento é verificável por teste automático (tipo + varredura + teste cruzado), não por disciplina.
- Cota atômica evita corrida entre pedidos simultâneos, e as chaves compostas fazem o próprio banco barrar relações entre contas.

### Negative

- Uma falha no repositório ou um acesso direto novo ao banco vaza dados entre clientes: o risco é do código, não do banco. Mitigação:
  MT-11 no CI e revisão de cada PR por checklist de isolamento.
- Todas as consultas ganham `organization_id`; migração de dados em tabelas existentes (nula → preenchida → `NOT NULL`).
- Backups e exportações contêm dados de todos os clientes; a exclusão de um cliente exige procedimento próprio (onda S6).

### Neutral / follow-ups

- Revisitar RLS "de verdade" (políticas por conta) se um dia o acesso passar a usar o JWT do usuário ou uma conexão Postgres sem
  `BYPASSRLS`; isso exige reescrever a camada de dados e não é pré-requisito do primeiro cliente.
- Se aparecer cliente com exigência contratual de isolamento físico, o caminho é um projeto Supabase por cliente (custo novo, decisão do responsável).

## Alternatives considered

- **Um esquema Postgres por cliente.** Isolamento mais forte, mas migrações e conexões multiplicam por cliente e o cliente do Supabase não troca de esquema por requisição de forma simples. Rejeitado para a versão 1.
- **Um projeto Supabase por cliente.** Isolamento máximo, porém custo e operação crescem linearmente e vira serviço pago novo. Rejeitado; fica como caminho para exigência contratual.
- **RLS por conta com o JWT do usuário.** É o desenho "de manual", mas exige reescrever toda a camada de dados (hoje com chave de serviço) e o Worker não tem JWT de usuário. Adiado.
- **`SET LOCAL` com RLS em conexão direta.** Promissor, mas exige abandonar o PostgREST do `supabase-js` para essas tabelas. Adiado.
- **Conta vinda de um campo da requisição validado pelo servidor.** Rejeitado: é a origem clássica de vazamento entre clientes.

## References

- Spec: `docs/specs/saas-multi-tenant-v1.md`. Modelo de ameaças: `docs/security/threats/saas-multi-tenant.md`.
- Related ADRs: 0003 (guarda externa do livro de cabeças, mesmo Supabase).
- `supabase/proposed/003_rls_hardening.sql` (RLS negar-tudo).
