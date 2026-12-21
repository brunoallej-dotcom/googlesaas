#!/usr/bin/env bash
# Teste LOCAL das propostas 005_saas_accounts.sql (contas, onda S1a) e 006_saas_tenant_data.sql (dono de cada linha, onda S2a) do
# SaaS, num PostgreSQL DESCARTÁVEL.
#
# Mesmo molde do guard-run.sh: imagem do Postgres do Supabase JÁ PRESENTE (`--pull never`), contêiner com `--network none` e
# `--rm`. As migrações rodam como `postgres` (sem superusuário, como no editor SQL do Supabase); as conferências, como
# `supabase_admin` com `SET ROLE` para cada papel. Aplica antes as migrações atuais (001 e 002) com linhas de exemplo e roda a
# 005 e a reversão nos dois estados possíveis do banco: sem a 003 (privilégios padrão abertos) e com a 003. A 006 exige as duas.
#
# Uso:  bash supabase/proposed/local-test/saas-run.sh [<imagem>]     (padrão: a do guard-run.sh, fixada por digest)
# Saída: "OK …" por verificação e "TODOS OS N TESTES LOCAIS DA 005 E DA 006 APROVADOS"; qualquer falha ⇒ código ≠ 0.
# Não faz parte do `npm test` (precisa de Docker). Não lê arquivo de ambiente e não usa senha real.
set -euo pipefail

# public.ecr.aws/supabase/postgres:17.11.0.018 — o mesmo digest do guard-run.sh
IMAGE="${1:-public.ecr.aws/supabase/postgres@sha256:7c31363a3f7434ff14945f1b8a4880e6eca8b362e197e88b87c476c77aa3cf8c}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PROPOSED="$HERE/.."
APPLIED="$HERE/../../migrations"
MIGRATION="$PROPOSED/005_saas_accounts.sql"
ROLLBACK="$PROPOSED/005_saas_accounts.rollback.sql"
TENANT="$PROPOSED/006_saas_tenant_data.sql"
TENANT_ROLLBACK="$PROPOSED/006_saas_tenant_data.rollback.sql"
NAME="gmn-saas-localtest-$$-$RANDOM"
COUNT=0
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

ok() { COUNT=$((COUNT + 1)); echo "OK    $1"; }
fail() { echo "FALHOU: $1" >&2; exit 1; }
eq() { [ "$2" = "$3" ] || fail "$1: esperado [$2], obtido [$3]"; }

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "imagem $IMAGE ausente (o teste não baixa nada: puxe-a antes, pelo digest)"
docker run -d --rm --pull never --network none --name "$NAME" -e POSTGRES_PASSWORD=sentinela-local "$IMAGE" >/dev/null

