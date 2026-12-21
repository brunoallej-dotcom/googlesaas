-- ============================================================================
-- REVERSÃO (NÃO APLICADA) da proposta 006_saas_tenant_data.sql                       (SaaS, onda S2a, 21/12/2026)
-- Volta ao estado anterior à 006: sem `organization_id` nas 5 tabelas, sem as chaves por conta e sem `gmn_leads.field_provenance`.
-- Nenhuma linha é apagada nem regravada.
--
-- SÓ SERVE ANTES DO PRIMEIRO CLIENTE. Se existir uma única linha de conta de cliente, ABORTA, sem opção de forçar: tirar a coluna
-- misturaria os dados do cliente com os da operação. Nesse caso o caminho é desligar o login de contas e suspender as contas (spec §10).
--
-- A procedência dos leads capturados depois da 006 se perde. Se houver alguma, exige a confirmação do responsável, depois de guardar uma
-- cópia, na MESMA transação (assim a confirmação morre com ela, dê certo ou não):
--     begin;
--     set local gmn.saas_rollback_confirm = 'APAGAR-PROCEDENCIA-DOS-LEADS';
--     <este arquivo>
--     commit;
--
-- Só mexe nas 6 colunas com a marca da 006 (comentário `gmn:006_saas_tenant_data`). Sem nenhuma, não faz nada; com parte delas, ABORTA.
-- O código da S2 em diante não funciona sem a 006: volte o código antes. Um único bloco DO (atômico).
-- ============================================================================
do $rollback$
declare
  v_tables constant text[] := array['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'];
  v_found integer := 0;
  v_rows bigint;
  t text;
begin
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'REVERSÃO da SAAS-006 abortada: rode em READ COMMITTED (com uma fotografia antiga as conferências não veriam gravações recentes); nada foi alterado.';
  end if;
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  foreach t in array v_tables loop
    continue when pg_catalog.to_regclass(pg_catalog.format('public.%I', t)) is null;
    execute pg_catalog.format('lock table public.%I in access exclusive mode', t); -- trava ANTES de conferir
    select v_found + pg_catalog.count(*) into v_found from pg_catalog.pg_attribute a
     where a.attrelid = pg_catalog.format('public.%I', t)::regclass
       and (a.attname = 'organization_id' or (t = 'gmn_leads' and a.attname = 'field_provenance'))
       and pg_catalog.col_description(a.attrelid, a.attnum) = 'gmn:006_saas_tenant_data';
  end loop;
  if v_found = 0 then
    raise notice 'Nada da SAAS-006 neste banco; nada a reverter.';
    return;
  end if;
  if v_found <> 6 then
    raise exception 'REVERSÃO da SAAS-006 abortada: só % das 6 colunas têm a marca da 006 (estado parcial, conferir à mão); nada foi alterado.', v_found;
  end if;

  foreach t in array v_tables loop
    execute pg_catalog.format(
      $q$select pg_catalog.count(*) from public.%I x where not exists (select 1 from public.organizations o where o.id = x.organization_id and o.kind = 'INTERNAL')$q$, t)
      into v_rows;
    if v_rows > 0 then
      raise exception 'REVERSÃO da SAAS-006 abortada: % linha(s) de cliente em public.%; reverter misturaria os dados dele com os da operação; nada foi alterado.', v_rows, t;
    end if;
  end loop;
  select pg_catalog.count(*) into v_rows from public.gmn_leads where field_provenance is not null;
  if v_rows > 0 and coalesce(pg_catalog.current_setting('gmn.saas_rollback_confirm', true), '') <> 'APAGAR-PROCEDENCIA-DOS-LEADS' then
    raise exception 'REVERSÃO da SAAS-006 abortada: % lead(s) com procedência gravada; apagar exige a confirmação do responsável (cabeçalho); nada foi alterado.', v_rows;
  end if;

  foreach t in array v_tables loop
    execute pg_catalog.format('drop trigger %I on public.%I', t || '_owner_is_immutable', t);
  end loop;
  drop function public.gmn_owner_is_immutable();
  -- filhas antes das mães; as chaves e os índices que usam a coluna saem com ela
  alter table public.gmn_battlefield_points drop column organization_id;
  alter table public.gmn_battlefield_rounds drop column organization_id;
  alter table public.gmn_audits drop column organization_id;
  alter table public.gmn_leads drop column organization_id, drop column field_provenance;
  alter table public.prospecting_campaigns drop column organization_id;
end
$rollback$;
