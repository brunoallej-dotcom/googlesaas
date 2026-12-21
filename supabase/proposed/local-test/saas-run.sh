#!/usr/bin/env bash
# Teste LOCAL da proposta 005_saas_accounts.sql (contas do SaaS, onda S1a) num PostgreSQL DESCARTÁVEL.
#
# Mesmo molde do guard-run.sh: imagem do Postgres do Supabase JÁ PRESENTE (`--pull never`), contêiner com `--network none` e
# `--rm`. As migrações rodam como `postgres` (sem superusuário, como no editor SQL do Supabase); as conferências, como
# `supabase_admin` com `SET ROLE` para cada papel. Aplica antes as migrações atuais (001 e 002) com linhas de exemplo e roda a
# 005 e a reversão nos dois estados possíveis do banco: sem a 003 (privilégios padrão abertos) e com a 003.
#
# Uso:  bash supabase/proposed/local-test/saas-run.sh [<imagem>]     (padrão: a do guard-run.sh, fixada por digest)
# Saída: "OK …" por verificação e "TODOS OS N TESTES LOCAIS DA 005 APROVADOS"; qualquer falha ⇒ código ≠ 0.
# Não faz parte do `npm test` (precisa de Docker). Não lê arquivo de ambiente e não usa senha real.
set -euo pipefail

# public.ecr.aws/supabase/postgres:17.11.0.018 — o mesmo digest do guard-run.sh
IMAGE="${1:-public.ecr.aws/supabase/postgres@sha256:7c31363a3f7434ff14945f1b8a4880e6eca8b362e197e88b87c476c77aa3cf8c}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PROPOSED="$HERE/.."
APPLIED="$HERE/../../migrations"
MIGRATION="$PROPOSED/005_saas_accounts.sql"
ROLLBACK="$PROPOSED/005_saas_accounts.rollback.sql"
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
        -c "select string_agg(c.relname || '.' || a.attname || ':' || a.atttypid::regtype || ':' || a.attnotnull || ':' || coalesce(a.attacl::text, '-'), ',' order by c.relname, a.attnum) from pg_attribute a join pg_class c on c.oid = a.attrelid where c.relnamespace = 'public'::regnamespace and a.attnum > 0" \
        -c "select string_agg(conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid), ',' order by conrelid::regclass::text, conname) from pg_constraint where connamespace = 'public'::regnamespace" \
        -c "select string_agg(p.oid::regprocedure || ':' || p.proowner::regrole || ':' || md5(p.prosrc) || ':' || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text) from pg_proc p where p.pronamespace = 'public'::regnamespace" \
        -c "select string_agg(tgrelid::regclass || ':' || tgname, ',' order by tgrelid::regclass::text, tgname) from pg_trigger where not tgisinternal" \
        -c "select count(*) from pg_trigger where tgrelid = 'auth.users'::regclass" \
        -c "select string_agg(polrelid::regclass || ':' || polname || ':' || polpermissive || ':' || polroles::text || ':' || coalesce(pg_get_expr(polqual, polrelid), '-'), ',' order by polrelid::regclass::text) from pg_policy" \
        -c "select string_agg(defaclrole::regrole || ':' || defaclnamespace || ':' || defaclobjtype::text || ':' || defaclacl::text, ',' order by defaclrole, defaclnamespace, defaclobjtype) from pg_default_acl"
}
contents() {
  admin -c "select (select md5(coalesce(string_agg(x::text, '|' order by id), '')) from prospecting_campaigns x) || (select md5(coalesce(string_agg(x::text, '|' order by id), '')) from gmn_leads x) || (select md5(coalesce(string_agg(x::text, '|' order by id), '')) from gmn_audits x) || (select md5(coalesce(string_agg(x::text, '|' order by id), '')) from gmn_battlefield_rounds x) || (select md5(coalesce(string_agg(x::text, '|' order by id), '')) from gmn_battlefield_points x)"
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
BEFORE="$(snapshot)"
admin -c "grant pg_read_all_data to anon"
refused "privilégio vazado por papel predefinido" 'anon tem SELECT' apply "$MIGRATION"
admin -c "revoke pg_read_all_data from anon"
eq "pós-validação desfaz tudo" "$BEFORE" "$(snapshot)"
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

# ---------------------------------------------------------------- 5. reversão com dados
refused "reversão com dados sem confirmação" 'exige a confirmação do responsável' apply "$ROLLBACK"
eq "contas intactas depois da recusa" "4" "$(admin -c 'select count(*) from public.organizations')"
psql_as postgres -c "create table public.dependente (organization_id uuid references public.organizations (id))"
# a confirmação documentada: na mesma transação; a última linha mostra o que sobrou dela na MESMA conexão, dê certo ou não
confirmed() { { echo "begin; set local gmn.saas_rollback_confirm = 'APAGAR-CONTAS-DO-SAAS';"; cat "$ROLLBACK"; echo "commit; select 'restou: [' || coalesce(current_setting('gmn.saas_rollback_confirm', true), '') || ']';"; } | psql_as postgres -v ON_ERROR_STOP=0 -f - 2>&1; }
OUT="$(confirmed)"
echo "$OUT" | grep -q 'other objects depend on it' || fail "reversão com a 006 aplicada (dependência): $OUT"
eq "a confirmação morre com a reversão recusada" "restou: []" "$(echo "$OUT" | tail -1)"
eq "nada apagado com dependência" "4|2" "$(admin -c "select (select count(*) from public.organizations) || '|' || (select count(*) from public.usage_events)")"
psql_as postgres -c "drop table public.dependente"
eq "a confirmação morre com a reversão concluída" "restou: []" "$(confirmed)"
eq "catálogo depois da reversão confirmada" "$BEFORE" "$(snapshot)"
eq "histórico intacto no fim" "$DATA" "$(contents)"
ok "reversão com dados: recusada sem confirmação e com dependentes; confirmada, devolve o catálogo idêntico e preserva o histórico"

echo "TODOS OS $COUNT TESTES LOCAIS DA 005 APROVADOS"