psql_as() { local user="$1"; shift; docker exec -i "$NAME" psql -h /var/run/postgresql -U "$user" -d postgres -v ON_ERROR_STOP=1 -Atq "$@"; }
admin() { psql_as supabase_admin "$@"; }
apply() { psql_as postgres -f - < "$1"; }
as_role() { admin -c "set role $1" -c "$2"; }
# o comando precisa FALHAR com a mensagem esperada
refused() {
  local label="$1" pattern="$2" out; shift 2
  if out="$("$@" 2>&1)"; then fail "$label: deveria ter sido recusado (saída: $out)"; fi
  echo "$out" | grep -Eq "$pattern" || fail "$label: recusa inesperada: $out"
}
# os N comandos (um por linha, na entrada) precisam falhar por falta de privilégio; roda tudo numa conexão só, como o papel dado
all_denied() {
  local role="$1" expected="$2" body="" line n=0
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    n=$((n + 1))
    body+="begin execute \$c\$$line\$c\$; raise exception 'PERMITIDO para $role: %', \$c\$$line\$c\$; exception when insufficient_privilege then null; end;"$'\n'
  done
  eq "comandos exercitados como $role" "$expected" "$n"
  admin -c "set role $role" -c "do \$d\$ begin $body end \$d\$"
}
# cada um dos N comandos (papel postgres) precisa violar a restrição de nome dado: "restrição|sql" por linha
all_violate() {
  local expected="$1" body="" name sql n=0
  while IFS='|' read -r name sql || [ -n "$name" ]; do
    [ -n "$name" ] || continue
    n=$((n + 1))
    body+="begin execute \$c\$$sql\$c\$; raise exception 'ACEITO, deveria violar $name'; exception when integrity_constraint_violation then get stacked diagnostics v = constraint_name; if v <> '$name' then raise exception 'violou %, esperado $name', v; end if; end;"$'\n'
  done
  eq "restrições exercitadas" "$expected" "$n"
  psql_as postgres -c "do \$d\$ declare v text; begin $body end \$d\$"
}
# retrato do que a 005 pode tocar: relações, colunas, restrições, funções, gatilhos, políticas, ACL e privilégios padrão
snapshot() {
  admin -c "select string_agg(c.relname || ':' || c.relkind::text || ':' || c.relrowsecurity || ':' || c.relowner::regrole || ':' || coalesce(obj_description(c.oid, 'pg_class'), '-') || ':' || coalesce(c.relacl::text, '-'), ',' order by c.relname) from pg_class c where c.relnamespace = 'public'::regnamespace" \
        -c "select string_agg(c.relname || '.' || a.attname || ':' || a.atttypid::regtype || ':' || a.attnotnull || ':' || coalesce(a.attacl::text, '-') || ':' || coalesce(col_description(a.attrelid, a.attnum), '-') || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-'), ',' order by c.relname, a.attnum) from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped" \
        -c "select string_agg(conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid), ',' order by conrelid::regclass::text, conname) from pg_constraint where connamespace = 'public'::regnamespace" \
        -c "select string_agg(indexdef, ',' order by indexname) from pg_indexes where schemaname = 'public'" \
        -c "select string_agg(p.oid::regprocedure || ':' || p.proowner::regrole || ':' || md5(p.prosrc) || ':' || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text) from pg_proc p where p.pronamespace = 'public'::regnamespace" \
        -c "select string_agg(tgrelid::regclass || ':' || tgname, ',' order by tgrelid::regclass::text, tgname) from pg_trigger where not tgisinternal" \
        -c "select count(*) from pg_trigger where tgrelid = 'auth.users'::regclass" \
        -c "select string_agg(polrelid::regclass || ':' || polname || ':' || polpermissive || ':' || polroles::text || ':' || coalesce(pg_get_expr(polqual, polrelid), '-') || ':' || coalesce(pg_get_expr(polwithcheck, polrelid), '-'), ',' order by polrelid::regclass::text) from pg_policy" \
        -c "select string_agg(defaclrole::regrole || ':' || defaclnamespace || ':' || defaclobjtype::text || ':' || defaclacl::text, ',' order by defaclrole, defaclnamespace, defaclobjtype) from pg_default_acl"
}
# conteúdo das 5 tabelas (inclusive updated_at), sem as colunas que a 006 acrescenta
contents() {
  local t sql=""
  for t in prospecting_campaigns gmn_leads gmn_audits gmn_battlefield_rounds gmn_battlefield_points; do
    sql+="${sql:+ || }(select count(*) || md5(coalesce(string_agg((to_jsonb(x) - 'organization_id' - 'field_provenance')::text, '|' order by id), '')) from public.$t x)"
  done
  admin -c "select $sql"
}

# a imagem reinicia o servidor e ainda aplica concessões depois de aceitar conexões: só segue com o catálogo ESTÁVEL
STABLE=""
for _ in $(seq 1 60); do
  FIRST="$(snapshot 2>/dev/null || true)"
  sleep 3
  SECOND="$(snapshot 2>/dev/null || true)"
  if [ -n "$FIRST" ] && [ "$FIRST" = "$SECOND" ] && psql_as postgres -c 'select 1' >/dev/null 2>&1; then STABLE=1; break; fi
done
[ -n "$STABLE" ] || fail "o catálogo da imagem não estabilizou"
eq "rede do contêiner" "lo" "$(docker exec "$NAME" sh -c 'ls /sys/class/net' | tr -d '[:space:]')"
eq "postgres não é superusuário (como no Supabase)" "f" "$(admin -c "select rolsuper from pg_roles where rolname = 'postgres'")"
ok "contêiner descartável sem rede, PostgreSQL $(admin -c 'show server_version'), catálogo estável"

# ---------------------------------------------------------------- 1. banco errado e esquema atual com linhas de exemplo
refused "banco sem o esquema do GMN" 'prospecting_campaigns não existe' apply "$MIGRATION"
eq "nada criado no banco errado" "t" "$(admin -c "select to_regclass('public.organizations') is null")"
ok "pré-validação: banco que não é o do GMN ⇒ aborta sem criar nada"

apply "$APPLIED/001_gmn_schema.sql" 2>/dev/null
apply "$APPLIED/002_audit_payloads.sql" 2>/dev/null
psql_as postgres >/dev/null <<'SQL'
insert into prospecting_campaigns (id, city, niche_keyword, center_lat, center_lng) values ('00000000-0000-4000-8000-000000000001', 'Cidade de Teste', 'nicho', 0, 0);
insert into gmn_leads (id, campaign_id, place_id, business_name, primary_category, frontier_rank, frontier_page, whatsapp_status, website_status, latitude, longitude)
  values ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'place-teste', 'Empresa de Teste', 'categoria', 12, 1, 'MISSING', 'MISSING', 0, 0);
