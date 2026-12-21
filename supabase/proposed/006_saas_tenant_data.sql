-- ============================================================================
-- PROPOSTA (NÃO APLICADA): 006_saas_tenant_data.sql                                 (SaaS, onda S2a, 21/12/2026)
-- Dono de cada linha: `organization_id` nas 5 tabelas do GMN (spec `docs/specs/saas-multi-tenant-v1.md` §5.1; ADR-0005).
-- Fica em supabase/proposed/ DE PROPÓSITO: nenhuma ferramenta a aplica sozinha. Aplicar em produção exige autorização
-- expressa do responsável e cópia de segurança antes (spec §10). Depende da `003` e da `005`.
--
-- O que muda:
--   * todo o histórico passa a ser da conta INTERNAL. A coluna já nasce preenchida (valor padrão constante, retirado logo em seguida):
--     nenhuma linha é regravada, nenhum gatilho dispara e `updated_at` das auditorias antigas continua o mesmo;
--   * chaves estrangeiras COMPOSTAS (conta + pai) em toda a cadeia campanha → lead → auditoria → rodada → ponto, e na rodada anterior: o
--     banco recusa uma ligação entre contas mesmo que o código erre. As chaves simples atuais ficam como estão;
--   * `gmn_leads.field_provenance`: quais campos do lead foram de fato coletados. Hoje isso só existe na memória do processo web e se
--     perde; o Worker passa a montar o lead só com o banco, e sem isto trataria campo desconhecido como conhecido.
--
-- SEM valor padrão no fim, de propósito: gravar sem dizer a conta é erro, nunca vai parar na conta interna em silêncio. Consequência:
-- O CÓDIGO ANTERIOR À S2 NÃO GRAVA MAIS NADA DEPOIS DESTA MIGRAÇÃO. Pare o web e o Worker antes, aplique e suba a versão nova.
-- Por garantia ela aborta se houver auditoria em andamento (as chamadas pagas dela se perderiam).
--
-- Atômica (BEGIN … COMMIT), com pré e pós-validação: qualquer divergência desfaz tudo. Reaplicar aborta sem alterar nada.
-- Teste num PostgreSQL do Supabase descartável: supabase/proposed/local-test/saas-run.sh. Reversão: 006_saas_tenant_data.rollback.sql.
-- ============================================================================
begin;
set local lock_timeout = '5s';

-- 1) Pré-validações -----------------------------------------------------------
do $pre$
declare
  v_tables constant text[] := array['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'];
  v_running bigint;
  t text;
begin
  if pg_catalog.current_setting('server_version_num')::integer < 150000 then
    raise exception 'SAAS-006 abortada: exige PostgreSQL 15 ou mais novo; nada foi alterado.';
  end if;
  if pg_catalog.to_regclass('public.organizations') is null
     or pg_catalog.obj_description(pg_catalog.to_regclass('public.organizations'), 'pg_class') is distinct from 'gmn:005_saas_accounts' then
    raise exception 'SAAS-006 abortada: aplique antes a 005 (contas); nada foi alterado.';
  end if;
  if (select pg_catalog.count(*) from public.organizations where kind = 'INTERNAL') <> 1 then
    raise exception 'SAAS-006 abortada: deveria existir exatamente uma conta INTERNAL; nada foi alterado.';
  end if;
  foreach t in array v_tables loop
    if pg_catalog.to_regclass(pg_catalog.format('public.%I', t)) is null then
      raise exception 'SAAS-006 abortada: a tabela public.% não existe; nada foi alterado.', t;
    end if;
    execute pg_catalog.format('lock table public.%I in access exclusive mode', t); -- trava ANTES de conferir
    if exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = pg_catalog.format('public.%I', t)::regclass
                 and a.attname in ('organization_id', 'field_provenance') and not a.attisdropped) then
      raise exception 'SAAS-006 abortada: public.% já tem coluna da 006 (já aplicada ou nome em uso); nada foi alterado.', t;
    end if;
    -- sem a 003, a chave pública do Supabase leria dados de cliente
    if not (select c.relrowsecurity from pg_catalog.pg_class c where c.oid = pg_catalog.format('public.%I', t)::regclass)
       or pg_catalog.has_any_column_privilege('anon', pg_catalog.format('public.%I', t), 'SELECT, INSERT, UPDATE')
       or pg_catalog.has_any_column_privilege('authenticated', pg_catalog.format('public.%I', t), 'SELECT, INSERT, UPDATE') then
      raise exception 'SAAS-006 abortada: public.% está exposta a anon ou authenticated; aplique antes a 003; nada foi alterado.', t;
    end if;
  end loop;
  select pg_catalog.count(*) into v_running from public.gmn_audits
   where status not in ('COMPLETED', 'FAILED') and updated_at > pg_catalog.now() - interval '15 minutes';
  if v_running > 0 then
    raise exception 'SAAS-006 abortada: % auditoria(s) em andamento; espere terminar e pare o Worker; nada foi alterado.', v_running;
  end if;
end
$pre$;

-- 2) Dono de cada linha ---------------------------------------------------------
do $owner$
declare
  v_internal uuid;
  t text;
