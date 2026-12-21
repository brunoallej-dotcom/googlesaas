-- ============================================================================
-- PROPOSTA (NÃO APLICADA): 005_saas_accounts.sql                                   (SaaS, onda S1a, 21/12/2026)
-- Contas, membros, cotas e registro de consumo do SaaS multi-cliente (spec `docs/specs/saas-multi-tenant-v1.md` §5.1; ADR-0005).
-- Fica em supabase/proposed/ DE PROPÓSITO: nenhuma ferramenta a aplica sozinha. Aplicar em produção exige autorização
-- expressa do responsável e cópia de segurança antes (spec §10).
--
-- SÓ ACRESCENTA. Não altera nem lê linha das 5 tabelas atuais (a coluna de conta nelas é a `006`, onda S2). Cria:
--   * organizations         conta; exatamente uma INTERNAL ("operação própria"), que nunca pode ser suspensa;
--   * organization_members  usuário do Supabase Auth em UMA conta; session_version revoga sessões;
--   * organization_quotas   limites do mês (sem linha = tudo zero);
--   * usage_events          consumo, só acréscimo.
--
-- Garantias que ficam NO BANCO, para não depender do app:
--   * RLS "negar tudo" e nenhum privilégio para anon, authenticated e PUBLIC;
--   * service_role com o mínimo: não apaga nada, não muda `kind` nem `user_id` e SÓ LÊ usage_events. Quem vai gravar consumo pelo app
--     é a função de reserva da onda S3 (teto rígido); até lá, só o dono das tabelas (o `postgres` do projeto) consegue;
--   * session_version só muda por gatilho: suspender ou reativar a conta, mudar o usuário de conta e gravar must_change_password
--     (redefinição ou troca de senha) derrubam as sessões. O app não escreve nela nem escolhe o valor inicial;
--   * membro não é apagado pelo app: apagar e recriar zeraria session_version e um cookie antigo voltaria a valer. Remover alguém
--     é a exclusão DEFINITIVA do usuário no Supabase Auth (a linha some junto; um usuário recriado tem outro UUID). Exclusão lógica ou
--     banimento no Auth não apaga a linha nem derruba sessão aberta: nesses casos, redefinir a senha pelo console do operador.
--
-- Atômica (BEGIN … COMMIT). PRÉ-VALIDA (esquema do GMN presente, nada da 005 já criado) e PÓS-VALIDA privilégios, RLS e a conta
-- interna: qualquer divergência desfaz tudo. Reaplicar aborta na pré-validação, sem alterar nada.
-- Teste num PostgreSQL do Supabase descartável: supabase/proposed/local-test/saas-run.sh. Reversão: 005_saas_accounts.rollback.sql.
-- ============================================================================
begin;
set local lock_timeout = '5s'; -- a chave estrangeira trava auth.users por um instante: melhor falhar do que segurar os logins

-- 1) Pré-validações -----------------------------------------------------------
do $pre$
declare
  t text;
begin
  foreach t in array array['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'] loop
    if pg_catalog.to_regclass(pg_catalog.format('public.%I', t)) is null then
      raise exception 'SAAS-005 abortada: a tabela public.% não existe (este não parece ser o banco do GMN); nada foi alterado.', t;
    end if;
  end loop;
  if pg_catalog.to_regclass('auth.users') is null then
    raise exception 'SAAS-005 abortada: auth.users não existe; nada foi alterado.';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role' and rolbypassrls) then
    raise exception 'SAAS-005 abortada: service_role não tem BYPASSRLS; nada foi alterado.';
  end if;
  foreach t in array array['organizations', 'organization_members', 'organization_quotas', 'usage_events'] loop
    if pg_catalog.to_regclass(pg_catalog.format('public.%I', t)) is not null then
      raise exception 'SAAS-005 abortada: public.% já existe (005 já aplicada ou nome em uso); nada foi alterado.', t;
    end if;
  end loop;
end
$pre$;

-- 2) Tabelas ------------------------------------------------------------------
create table public.organizations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  name text not null constraint organizations_name_valid check (name = btrim(name) and char_length(name) between 1 and 120),
  kind text not null constraint organizations_kind_valid check (kind in ('INTERNAL', 'CUSTOMER')),
  status text not null default 'ACTIVE' constraint organizations_status_valid check (status in ('ACTIVE', 'SUSPENDED')),
  created_at timestamptz not null default now(),
  terms_accepted_at timestamptz,
  constraint organizations_internal_always_active check (kind <> 'INTERNAL' or status = 'ACTIVE')
);
create unique index organizations_single_internal on public.organizations (kind) where kind = 'INTERNAL';