insert into gmn_audits (id, lead_id, place_id, target_keyword, interest_center_lat, interest_center_lng) values ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'place-teste', 'nicho', 0, 0);
insert into gmn_battlefield_rounds (id, audit_id, lead_id, place_id, keyword_pure, center_lat, center_lng)
  values ('00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'place-teste', 'nicho', 0, 0);
insert into gmn_battlefield_points (round_id, point_index, row_index, col_index, latitude, longitude, distance_from_center_meters, read_status, visual_tier)
  values ('00000000-0000-4000-8000-000000000004', 0, 0, 0, 0, 0, 0, 'VALID', 'GREEN_TOP3');
SQL
UA='00000000-0000-4000-8000-0000000000a1'; UB='00000000-0000-4000-8000-0000000000b1'; UC='00000000-0000-4000-8000-0000000000c1'
admin -c "insert into auth.users (id, email) values ('$UA', 'a@exemplo.test'), ('$UB', 'b@exemplo.test'), ('$UC', 'c@exemplo.test')"
DATA="$(contents)"
ok "esquema atual (001 e 002) com uma linha em cada tabela"

# ---------------------------------------------------------------- 2. ida e volta nos dois estados do banco
round_trip() {
  local label="$1" before after
  before="$(snapshot)"
  apply "$MIGRATION"
  eq "$label: conta interna" "1|INTERNAL|ACTIVE" "$(admin -c "select count(*) || '|' || min(kind) || '|' || min(status) from organizations")"
  eq "$label: histórico intacto depois da 005" "$DATA" "$(contents)"
  refused "$label: reaplicar" 'organizations já existe' apply "$MIGRATION"
  apply "$ROLLBACK"
  after="$(snapshot)"
  eq "$label: catálogo depois da reversão" "$before" "$after"
  eq "$label: histórico intacto depois da reversão" "$DATA" "$(contents)"
  apply "$ROLLBACK" 2>/dev/null
  eq "$label: reversão repetida não muda nada" "$before" "$(snapshot)"
  ok "MT-14 (005) $label: aplica, preserva todas as linhas, recusa reaplicar e a reversão devolve o catálogo idêntico"
}
eq "sem a 003, anon herda privilégio em tabela nova" "t" "$(psql_as postgres -c 'create table public.sonda (id int)' -c "select has_table_privilege('anon', 'public.sonda', 'SELECT')" -c 'drop table public.sonda')"
round_trip "sem a 003"
refused "006 sem a 005" 'aplique antes a 005' apply "$TENANT"
apply "$MIGRATION"
BEFORE="$(snapshot)"
refused "006 sem a 003" 'aplique antes a 003' apply "$TENANT"
eq "006 recusada não muda nada" "$BEFORE" "$(snapshot)"
apply "$ROLLBACK"
ok "006: recusada sem a 005 e sem a 003 (a chave pública leria dados de cliente)"
admin -c "create schema if not exists storage" -c "create table if not exists storage.buckets (id text primary key, name text)" \
      -c "insert into storage.buckets (id, name) values ('gmn-audit-pdfs-private', 'gmn-audit-pdfs-private')" -c "grant usage on schema storage to postgres" -c "grant select on storage.buckets to postgres"
apply "$PROPOSED/003_rls_hardening.sql" 2>/dev/null
round_trip "com a 003"

# tabela homônima de outra origem: nem a 005 nem a reversão encostam nela
psql_as postgres -c "create table public.usage_events (de_outro_modulo int)"
refused "005 com tabela homônima" 'usage_events já existe' apply "$MIGRATION"
refused "reversão com tabela homônima" 'não tem a marca da 005' apply "$ROLLBACK"
eq "a tabela alheia continua lá" "de_outro_modulo" "$(admin -c "select attname from pg_attribute where attrelid = 'public.usage_events'::regclass and attnum > 0")"
psql_as postgres -c "comment on table public.usage_events is 'gmn:005_saas_accounts'"
refused "reversão com estado parcial" 'só 1 das 4 tabelas' apply "$ROLLBACK"
psql_as postgres -c "drop table public.usage_events"
ok "tabela homônima de outra origem ou estado parcial ⇒ a 005 e a reversão abortam sem tocar em nada"

# falha no meio desfaz tudo: um privilégio que a migração não prevê faz a pós-validação abortar
WITHOUT_ACCOUNTS="$(snapshot)"
admin -c "grant pg_read_all_data to anon"
refused "privilégio vazado por papel predefinido" 'anon tem SELECT' apply "$MIGRATION"
admin -c "revoke pg_read_all_data from anon"
eq "pós-validação desfaz tudo" "$WITHOUT_ACCOUNTS" "$(snapshot)"
ok "pós-validação: privilégio vazado por outro caminho ⇒ aborta e desfaz tudo"

apply "$MIGRATION"

# ---------------------------------------------------------------- 3. privilégios de verdade, papel a papel
for role in anon authenticated; do
  { for t in organizations organization_members organization_quotas usage_events; do
      printf '%s\n' "select 1 from public.$t" "insert into public.$t default values" "delete from public.$t" "truncate public.$t"
    done
    printf '%s\n' "update public.organizations set name = 'x'" "update public.organization_members set must_change_password = false" \
      "update public.organization_quotas set audits_per_month = 9" "update public.usage_events set units = 1" "select nextval('public.usage_events_id_seq')"
  } | all_denied "$role" 21
done
ok "anon e authenticated: nenhuma leitura, escrita ou sequência"

A="$(as_role service_role "insert into public.organizations (name, kind) values ('Conta A', 'CUSTOMER') returning id")"
B="$(as_role service_role "insert into public.organizations (name, kind) values ('Conta B', 'CUSTOMER') returning id")"
as_role service_role "insert into public.organization_members (user_id, organization_id, email_normalized) values ('$UA', '$A', 'a@exemplo.test'), ('$UB', '$B', 'b@exemplo.test')"
quota() { as_role service_role "insert into public.organization_quotas values ('$A', $1, $2, $3) on conflict (organization_id) do update set organization_id = excluded.organization_id, audits_per_month = excluded.audits_per_month, prospects_per_month = excluded.prospects_per_month, provider_calls_per_month = excluded.provider_calls_per_month returning audits_per_month || '|' || prospects_per_month || '|' || provider_calls_per_month"; }
eq "cota nova" "10|30|600" "$(quota 10 30 600)"
eq "cota alterada pelo mesmo upsert" "20|40|1200" "$(quota 20 40 1200)"
eq "membro nasce com troca de senha obrigatória" "t|1" "$(as_role service_role "select must_change_password || '|' || session_version from public.organization_members where user_id = '$UA'" | sed 's/true/t/')"
ok "service_role cria conta, membro e cota (inclusive por upsert); o membro nasce com troca de senha obrigatória"

all_denied service_role 14 <<SQL
delete from public.organizations
delete from public.organization_members
delete from public.organization_quotas
truncate public.organization_members
update public.organizations set kind = 'INTERNAL' where id = '$A'
update public.organization_members set user_id = '$UC' where user_id = '$UA'
update public.organization_members set session_version = 1 where user_id = '$UA'
insert into public.organization_members (user_id, organization_id, email_normalized, session_version) values ('$UC', '$A', 'c@exemplo.test', 2147483647)
insert into public.organization_members (user_id, organization_id, email_normalized, must_change_password) values ('$UC', '$A', 'c@exemplo.test', false)
insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'AUDIT', 1, 'r', 'k')
update public.usage_events set units = 1
delete from public.usage_events
truncate public.usage_events
select nextval('public.usage_events_id_seq')
SQL
eq "service_role lê o consumo" "0" "$(as_role service_role 'select count(*) from public.usage_events')"
ok "service_role não apaga nada, não muda kind nem user_id, não escolhe session_version e não grava consumo por fora da reserva"

