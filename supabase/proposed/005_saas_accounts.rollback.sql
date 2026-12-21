-- ============================================================================
-- REVERSÃO (NÃO APLICADA) da proposta 005_saas_accounts.sql                          (SaaS, onda S1a, 21/12/2026)
-- Volta ao estado anterior à 005: sem as 4 tabelas, as 3 funções de gatilho e a conta interna. Não toca nas 5 tabelas do GMN,
-- em auth nem em storage.
--
-- APAGA CONTAS E CONSUMO. Se existir qualquer conta de cliente, membro, cota ou evento de consumo, ABORTA, a menos que o responsável
-- confirme na MESMA sessão, depois de guardar uma cópia:
--     set gmn.saas_rollback_confirm = 'APAGAR-CONTAS-DO-SAAS';
-- Só com a conta interna criada pela 005 (aplicação recém-feita), roda sem confirmação. Os usuários do Supabase Auth não são apagados.
--
-- A confirmação vale uma vez: a reversão a apaga da sessão ao terminar.
--
-- Só apaga o que a 005 criou: as QUATRO tabelas com a marca de origem (comentário `gmn:005_saas_accounts`). Sem nenhuma delas, não faz
-- nada; com parte delas, ou com uma homônima sem a marca, ABORTA. Com a `006` aplicada (as tabelas do GMN apontam para organizations) o
-- DROP falha e nada muda: reverta a 006 antes. Por isso não há CASCADE aqui. Um único bloco DO (atômico).
-- ============================================================================
do $rollback$
declare
  v_tables constant text[] := array['usage_events', 'organization_quotas', 'organization_members', 'organizations']; -- filhas antes da mãe
  v_found integer := 0;
  v_rows bigint := 0;
  v_part bigint;
  t text;
begin
  perform pg_catalog.set_config('lock_timeout', '5s', true);
  foreach t in array v_tables loop
    continue when pg_catalog.to_regclass(pg_catalog.format('public.%I', t)) is null;
    v_found := v_found + 1;
    if pg_catalog.obj_description(pg_catalog.format('public.%I', t)::regclass, 'pg_class') is distinct from 'gmn:005_saas_accounts' then
      raise exception 'REVERSÃO da SAAS-005 abortada: public.% não tem a marca da 005 (outra origem); nada foi alterado.', t;
    end if;
  end loop;
  if v_found = 0 then
    raise notice 'Nada da SAAS-005 neste banco; nada a reverter.';
    return;
  end if;
  if v_found <> 4 then
    raise exception 'REVERSÃO da SAAS-005 abortada: só % das 4 tabelas existem (estado parcial, conferir à mão); nada foi alterado.', v_found;
  end if;

  foreach t in array v_tables loop
    execute pg_catalog.format('lock table public.%I in access exclusive mode', t); -- nenhuma conta nasce entre a contagem e o DROP
    execute pg_catalog.format('select pg_catalog.count(*) from public.%I', t)
      || case t when 'organizations' then $q$ where kind <> 'INTERNAL'$q$ else '' end into v_part;
    v_rows := v_rows + v_part;
  end loop;
  if v_rows > 0 and coalesce(pg_catalog.current_setting('gmn.saas_rollback_confirm', true), '') <> 'APAGAR-CONTAS-DO-SAAS' then
    raise exception 'REVERSÃO da SAAS-005 abortada: há % linha(s) de contas, membros, cotas ou consumo; apagar exige a confirmação do responsável (cabeçalho); nada foi alterado.', v_rows;
  end if;

  foreach t in array v_tables loop
    execute pg_catalog.format('drop table public.%I', t);
  end loop;
  drop function public.gmn_usage_events_append_only();
  drop function public.gmn_member_revoke_sessions();
  drop function public.gmn_organization_revoke_sessions();
  perform pg_catalog.set_config('gmn.saas_rollback_confirm', '', false);
end
$rollback$;