create table public.organization_members (
  user_id uuid primary key references auth.users (id) on delete cascade, -- chave primária = um usuário em uma só conta (versão 1)
  organization_id uuid not null references public.organizations (id) on delete restrict,
  email_normalized text not null constraint organization_members_email_unique unique
    constraint organization_members_email_normalized check (
      email_normalized = lower(btrim(email_normalized)) and char_length(email_normalized) between 3 and 254 and position('@' in email_normalized) > 1),
  must_change_password boolean not null default true,
  session_version integer not null default 1 constraint organization_members_session_version_valid check (session_version >= 1),
  created_at timestamptz not null default now()
);
create index organization_members_organization on public.organization_members (organization_id);

create table public.organization_quotas (
  organization_id uuid primary key references public.organizations (id) on delete restrict,
  audits_per_month integer not null default 0 constraint organization_quotas_audits_valid check (audits_per_month >= 0),
  prospects_per_month integer not null default 0 constraint organization_quotas_prospects_valid check (prospects_per_month >= 0),
  provider_calls_per_month integer not null default 0 constraint organization_quotas_provider_calls_valid check (provider_calls_per_month >= 0)
);

create table public.usage_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations (id) on delete restrict,
  -- mês civil em America/Sao_Paulo, gravado como o dia 1º; sem valor padrão: quem reserva decide (o estorno volta ao mês da reserva)
  period date not null constraint usage_events_period_first_day check (extract(day from period) = 1),
  kind text not null constraint usage_events_kind_valid check (kind in ('AUDIT', 'PROSPECT', 'PROVIDER_CALL')),
  units integer not null constraint usage_events_units_not_zero check (units <> 0), -- negativo = estorno
  ref_id text not null constraint usage_events_ref_valid check (char_length(ref_id) between 1 and 200),
  idempotency_key text not null constraint usage_events_idempotency_unique unique
    constraint usage_events_idempotency_valid check (char_length(idempotency_key) between 1 and 200),
  created_at timestamptz not null default now()
);
create index usage_events_consumption on public.usage_events (organization_id, period, kind);

-- 3) Regras que o app não pode burlar -----------------------------------------
create function public.gmn_usage_events_append_only() returns trigger
  language plpgsql set search_path = '' as $fn$
begin
  raise exception 'usage_events só aceita acréscimo (% recusado).', tg_op using errcode = '55000'; -- diferente de 42501: não se confunde com falta de privilégio
end
$fn$;
create trigger usage_events_no_change before update or delete on public.usage_events
  for each row execute function public.gmn_usage_events_append_only();
create trigger usage_events_no_truncate before truncate on public.usage_events
  for each statement execute function public.gmn_usage_events_append_only();

-- Dispara quando a COLUNA aparece no UPDATE, mesmo com o valor igual: redefinir a senha duas vezes seguidas revoga nas duas.
create function public.gmn_member_revoke_sessions() returns trigger
  language plpgsql set search_path = '' as $fn$
begin
  new.session_version := old.session_version + 1;
  return new;
end
$fn$;
create trigger organization_members_revoke_sessions before update of organization_id, must_change_password on public.organization_members
  for each row execute function public.gmn_member_revoke_sessions();

-- Nos dois sentidos de propósito: um membro criado por outra transação DURANTE a suspensão não é visto por ela; sem revogar também na
-- reativação, um cookie emitido naquele instante voltaria a valer. O UPDATE abaixo não muda valor: só dispara o gatilho acima.
create function public.gmn_organization_revoke_sessions() returns trigger
  language plpgsql set search_path = '' as $fn$
begin
  update public.organization_members set must_change_password = must_change_password where organization_id = new.id;
  return null;
end
$fn$;
create trigger organizations_revoke_sessions after update of status on public.organizations
  for each row when (old.status is distinct from new.status)
  execute function public.gmn_organization_revoke_sessions();

-- 4) A conta interna (a `006` entrega a ela todo o histórico atual) -------------
insert into public.organizations (name, kind) values ('Operação própria', 'INTERNAL');

-- 5) RLS "negar tudo" e privilégios mínimos -------------------------------------
do $acl$
declare
  t text;
begin
  foreach t in array array['organizations', 'organization_members', 'organization_quotas', 'usage_events'] loop
    execute pg_catalog.format('alter table public.%I enable row level security', t);
    execute pg_catalog.format(
      'create policy gmn_deny_all on public.%I as restrictive for all to anon, authenticated using (false) with check (false)', t);
    execute pg_catalog.format('revoke all on table public.%I from public, anon, authenticated, service_role', t);
  end loop;
end
$acl$;
revoke all on sequence public.usage_events_id_seq from public, anon, authenticated, service_role;
revoke all on function public.gmn_usage_events_append_only(), public.gmn_member_revoke_sessions(), public.gmn_organization_revoke_sessions()
  from public, anon, authenticated, service_role;

grant select on public.organizations to service_role;
grant insert (name, kind) on public.organizations to service_role;
grant update (name, status, terms_accepted_at) on public.organizations to service_role;
grant select on public.organization_members to service_role;
grant insert (user_id, organization_id, email_normalized) on public.organization_members to service_role;
grant update (organization_id, email_normalized, must_change_password) on public.organization_members to service_role;
grant select, insert, update on public.organization_quotas to service_role;
grant select on public.usage_events to service_role;