# ---------------------------------------------------------------- 4. revogação de sessões e regras de dados
sv() { admin -c "select session_version from public.organization_members where user_id = '$1'"; }
status() { as_role service_role "update public.organizations set status = '$2' where id = '$1'"; }
member() { as_role service_role "update public.organization_members set $2 where user_id = '$1'"; }
status "$A" SUSPENDED
eq "suspender aumenta a versão da conta A" "2" "$(sv "$UA")"
status "$A" SUSPENDED
eq "repetir a suspensão não muda a versão" "2" "$(sv "$UA")"
status "$A" ACTIVE
eq "reativar também revoga" "3" "$(sv "$UA")"
member "$UA" "must_change_password = false"
eq "trocar a senha revoga" "4" "$(sv "$UA")"
member "$UA" "must_change_password = true"
member "$UA" "must_change_password = true"
eq "redefinir a senha duas vezes seguidas revoga nas duas" "6" "$(sv "$UA")"
member "$UA" "organization_id = '$B'"
eq "mudar de conta revoga" "7" "$(sv "$UA")"
member "$UA" "email_normalized = 'novo@exemplo.test'"
eq "nada disso afetou o outro usuário" "1" "$(sv "$UB")"
ok "MT-18 (banco): suspender, reativar, trocar ou redefinir a senha e mudar de conta revogam as sessões, só de quem foi afetado"

