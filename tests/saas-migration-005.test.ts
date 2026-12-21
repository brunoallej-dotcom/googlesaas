import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/*
 * SaaS S1a — travas ESTÁTICAS da proposta 005 (contas), sem banco e sem rede. O comportamento (privilégios, gatilhos, ida e volta da
 * reversão, MT-14 e MT-18 no banco) é provado num PostgreSQL real por `supabase/proposed/local-test/saas-run.sh`, que o workflow
 * `saas-migration.yml` executa; aqui se garante que a proposta não muda de natureza e que o workflow continua cobrindo os arquivos.
 */
const ROOT = path.resolve(__dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const withoutComments = (sql: string): string => sql.replace(/--.*$/gm, '');

const MIGRATION = 'supabase/proposed/005_saas_accounts.sql';
const ROLLBACK = 'supabase/proposed/005_saas_accounts.rollback.sql';
const HARNESS = 'supabase/proposed/local-test/saas-run.sh';
const WORKFLOW = '.github/workflows/saas-migration.yml';
const NEW_TABLES = ['organizations', 'organization_members', 'organization_quotas', 'usage_events'];
const CURRENT_TABLES = ['prospecting_campaigns', 'gmn_leads', 'gmn_audits', 'gmn_battlefield_rounds', 'gmn_battlefield_points'];

test('a 005 fica em supabase/proposed e não em migrations, até a aplicação ser autorizada', () => {
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'supabase/migrations')).filter((name) => name.startsWith('005')), []);
  assert.ok(fs.existsSync(path.join(ROOT, ROLLBACK)));
});

test('a 005 e a reversão são atômicas: uma transação, ou um único bloco DO', () => {
  const migration = withoutComments(read(MIGRATION)).trim().toLowerCase();
  assert.match(migration, /^begin;/);
  assert.match(migration, /commit;$/);
  assert.equal(migration.match(/^commit;/gm)?.length, 1);
  assert.match(withoutComments(read(ROLLBACK)).trim(), /^do \$rollback\$[\s\S]*\$rollback\$;$/);
});

test('a 005 cria exatamente as quatro tabelas da spec e não altera as cinco atuais', () => {
  const sql = withoutComments(read(MIGRATION));
  assert.deepEqual([...sql.matchAll(/create table public\.(\w+)/g)].map((match) => match[1]), NEW_TABLES);
  for (const table of CURRENT_TABLES) assert.doesNotMatch(sql, new RegExp(`public\\.${table}\\b`), table);
  assert.doesNotMatch(sql, /\bdrop\b/i);
});

test('service_role não recebe DELETE nem TRUNCATE, e em usage_events só SELECT', () => {
  const grants = [...withoutComments(read(MIGRATION)).matchAll(/^grant (.+?) on public\.(\w+) to (\w+);/gm)];
  assert.ok(grants.length > 0);
  for (const [, privileges, , role] of grants) {
    assert.equal(role, 'service_role');
    assert.doesNotMatch(privileges ?? '', /delete|truncate|all/i);
  }
  assert.deepEqual(grants.filter(([, , table]) => table === 'usage_events').map(([, privileges]) => privileges), ['select']);
});

test('a reversão não usa CASCADE, exige confirmação e só apaga tabela com a marca que a 005 grava', () => {
  const sql = withoutComments(read(ROLLBACK));
  assert.doesNotMatch(sql, /\bcascade\b/i);
  assert.match(sql, /gmn\.saas_rollback_confirm/);
  assert.match(sql, /is distinct from 'gmn:005_saas_accounts'/);
  const marked = [...read(MIGRATION).matchAll(/^comment on table public\.(\w+) is 'gmn:005_saas_accounts';/gm)].map((match) => match[1]);
  assert.deepEqual(marked, NEW_TABLES);
});

test('o workflow roda o teste local por digest e dispara quando muda qualquer arquivo que ele exercita', () => {
  const workflow = read(WORKFLOW);
  const digest = /postgres@sha256:[0-9a-f]{64}/.exec(read(HARNESS))?.[0];
  assert.ok(digest && workflow.includes(digest), 'a imagem do workflow é a do teste local');
  for (const trigger of ['supabase/migrations/**', 'supabase/proposed/003*', 'supabase/proposed/005*', 'supabase/proposed/006*', HARNESS, WORKFLOW]) {
    assert.equal(workflow.split(`- '${trigger}'`).length - 1, 2, `${trigger} em pull_request e em push`);
  }
  assert.doesNotMatch(workflow, /secrets\./);
});