begin
  select id into strict v_internal from public.organizations where kind = 'INTERNAL';
  foreach t in array array['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'] loop
    execute pg_catalog.format('alter table public.%I add column organization_id uuid not null default %L', t, v_internal);
    execute pg_catalog.format('alter table public.%I alter column organization_id drop default', t);
    execute pg_catalog.format('comment on column public.%I.organization_id is %L', t, 'gmn:006_saas_tenant_data');
  end loop;
end
$owner$;

alter table public.gmn_leads
  add column field_provenance jsonb constraint gmn_leads_field_provenance_valid check (jsonb_typeof(field_provenance) = 'object');

-- 3) O banco recusa ligação entre contas -----------------------------------------
-- A raiz aponta para a conta; as outras herdam a conta do pai pela chave composta (a do pai precisa ser única para ser referenciada).
alter table public.prospecting_campaigns
  add constraint prospecting_campaigns_organization_fkey foreign key (organization_id) references public.organizations (id) on delete restrict,
  add constraint prospecting_campaigns_organization_id_key unique (organization_id, id);

alter table public.gmn_leads
  add constraint gmn_leads_organization_id_key unique (organization_id, id),
  add constraint gmn_leads_organization_campaign_fkey foreign key (organization_id, campaign_id)
    references public.prospecting_campaigns (organization_id, id) on delete cascade;

alter table public.gmn_audits
  add constraint gmn_audits_organization_id_key unique (organization_id, id),
  add constraint gmn_audits_organization_lead_fkey foreign key (organization_id, lead_id)
    references public.gmn_leads (organization_id, id) on delete cascade;

alter table public.gmn_battlefield_rounds
  add constraint gmn_battlefield_rounds_organization_id_key unique (organization_id, id),
  add constraint gmn_battlefield_rounds_organization_audit_fkey foreign key (organization_id, audit_id)
    references public.gmn_audits (organization_id, id) on delete cascade,
  add constraint gmn_battlefield_rounds_organization_lead_fkey foreign key (organization_id, lead_id)
    references public.gmn_leads (organization_id, id) on delete cascade,
  -- só a rodada anterior é anulada: anular também a conta violaria o NOT NULL e impediria apagar a rodada antiga
  add constraint gmn_battlefield_rounds_organization_previous_fkey foreign key (organization_id, previous_round_id)
    references public.gmn_battlefield_rounds (organization_id, id) on delete set null (previous_round_id);

alter table public.gmn_battlefield_points
  add constraint gmn_battlefield_points_organization_round_fkey foreign key (organization_id, round_id)
    references public.gmn_battlefield_rounds (organization_id, id) on delete cascade;

-- Lista de campanhas da conta, mais recentes primeiro. As outras buscas já partem de índice por empresa, lead, auditoria ou rodada.
create index idx_prospecting_campaigns_organization_created on public.prospecting_campaigns (organization_id, created_at desc);

-- 4) Pós-validações (qualquer falha desfaz TUDO) ----------------------------------
do $post$
declare
  t text;
  r text;
  v_foreign bigint;
  v_constraints integer;
begin
  foreach t in array array['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'] loop
    if not exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = pg_catalog.format('public.%I', t)::regclass
                     and a.attname = 'organization_id' and a.attnotnull and not a.atthasdef) then
      raise exception 'SAAS-006 falhou: organization_id de public.% deveria ser obrigatória e sem valor padrão; tudo foi desfeito.', t;
    end if;
    execute pg_catalog.format(
      $q$select pg_catalog.count(*) from public.%I x where not exists (select 1 from public.organizations o where o.id = x.organization_id and o.kind = 'INTERNAL')$q$, t)
      into v_foreign;
    if v_foreign <> 0 then
      raise exception 'SAAS-006 falhou: % linha(s) de public.% fora da conta interna; tudo foi desfeito.', v_foreign, t;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if pg_catalog.has_any_column_privilege(r, pg_catalog.format('public.%I', t), 'SELECT, INSERT, UPDATE, REFERENCES') then
        raise exception 'SAAS-006 falhou: % tem privilégio em public.%; tudo foi desfeito.', r, t;
      end if;
    end loop;
    if not pg_catalog.has_column_privilege('service_role', pg_catalog.format('public.%I', t), 'organization_id', 'SELECT')
       or not pg_catalog.has_column_privilege('service_role', pg_catalog.format('public.%I', t), 'organization_id', 'INSERT') then
      raise exception 'SAAS-006 falhou: service_role não lê ou não grava organization_id em public.%; tudo foi desfeito.', t;
    end if;
  end loop;
  select pg_catalog.count(*) into v_constraints from pg_catalog.pg_constraint
   where contype = 'f' and convalidated and conname in (
     'prospecting_campaigns_organization_fkey', 'gmn_leads_organization_campaign_fkey', 'gmn_audits_organization_lead_fkey',
     'gmn_battlefield_rounds_organization_audit_fkey', 'gmn_battlefield_rounds_organization_lead_fkey',
     'gmn_battlefield_rounds_organization_previous_fkey', 'gmn_battlefield_points_organization_round_fkey');
  if v_constraints <> 7 then
    raise exception 'SAAS-006 falhou: % das 7 chaves estrangeiras por conta estão válidas; tudo foi desfeito.', v_constraints;
  end if;
end
$post$;

commit;