# corrida (duas conexões): membro criado enquanto a suspensão ainda não foi confirmada
C="$(as_role service_role "insert into public.organizations (name, kind) values ('Conta C', 'CUSTOMER') returning id")"
admin >/dev/null <<SQL &
set role service_role;
begin;
update public.organizations set status = 'SUSPENDED' where id = '$C';
select set_config('application_name', 'suspensao-aberta', false);
select pg_sleep(4);
commit;
SQL
RACE=$!
for _ in $(seq 1 30); do [ "$(admin -c "select count(*) from pg_stat_activity where application_name = 'suspensao-aberta'")" = 1 ] && break; done
eq "o membro nasce vendo a conta ainda ativa" "ACTIVE" "$(as_role service_role "insert into public.organization_members (user_id, organization_id, email_normalized) values ('$UC', '$C', 'c@exemplo.test') returning (select status from public.organizations where id = '$C')")"
wait "$RACE"
eq "a suspensão não viu o membro" "SUSPENDED|1" "$(admin -c "select status from public.organizations where id = '$C'")|$(sv "$UC")"
status "$C" ACTIVE
eq "a reativação revoga o cookie emitido na corrida" "2" "$(sv "$UC")"
ok "corrida entre criar membro e suspender: a sessão aberta naquele instante não volta a valer na reativação"

all_violate 15 <<SQL
organizations_single_internal|insert into public.organizations (name, kind) values ('Outra', 'INTERNAL')
organizations_internal_always_active|update public.organizations set status = 'SUSPENDED' where kind = 'INTERNAL'
organizations_name_valid|insert into public.organizations (name, kind) values (' com espaço', 'CUSTOMER')
organizations_kind_valid|insert into public.organizations (name, kind) values ('X', 'OUTRO')
organizations_status_valid|update public.organizations set status = 'OUTRO' where id = '$A'
organization_members_pkey|insert into public.organization_members (user_id, organization_id, email_normalized) values ('$UA', '$A', 'd@exemplo.test')
organization_members_email_unique|update public.organization_members set email_normalized = 'b@exemplo.test' where user_id = '$UA'
organization_members_email_normalized|update public.organization_members set email_normalized = 'A@Exemplo.test' where user_id = '$UA'
organization_members_user_id_fkey|insert into public.organization_members (user_id, organization_id, email_normalized) values ('00000000-0000-4000-8000-0000000000d1', '$A', 'd@exemplo.test')
organization_members_organization_id_fkey|update public.organization_members set organization_id = '00000000-0000-4000-8000-0000000000d2' where user_id = '$UA'
organization_members_organization_id_fkey|delete from public.organizations where id = '$B'
organization_quotas_organization_id_fkey|delete from public.organizations where id = '$A'
organization_quotas_audits_valid|update public.organization_quotas set audits_per_month = -1
organization_quotas_prospects_valid|update public.organization_quotas set prospects_per_month = -1
organization_quotas_provider_calls_valid|update public.organization_quotas set provider_calls_per_month = -1
SQL
ok "o banco recusa cada valor ou vínculo inválido de contas, membros e cotas, pela restrição certa"

event() { psql_as postgres -c "insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '$1', '$2', $3, 'ref', '$4')"; }
event 2026-12-01 AUDIT 1 k1
event 2026-12-01 AUDIT -1 k2
all_violate 6 <<SQL
usage_events_idempotency_unique|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'AUDIT', 1, 'r', 'k1')
usage_events_period_first_day|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-21', 'AUDIT', 1, 'r', 'k3')
usage_events_kind_valid|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'OUTRO', 1, 'r', 'k3')
usage_events_units_not_zero|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'AUDIT', 0, 'r', 'k3')
usage_events_ref_valid|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'AUDIT', 1, '', 'k3')
usage_events_idempotency_valid|insert into public.usage_events (organization_id, period, kind, units, ref_id, idempotency_key) values ('$A', '2026-12-01', 'AUDIT', 1, 'r', '')
SQL
for sql in "update public.usage_events set units = 5" "delete from public.usage_events" "truncate public.usage_events"; do
  refused "dono: $sql" 'só aceita acréscimo' psql_as postgres -c "$sql"
done
ok "usage_events: só acréscimo mesmo para o dono da tabela; chave única, período, tipo e unidades validados"

for t in organizations organization_members organization_quotas usage_events; do
  [ "$(psql_as postgres -c "select count(*) from public.$t")" -gt 0 ] || fail "a prova do RLS precisa de linhas em $t"
  for role in anon authenticated; do
    eq "RLS de $t para $role, mesmo com GRANT por engano" "0" "$(admin -c "begin" -c "grant all on public.$t to $role" -c "set local role $role" -c "select count(*) from public.$t" -c "rollback")"
  done
done
ok "RLS: com linhas nas quatro tabelas, anon e authenticated não veem nenhuma nem com um GRANT por engano"

admin -c "delete from auth.users where id = '$UB'"
eq "apagar o usuário no Auth remove o membro" "0" "$(admin -c "select count(*) from public.organization_members where user_id = '$UB'")"
ok "apagar o usuário no Supabase Auth tira o acesso na hora"