-- Marca de origem: a reversão só apaga tabela que a traga (uma tabela homônima de outra origem nunca é tocada)
comment on table public.organizations is 'gmn:005_saas_accounts';
comment on table public.organization_members is 'gmn:005_saas_accounts';
comment on table public.organization_quotas is 'gmn:005_saas_accounts';
comment on table public.usage_events is 'gmn:005_saas_accounts';

-- 6) Pós-validações (qualquer falha desfaz TUDO) --------------------------------
do $post$
declare
  t text;
  p text;
  r text;
  v_expected text;
  v_actual text;
begin
  foreach t in array array['organizations', 'organization_members', 'organization_quotas', 'usage_events'] loop
    foreach r in array array['anon', 'authenticated'] loop
      foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'] loop
        if pg_catalog.has_table_privilege(r, pg_catalog.format('public.%I', t), p) then
          raise exception 'SAAS-005 falhou: % tem % em public.%; tudo foi desfeito.', r, p, t;
        end if;
      end loop;
      if pg_catalog.has_any_column_privilege(r, pg_catalog.format('public.%I', t), 'SELECT, INSERT, UPDATE, REFERENCES') then
        raise exception 'SAAS-005 falhou: % tem privilégio de coluna em public.%; tudo foi desfeito.', r, t;
      end if;
    end loop;
    if not (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = pg_catalog.format('public.%I', t)::regclass) then
      raise exception 'SAAS-005 falhou: public.% sem RLS; tudo foi desfeito.', t;
    end if;
    if (select pg_catalog.count(*) from pg_catalog.pg_policy where polrelid = pg_catalog.format('public.%I', t)::regclass) <> 1 then
      raise exception 'SAAS-005 falhou: public.% deveria ter só a política gmn_deny_all; tudo foi desfeito.', t;
    end if;
    -- service_role: exatamente o concedido acima, coluna a coluna (privilégio de tabela aparece em todas as colunas)
    select pg_catalog.string_agg(pg_catalog.format('%s:%s', a.attname, x.priv), ' ' order by a.attnum, x.pos) into v_actual
      from pg_catalog.pg_attribute a
     cross join pg_catalog.unnest(array['INSERT', 'UPDATE', 'REFERENCES']) with ordinality as x(priv, pos)
     where a.attrelid = pg_catalog.format('public.%I', t)::regclass and a.attnum > 0 and not a.attisdropped
       and pg_catalog.has_column_privilege('service_role', a.attrelid, a.attnum, x.priv);
    v_expected := case t
      when 'organizations' then 'name:INSERT name:UPDATE kind:INSERT status:UPDATE terms_accepted_at:UPDATE'
      when 'organization_members' then
        'user_id:INSERT organization_id:INSERT organization_id:UPDATE email_normalized:INSERT email_normalized:UPDATE must_change_password:UPDATE'
      when 'organization_quotas' then
        'organization_id:INSERT organization_id:UPDATE audits_per_month:INSERT audits_per_month:UPDATE '
        || 'prospects_per_month:INSERT prospects_per_month:UPDATE provider_calls_per_month:INSERT provider_calls_per_month:UPDATE'
    end; -- usage_events: nenhum (nulo)
    if v_actual is distinct from v_expected then
      raise exception 'SAAS-005 falhou: service_role em public.% tem [%], esperado [%]; tudo foi desfeito.', t, v_actual, v_expected;
    end if;
    if not pg_catalog.has_table_privilege('service_role', pg_catalog.format('public.%I', t), 'SELECT')
       or pg_catalog.has_table_privilege('service_role', pg_catalog.format('public.%I', t), 'DELETE, TRUNCATE, TRIGGER, MAINTAIN') then
      raise exception 'SAAS-005 falhou: service_role sem SELECT, ou com DELETE, TRUNCATE, TRIGGER ou MAINTAIN em public.%; tudo foi desfeito.', t;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if pg_catalog.has_sequence_privilege(r, 'public.usage_events_id_seq', 'USAGE, SELECT, UPDATE')
       or pg_catalog.has_function_privilege(r, 'public.gmn_usage_events_append_only()', 'EXECUTE')
       or pg_catalog.has_function_privilege(r, 'public.gmn_member_revoke_sessions()', 'EXECUTE')
       or pg_catalog.has_function_privilege(r, 'public.gmn_organization_revoke_sessions()', 'EXECUTE') then
      raise exception 'SAAS-005 falhou: % tem privilégio na sequência ou nas funções da 005; tudo foi desfeito.', r;
    end if;
  end loop;
  if (select pg_catalog.count(*) from public.organizations) <> 1
     or not exists (select 1 from public.organizations where kind = 'INTERNAL' and status = 'ACTIVE') then
    raise exception 'SAAS-005 falhou: deveria existir só a conta INTERNAL ativa; tudo foi desfeito.';
  end if;
end
$post$;

commit;
