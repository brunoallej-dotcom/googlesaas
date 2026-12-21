import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TENANT_TABLES } from './helpers/fake-postgrest';

/* SaaS S2c — varredura (MT-11): quem consulta as tabelas de conta, e se toda consulta filtra a conta. Os filtros efetivos são provados com
   dados de duas contas em `saas-isolation-repository.test.ts`; aqui se fecha a lista de lugares, inclusive os comandos do operador. */

const ROOT = path.resolve(__dirname, '..');
const REPOSITORY = 'src/lib/supabase.ts';
/** Descobre de quem é a auditoria: é a única leitura que ainda não tem conta. */
const SCOPE_RESOLVER = 'src/lib/accounts/audit-scope.ts';
/** Testa as permissões do banco com uma chave impossível; não passa pelo cliente do Supabase. */
const RLS_PROBE = 'src/lib/rls-probe.ts';

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sources(full) : /\.(tsx?|[cm]?js)$/.test(entry.name) ? [full] : [];
  });

interface Access { readonly file: string; readonly line: number; readonly statement: string }

/** Todo `.from(...)` do banco: tabela de conta pelo nome, ou nome que só se conhece em execução. */
function accessesIn(file: string, text: string): Access[] {
  return [...text.matchAll(/\.\s*from\(\s*([^)\s,]+)/g)].flatMap((match) => {
    const receiver = text.slice(0, match.index).trimEnd();
    if (/(\b[A-Z]\w*|\bstorage)$/.test(receiver)) return []; // Array.from, Buffer.from, storage.from(bucket)
    const table = /^['"`](\w+)['"`]$/.exec(match[1]!)?.[1];
    if (table !== undefined && !(TENANT_TABLES as readonly string[]).includes(table)) return [];
    const statement = text.slice(match.index, text.indexOf(';', match.index));
    return [{ file, line: text.slice(0, match.index).split('\n').length, statement }];
  });
}

const files = [...sources(path.join(ROOT, 'src')), ...sources(path.join(ROOT, 'scripts'))].map((full) => ({ file: path.relative(ROOT, full), text: fs.readFileSync(full, 'utf8') }));
const accesses = files.flatMap(({ file, text }) => accessesIn(file, text));

test('MT-11: as tabelas de conta só são consultadas por uma lista fechada de arquivos', () => {
  assert.deepEqual([...new Set(accesses.map(({ file }) => file))].sort(), [
    'scripts/check-integrity.ts', 'scripts/fix-pdf-metadata.ts', 'scripts/g5-smoke.ts', 'scripts/migrate-pdfs.ts', 'scripts/validate-recovery.ts',
    SCOPE_RESOLVER, 'src/lib/pdf/migration-supabase.ts', REPOSITORY,
  ]);
  assert.deepEqual(files.filter(({ text }) => /\/rest\/v1|\.rpc\(/.test(text)).map(({ file }) => file), [RLS_PROBE], 'nenhum acesso por fora do cliente');
});

test('MT-11: toda leitura, alteração e exclusão filtra a conta na própria consulta', () => {
  const unfiltered = accesses.filter(({ file, statement }) => file !== SCOPE_RESOLVER && !/\)\s*\.insert\(/.test(statement) && !/\.eq\('organization_id', (scope\.)?organizationId\)/.test(statement));
  assert.deepEqual(unfiltered.map(({ file, line }) => `${file}:${line}`), []);
  const inserts = accesses.filter(({ statement }) => /\)\s*\.insert\(/.test(statement));
  assert.ok(inserts.every(({ file }) => file === REPOSITORY), 'só o repositório insere; a conta de cada linha é provada em saas-isolation-repository');
  assert.equal(accesses.filter(({ file }) => file === SCOPE_RESOLVER).length, 1);
});

test('a varredura reconhece nome dinâmico, quebra de linha e falta de filtro', () => {
  const found = accessesIn('x.ts', "const a = await db.from(table).select('*');\nawait supabase\n  .from('gmn_audits')\n  .delete().eq('id', id);\nArray.from(list); supabase.storage.from(bucket); db.from('organizations');");
  assert.deepEqual(found.map(({ line }) => line), [1, 3]);
  assert.ok(found.every(({ statement }) => !statement.includes('organization_id')));
});