# ---------------------------------------------------------------- 5. migração 006: dono de cada linha
owners() { admin -c "select string_agg(n::text, '|' order by o) from (select 1 o, count(*) n from prospecting_campaigns x join organizations g on g.id = x.organization_id where g.kind = 'INTERNAL' union all select 2, count(*) from gmn_leads x join organizations g on g.id = x.organization_id where g.kind = 'INTERNAL' union all select 3, count(*) from gmn_audits x join organizations g on g.id = x.organization_id where g.kind = 'INTERNAL' union all select 4, count(*) from gmn_battlefield_rounds x join organizations g on g.id = x.organization_id where g.kind = 'INTERNAL' union all select 5, count(*) from gmn_battlefield_points x join organizations g on g.id = x.organization_id where g.kind = 'INTERNAL') c"; }
WITH_ACCOUNTS="$(snapshot)"
refused "006 com auditoria em andamento" '1 auditoria\(s\) em andamento' apply "$TENANT"
eq "006 recusada não muda nada" "$WITH_ACCOUNTS" "$(snapshot)"
# a 003 desfeita em parte: um privilégio que o RLS não cobre, e a política trocada
admin -c "grant truncate on public.gmn_leads to authenticated"
refused "006 com TRUNCATE exposto" 'authenticated tem TRUNCATE em public.gmn_leads' apply "$TENANT"
admin -c "revoke truncate on public.gmn_leads from authenticated" -c "grant maintain on public.gmn_leads to authenticated"
refused "006 com MAINTAIN exposto" 'authenticated tem MAINTAIN em public.gmn_leads' apply "$TENANT"
admin -c "revoke maintain on public.gmn_leads from authenticated" -c "alter policy gmn_deny_all on public.gmn_audits using (true)"
refused "006 com a política negar-tudo alterada" 'gmn_audits está sem o RLS negar-tudo' apply "$TENANT"
admin -c "alter policy gmn_deny_all on public.gmn_audits using (false)"
eq "a 003 inteira de novo" "$WITH_ACCOUNTS" "$(snapshot)"
# histórico de verdade: concluído e com data antiga (sem os gatilhos, para fixar o updated_at)
admin -c "set session_replication_role = replica" -c "update gmn_audits set status = 'COMPLETED', updated_at = '2026-10-01'" -c "update gmn_leads set updated_at = '2026-10-01'"
DATA="$(contents)"
apply "$TENANT"
eq "todo o histórico é da conta interna" "1|1|1|1|1" "$(owners)"
eq "conteúdo e updated_at idênticos depois da 006" "$DATA" "$(contents)"
WITH_TENANT="$(snapshot)"
refused "reaplicar a 006" 'já tem coluna da 006' apply "$TENANT"
psql_as postgres -c "comment on column public.gmn_leads.organization_id is null"
refused "reversão da 006 com estado parcial" 'só 5 das 6 colunas' apply "$TENANT_ROLLBACK"
psql_as postgres -c "comment on column public.gmn_leads.organization_id is 'gmn:006_saas_tenant_data'" -c "comment on column public.gmn_leads.field_provenance is 'de outro módulo'"
refused "reversão da 006 com field_provenance de outra origem" 'só 5 das 6 colunas' apply "$TENANT_ROLLBACK"
psql_as postgres -c "comment on column public.gmn_leads.field_provenance is 'gmn:006_saas_tenant_data'"
old_snapshot() { { echo "begin isolation level repeatable read;"; cat "$1"; echo "commit;"; } | psql_as postgres -f -; }
refused "reversão da 006 com fotografia antiga" 'rode em READ COMMITTED' old_snapshot "$TENANT_ROLLBACK"
refused "reversão da 005 com fotografia antiga" 'rode em READ COMMITTED' old_snapshot "$ROLLBACK"
apply "$TENANT_ROLLBACK"
eq "catálogo depois da reversão da 006" "$WITH_ACCOUNTS" "$(snapshot)"
eq "histórico intacto depois da reversão da 006" "$DATA" "$(contents)"
apply "$TENANT_ROLLBACK" 2>/dev/null
eq "reversão da 006 repetida não muda nada" "$WITH_ACCOUNTS" "$(snapshot)"
apply "$TENANT"
eq "006 de novo, mesmo resultado" "$WITH_TENANT" "$(snapshot)"
ok "MT-14 (006): histórico na conta interna, nenhuma linha perdida nem data alterada; reaplicar é recusado e a reversão devolve o catálogo idêntico"

