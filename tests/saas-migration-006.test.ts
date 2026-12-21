import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/*
 * SaaS S2a — travas ESTÁTICAS da proposta 006 (dono de cada linha), sem banco e sem rede. O comportamento (MT-14 e MT-19: ida e volta,
 * datas intactas, ligação entre contas recusada) é provado num PostgreSQL real por `supabase/proposed/local-test/saas-run.sh`.
 */
const ROOT = path.resolve(__dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const withoutComments = (sql: string): string => sql.replace(/--.*$/gm, '');

const MIGRATION = withoutComments(read('supabase/proposed/006_saas_tenant_data.sql'));
const ROLLBACK = withoutComments(read('supabase/proposed/006_saas_tenant_data.rollback.sql'));

test('a 006 fica em supabase/proposed e não em migrations, até a aplicação ser autorizada', () => {
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((name) => name.startsWith('006')), []);
});

test('a 006 e a reversão são atômicas: uma transação, ou um único bloco DO', () => {
  const migration = MIGRATION.trim().toLowerCase();
  assert.match(migration, /^begin;/);
  assert.match(migration, /commit;$/);
  assert.equal(migration.match(/^commit;/gm)?.length, 1);
  assert.match(ROLLBACK.trim(), /^do \$rollback\$[\s\S]*\$rollback\$;$/);
});

test('nem a 006 nem a reversão regravam ou apagam linhas: um UPDATE mudaria updated_at do histórico', () => {
  for (const sql of [MIGRATION, ROLLBACK]) {
    assert.doesNotMatch(sql, /^\s*(update|delete from|truncate|insert into)\s/im);
    assert.doesNotMatch(sql, /drop (table|constraint|policy)/i);
  }
  assert.doesNotMatch(MIGRATION, /\bdrop\b(?! default)/i);
});

test('o valor padrão usado para preencher o histórico é retirado: gravar sem conta é erro', () => {
  assert.match(MIGRATION, /add column organization_id uuid not null default %L/);
  assert.match(MIGRATION, /alter column organization_id drop default/);
});

test('toda ligação pai-filho do esquema tem a chave composta por conta', () => {
  const parents = [...read('supabase/migrations/001_gmn_schema.sql').matchAll(/^\s+(\w+) UUID .*REFERENCES public\.(\w+)\(id\)/gm)].map(([, column, table]) => `${column}->${table}`);
  const composite = [...MIGRATION.matchAll(/foreign key \(organization_id, (\w+)\)\s+references public\.(\w+) \(organization_id, id\)/g)].map(([, column, table]) => `${column}->${table}`);
  assert.equal(parents.length, 6);
  assert.deepEqual(composite.sort(), parents.sort());
});

test('o dono é imutável nas cinco tabelas, e a reversão tira o gatilho de todas', () => {
  const tables = ['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'];
  const guarded = [...MIGRATION.matchAll(/create trigger (\w+)_owner_is_immutable before update on public\.(\w+)\s+for each row when \(old\.organization_id is distinct from new\.organization_id\)/g)];
  assert.deepEqual(guarded.map(([, name, table]) => (name === table ? table : 'nome divergente')), tables);
  assert.match(ROLLBACK, /drop trigger %I on public\.%I', t \|\| '_owner_is_immutable', t/);
});

test('a reversão não usa CASCADE e recusa dado de cliente sem oferecer confirmação para ele', () => {
  assert.doesNotMatch(ROLLBACK, /\bcascade\b/i);
  const customerCheck = ROLLBACK.indexOf('linha(s) de cliente');
  const confirmation = ROLLBACK.indexOf('gmn.saas_rollback_confirm');
  assert.ok(customerCheck > 0 && customerCheck < confirmation, 'a recusa por dado de cliente vem antes e não lê a confirmação');
});