ID='00000000-0000-4000-8000-0000000000'
# cadeia completa de uma conta, gravada como o app grava: campanha <p>1, lead <p>2, auditoria <p>3, rodada <p>4
chain() {
  as_role service_role "
    insert into public.prospecting_campaigns (id, organization_id, city, niche_keyword, center_lat, center_lng) values ('$ID${2}1', '$1', 'Cidade', 'nicho', 0, 0);
    insert into public.gmn_leads (id, organization_id, campaign_id, place_id, business_name, primary_category, frontier_rank, frontier_page, whatsapp_status, website_status, latitude, longitude, field_provenance)
      values ('$ID${2}2', '$1', '$ID${2}1', 'place-igual', 'Empresa', 'categoria', 12, 1, 'MISSING', 'MISSING', 0, 0, '{\"rating\": \"COLLECTED\"}');
    insert into public.gmn_audits (id, organization_id, lead_id, place_id, target_keyword, interest_center_lat, interest_center_lng) values ('$ID${2}3', '$1', '$ID${2}2', 'place-igual', 'nicho', 0, 0);
    insert into public.gmn_battlefield_rounds (id, organization_id, audit_id, lead_id, place_id, keyword_pure, center_lat, center_lng) values ('$ID${2}4', '$1', '$ID${2}3', '$ID${2}2', 'place-igual', 'nicho', 0, 0);
    insert into public.gmn_battlefield_points (organization_id, round_id, point_index, row_index, col_index, latitude, longitude, distance_from_center_meters, read_status, visual_tier)
      values ('$1', '$ID${2}4', 0, 0, 0, 0, 0, 0, 'VALID', 'GREEN_TOP3')"
}
chain "$A" e
chain "$B" f
as_role service_role "insert into public.prospecting_campaigns (id, organization_id, city, niche_keyword, center_lat, center_lng) values ('${ID}e7', '$A', 'Sem leads', 'nicho', 0, 0)"
as_role service_role "insert into public.gmn_audits (id, organization_id, lead_id, place_id, target_keyword, interest_center_lat, interest_center_lng) values ('${ID}f5', '$B', '${ID}f2', 'place-igual', 'nicho', 0, 0)"
# segunda auditoria da conta A, ainda sem rodada
as_role service_role "insert into public.gmn_audits (id, organization_id, lead_id, place_id, target_keyword, interest_center_lat, interest_center_lng) values ('${ID}e5', '$A', '${ID}e2', 'place-igual', 'nicho', 0, 0)"
refused "gravar sem dizer a conta" 'null value in column "organization_id"' as_role service_role "insert into public.prospecting_campaigns (city, niche_keyword, center_lat, center_lng) values ('Cidade', 'nicho', 0, 0)"
all_violate 8 <<SQL
prospecting_campaigns_organization_fkey|insert into public.prospecting_campaigns (organization_id, city, niche_keyword, center_lat, center_lng) values ('${ID}d9', 'Cidade', 'nicho', 0, 0)
gmn_leads_organization_campaign_fkey|insert into public.gmn_leads (organization_id, campaign_id, place_id, business_name, primary_category, frontier_rank, frontier_page, whatsapp_status, website_status, latitude, longitude) values ('$B', '${ID}e1', 'p', 'E', 'c', 12, 1, 'MISSING', 'MISSING', 0, 0)
gmn_audits_organization_lead_fkey|insert into public.gmn_audits (organization_id, lead_id, place_id, target_keyword, interest_center_lat, interest_center_lng) values ('$B', '${ID}e2', 'p', 'n', 0, 0)
gmn_battlefield_rounds_organization_audit_fkey|insert into public.gmn_battlefield_rounds (organization_id, audit_id, lead_id, place_id, keyword_pure, center_lat, center_lng) values ('$B', '${ID}e5', '${ID}f2', 'p', 'n', 0, 0)
gmn_battlefield_rounds_organization_lead_fkey|update public.gmn_battlefield_rounds set lead_id = '${ID}e2' where id = '${ID}f4'
gmn_battlefield_rounds_organization_previous_fkey|update public.gmn_battlefield_rounds set previous_round_id = '${ID}e4' where id = '${ID}f4'
gmn_battlefield_points_organization_round_fkey|insert into public.gmn_battlefield_points (organization_id, round_id, point_index, row_index, col_index, latitude, longitude, distance_from_center_meters, read_status, visual_tier) values ('$B', '${ID}e4', 1, 0, 1, 0, 0, 0, 'VALID', 'GREEN_TOP3')
gmn_leads_field_provenance_valid|update public.gmn_leads set field_provenance = '[]' where id = '${ID}e2'
SQL
# mudar dono e pai JUNTOS satisfaz as chaves: quem barra é o gatilho
for sql in "prospecting_campaigns set organization_id = '$B' where id = '${ID}e7'" \
  "gmn_leads set organization_id = '$B', campaign_id = '${ID}f1', place_id = 'outra' where id = '${ID}e2'" \
  "gmn_audits set organization_id = '$B', lead_id = '${ID}f2' where id = '${ID}e5'" \
  "gmn_battlefield_rounds set organization_id = '$B', audit_id = '${ID}f5', lead_id = '${ID}f2' where id = '${ID}e4'" \
  "gmn_battlefield_points set organization_id = '$B', round_id = '${ID}f4', point_index = 1 where round_id = '${ID}e4'"; do
  refused "trocar o dono: ${sql%% *}" "O dono de uma linha de public.${sql%% *} não muda" as_role service_role "update public.$sql"
done
as_role service_role "update public.gmn_audits set organization_id = organization_id, progress_percent = 7 where id = '${ID}e5'"
ok "MT-19: o banco recusa ligação entre contas em toda a cadeia, inclusive a rodada anterior, a troca de dono e a gravação sem conta"

as_role service_role "insert into public.gmn_battlefield_rounds (id, organization_id, audit_id, lead_id, place_id, keyword_pure, center_lat, center_lng, previous_round_id) values ('${ID}e6', '$A', '${ID}e5', '${ID}e2', 'place-igual', 'nicho', 0, 0, '${ID}e4')"
as_role service_role "delete from public.gmn_audits where id = '${ID}e3'"
eq "apagar a auditoria antiga só solta a rodada anterior" "$A|solta" "$(admin -c "select organization_id || '|' || coalesce(previous_round_id::text, 'solta') from public.gmn_battlefield_rounds where id = '${ID}e6'")"
eq "a rodada e os pontos da auditoria apagada saíram; a rodada seguinte ficou" "${ID}e6|0" "$(admin -c "select string_agg(r.id::text, ',') || '|' || (select count(*) from public.gmn_battlefield_points where organization_id = '$A') from public.gmn_battlefield_rounds r where organization_id = '$A'")"
eq "a conta B não foi afetada" "1" "$(admin -c "select count(*) from public.gmn_battlefield_points where organization_id = '$B'")"
ok "apagar uma auditoria leva a rodada e os pontos dela, solta a rodada seguinte e não toca em outra conta"

# a confirmação documentada: na mesma transação; a última linha mostra o que sobrou dela na MESMA conexão, dê certo ou não
confirmed() { { echo "begin; set local gmn.saas_rollback_confirm = '$1';"; cat "$2"; echo "commit; select 'restou: [' || coalesce(current_setting('gmn.saas_rollback_confirm', true), '') || ']';"; } | psql_as postgres -v ON_ERROR_STOP=0 -f - 2>&1; }
WITH_CUSTOMERS="$(contents)"
OUT="$(confirmed APAGAR-PROCEDENCIA-DOS-LEADS "$TENANT_ROLLBACK")"
echo "$OUT" | grep -q 'linha(s) de cliente' || fail "reversão da 006 com dados de cliente: $OUT"
eq "dados de cliente intactos depois da recusa" "$WITH_CUSTOMERS" "$(contents)"
as_role service_role "delete from public.prospecting_campaigns where organization_id in ('$A', '$B')"
admin -c "set session_replication_role = replica" -c "update gmn_leads set field_provenance = '{\"rating\": \"UNKNOWN\"}'"
refused "reversão da 006 com procedência gravada" 'exige a confirmação do responsável' apply "$TENANT_ROLLBACK"
OUT="$(confirmed APAGAR-CONTAS-DO-SAAS "$ROLLBACK")"
echo "$OUT" | grep -q 'other objects depend on it' || fail "reversão da 005 com a 006 aplicada: $OUT"
eq "a confirmação morre com a reversão recusada" "restou: []" "$(echo "$OUT" | tail -1)"
eq "nada apagado com a 006 aplicada" "4|2" "$(admin -c "select (select count(*) from public.organizations) || '|' || (select count(*) from public.usage_events)")"
eq "a confirmação morre com a reversão concluída" "restou: []" "$(confirmed APAGAR-PROCEDENCIA-DOS-LEADS "$TENANT_ROLLBACK")"
eq "catálogo depois da reversão confirmada da 006" "$WITH_ACCOUNTS" "$(snapshot)"
eq "histórico intacto depois da reversão confirmada da 006" "$DATA" "$(contents)"
ok "reversão da 006: impossível com dado de cliente, com confirmação se houver procedência; a 005 não sai antes dela"

# ---------------------------------------------------------------- 6. reversão da 005 com dados
refused "reversão com dados sem confirmação" 'exige a confirmação do responsável' apply "$ROLLBACK"
eq "contas intactas depois da recusa" "4" "$(admin -c 'select count(*) from public.organizations')"
eq "a confirmação morre com a reversão concluída" "restou: []" "$(confirmed APAGAR-CONTAS-DO-SAAS "$ROLLBACK")"
eq "catálogo depois da reversão confirmada" "$WITHOUT_ACCOUNTS" "$(snapshot)"
eq "histórico intacto no fim" "$DATA" "$(contents)"
ok "reversão da 005 com dados: recusada sem confirmação; confirmada, devolve o catálogo idêntico e preserva o histórico"

echo "TODOS OS $COUNT TESTES LOCAIS DA 005 E DA 006 APROVADOS"
